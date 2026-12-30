const crypto = require('crypto');
const request = require('supertest');
const app = require('../src/app');
const env = require('../src/config/env');
const Payment = require('../src/models/Payment');
const WebhookEvent = require('../src/models/WebhookEvent');
const LedgerEntry = require('../src/models/LedgerEntry');
const webhookService = require('../src/services/webhook.service');
const {
  enqueueWebhookEvent,
  getWebhookQueue,
  getNotificationQueue,
  getDeadLetterQueue,
  closeAllQueues,
} = require('../src/jobs/queues');
const { createWebhookWorker } = require('../src/jobs/workers/webhookWorker');
const { createNotificationWorker } = require('../src/jobs/workers/notificationWorker');
const { sweepStalePendingEvents } = require('../src/jobs/workers/webhookSweeper');

const signPayload = (rawJsonString) =>
  crypto
    .createHmac('sha256', env.razorpay.webhookSecret)
    .update(rawJsonString)
    .digest('hex');

const waitForCondition = async (checkFn, { timeoutMs = 10000, intervalMs = 50 } = {}) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await checkFn();
    if (result) return result;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('Timed out waiting for background job condition');
};

const registerUser = async (email, role = 'user') => {
  const res = await request(app).post('/api/auth/register').send({
    name: `${role} User`,
    email,
    password: 'password123',
    role,
  });
  return {
    token: res.body.data.token,
    user: res.body.data.user,
  };
};

describe('Stage 6 Checkpoint: BullMQ Workers, Retries, DLQ & Webhook Sweeper', () => {
  let userToken;
  let adminToken;
  let activeWorkers = [];

  const trackWorker = (handle) => {
    activeWorkers.push(handle);
    return handle;
  };

  beforeEach(async () => {
    ({ token: userToken } = await registerUser('jobs-user@example.com', 'user'));
    ({ token: adminToken } = await registerUser('jobs-admin@example.com', 'admin'));
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await Promise.all(activeWorkers.map((w) => w.close(true).catch(() => {})));
    activeWorkers = [];
    await Promise.all([
      getWebhookQueue().drain(true),
      getNotificationQueue().drain(true),
      getDeadLetterQueue().drain(true),
    ]);
  });

  afterAll(async () => {
    await Promise.all([
      getWebhookQueue().obliterate({ force: true }),
      getNotificationQueue().obliterate({ force: true }),
      getDeadLetterQueue().obliterate({ force: true }),
    ]);
    await closeAllQueues();
  });

  describe('Worker Crash Recovery (Exactly-Once Execution)', () => {
    it('should complete the job exactly once when worker is killed mid-job before DB commit and restarted', async () => {
      const createRes = await request(app)
        .post('/api/payments')
        .set('Authorization', `Bearer ${userToken}`)
        .set('Idempotency-Key', 'job-crash-before-1')
        .send({ amount: 5000, currency: 'INR' });
      const payment = createRes.body.data.payment;

      const eventId = 'evt_crash_before_1';
      await WebhookEvent.create({
        eventId,
        eventType: 'payment.authorized',
        payload: {
          event: 'payment.authorized',
          payload: { payment: { entity: { id: 'pay_crash_1', order_id: payment.providerOrderId } } },
        },
        status: 'pending',
        processedAt: null,
      });

      let signalStarted;
      const jobStarted = new Promise((resolve) => {
        signalStarted = resolve;
      });
      const originalProcess = webhookService.processEvent;

      // Worker 1 stalls mid-job before DB commit
      const spy = jest.spyOn(webhookService, 'processEvent').mockImplementationOnce(async () => {
        signalStarted();
        // Hold long enough for force-close to interrupt Worker 1 before DB commit
        await new Promise((r) => setTimeout(r, 5000));
        return originalProcess(eventId);
      });

      const worker1 = trackWorker(
        createWebhookWorker({
          backoffBaseMs: 50,
          lockDuration: 300,
          stalledInterval: 100,
        })
      );

      await enqueueWebhookEvent(eventId, 'payment.authorized');
      await jobStarted;

      // Kill Worker 1 mid-job
      await worker1.close(true);
      spy.mockRestore();

      // Payment has NOT been transitioned yet
      expect((await Payment.findById(payment._id)).status).toBe('created');

      // Start Worker 2 -> recovers stalled job from Redis and completes it once
      trackWorker(
        createWebhookWorker({
          backoffBaseMs: 50,
          lockDuration: 300,
          stalledInterval: 100,
        })
      );

      await waitForCondition(async () => {
        const p = await Payment.findById(payment._id);
        const evt = await WebhookEvent.findOne({ eventId });
        return p.status === 'authorized' && evt.status === 'processed';
      });

      const finalPayment = await Payment.findById(payment._id);
      expect(finalPayment.statusHistory).toHaveLength(2); // created + authorized
    });

    it('should skip duplicate processing via processedAt guard if worker crashes AFTER DB commit', async () => {
      const createRes = await request(app)
        .post('/api/payments')
        .set('Authorization', `Bearer ${userToken}`)
        .set('Idempotency-Key', 'job-crash-after-1')
        .send({ amount: 2500, currency: 'INR' });
      const payment = createRes.body.data.payment;

      // Move to authorized first
      await webhookService.processEvent(
        (
          await WebhookEvent.create({
            eventId: 'evt_pre_auth_after',
            eventType: 'payment.authorized',
            payload: {
              event: 'payment.authorized',
              payload: { payment: { entity: { id: 'pay_after_1', order_id: payment.providerOrderId } } },
            },
          })
        ).eventId
      );

      const capEventId = 'evt_crash_after_cap';
      await WebhookEvent.create({
        eventId: capEventId,
        eventType: 'payment.captured',
        payload: {
          event: 'payment.captured',
          payload: { payment: { entity: { id: 'pay_after_1', order_id: payment.providerOrderId } } },
        },
        status: 'pending',
        processedAt: null,
      });

      const originalProcess = webhookService.processEvent;
      // Attempt 1 commits MongoDB successfully, then simulates crash before Redis ACK
      const processSpy = jest
        .spyOn(webhookService, 'processEvent')
        .mockImplementationOnce(async (id) => {
          await originalProcess(id);
          throw new Error('Simulated crash after DB commit before Redis ACK');
        });

      trackWorker(createWebhookWorker({ backoffBaseMs: 30 }));
      trackWorker(createNotificationWorker());

      await enqueueWebhookEvent(capEventId, 'payment.captured');

      const completedJob = await waitForCondition(async () => {
        const job = await getWebhookQueue().getJob(capEventId);
        if (!job) return null;
        const isDone = await job.isCompleted();
        if (!isDone) return null;
        const freshJob = await getWebhookQueue().getJob(capEventId);
        return freshJob && freshJob.returnvalue ? freshJob : null;
      });

      expect(processSpy).toHaveBeenCalledTimes(2);
      expect(completedJob.returnvalue.skipped).toBe(true);
      expect((await Payment.findById(payment._id)).status).toBe('captured');

      // Exactly 5 ledger entries — retry hit processedAt guard and did NOT double-write
      expect(await LedgerEntry.countDocuments({ paymentId: payment._id })).toBe(5);
    });
  });

  describe('Dead-Letter Queue & Admin Replay', () => {
    it('should move exhausted jobs to DLQ, restrict DLQ endpoints to admin, and replay cleanly', async () => {
      const eventId = 'evt_dlq_test_1';
      const missingOrderId = 'order_created_later_1';

      await WebhookEvent.create({
        eventId,
        eventType: 'payment.authorized',
        payload: {
          event: 'payment.authorized',
          payload: { payment: { entity: { id: 'pay_dlq_1', order_id: missingOrderId } } },
        },
        status: 'pending',
        processedAt: null,
      });

      trackWorker(createWebhookWorker({ backoffBaseMs: 25 }));

      // Force 3 attempts so test finishes quickly and hits DLQ
      await enqueueWebhookEvent(eventId, 'payment.authorized', { attempts: 3 });

      await waitForCondition(async () => {
        const evt = await WebhookEvent.findOne({ eventId });
        return evt && evt.status === 'failed';
      });

      // Non-admin blocked from /api/jobs/*
      const forbiddenRes = await request(app)
        .get('/api/jobs/dead-letter')
        .set('Authorization', `Bearer ${userToken}`);
      expect(forbiddenRes.status).toBe(403);

      // Admin inspects DLQ
      const dlqList = await request(app)
        .get('/api/jobs/dead-letter')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(dlqList.status).toBe(200);
      expect(dlqList.body.data.count).toBe(1);
      const dlqJobId = dlqList.body.data.jobs[0].jobId;
      expect(dlqList.body.data.jobs[0].data.eventId).toBe(eventId);

      // Now create the missing payment in DB so replay will succeed
      const createRes = await request(app)
        .post('/api/payments')
        .set('Authorization', `Bearer ${userToken}`)
        .set('Idempotency-Key', 'dlq-recover-pay-1')
        .send({ amount: 1500, currency: 'INR' });
      const payment = createRes.body.data.payment;
      await Payment.updateOne(
        { _id: payment._id },
        { $set: { providerOrderId: missingOrderId } }
      );

      // Non-admin blocked from replay
      const forbiddenReplay = await request(app)
        .post(`/api/jobs/replay/${dlqJobId}`)
        .set('Authorization', `Bearer ${userToken}`);
      expect(forbiddenReplay.status).toBe(403);

      // Admin replays the job
      const replayRes = await request(app)
        .post(`/api/jobs/replay/${dlqJobId}`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(replayRes.status).toBe(200);
      expect(replayRes.body.data.eventId).toBe(eventId);

      await waitForCondition(async () => {
        const p = await Payment.findById(payment._id);
        const evt = await WebhookEvent.findOne({ eventId });
        return p.status === 'authorized' && evt.status === 'processed';
      });

      const dlqAfter = await request(app)
        .get('/api/jobs/dead-letter')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(dlqAfter.body.data.count).toBe(0);
    });
  });

  describe('Webhook Sweeper', () => {
    it('should re-enqueue stale pending WebhookEvents older than 5 minutes', async () => {
      const createRes = await request(app)
        .post('/api/payments')
        .set('Authorization', `Bearer ${userToken}`)
        .set('Idempotency-Key', 'sweeper-pay-1')
        .send({ amount: 4200, currency: 'INR' });
      const payment = createRes.body.data.payment;

      // Insert stale pending event directly (simulating crash between DB insert & Redis enqueue)
      const staleEventId = 'evt_stale_pending_1';
      await WebhookEvent.create({
        eventId: staleEventId,
        eventType: 'payment.authorized',
        payload: {
          event: 'payment.authorized',
          payload: { payment: { entity: { id: 'pay_sweeper_1', order_id: payment.providerOrderId } } },
        },
        status: 'pending',
        processedAt: null,
        createdAt: new Date(Date.now() - 10 * 60 * 1000), // 10 minutes ago
      });

      // Fresh event (< 5 min) should NOT be swept
      const freshEventId = 'evt_fresh_pending_1';
      await WebhookEvent.create({
        eventId: freshEventId,
        eventType: 'payment.authorized',
        payload: { event: 'payment.authorized', payload: {} },
        status: 'pending',
        processedAt: null,
      });

      const sweepResult = await sweepStalePendingEvents();
      expect(sweepResult.requeuedCount).toBe(1);
      expect(sweepResult.requeuedIds).toEqual([staleEventId]);

      trackWorker(createWebhookWorker({ backoffBaseMs: 50 }));

      await waitForCondition(async () => {
        const p = await Payment.findById(payment._id);
        const evt = await WebhookEvent.findOne({ eventId: staleEventId });
        return p.status === 'authorized' && evt.status === 'processed';
      });
    });

    it('should enqueue webhook via HTTP endpoint and return 200 immediately', async () => {
      const createRes = await request(app)
        .post('/api/payments')
        .set('Authorization', `Bearer ${userToken}`)
        .set('Idempotency-Key', 'http-enqueue-1')
        .send({ amount: 1800, currency: 'INR' });
      const payment = createRes.body.data.payment;

      const body = {
        event: 'payment.authorized',
        payload: { payment: { entity: { id: 'pay_http_1', order_id: payment.providerOrderId } } },
      };
      const raw = JSON.stringify(body);
      const res = await request(app)
        .post('/api/webhooks/razorpay')
        .set('Content-Type', 'application/json')
        .set('x-razorpay-signature', signPayload(raw))
        .set('x-razorpay-event-id', 'evt_http_queue_1')
        .send(raw);

      expect(res.status).toBe(200);
      expect(res.body.data.queued).toBe(true);

      trackWorker(createWebhookWorker({ backoffBaseMs: 50 }));
      await waitForCondition(async () => (await Payment.findById(payment._id)).status === 'authorized');
    });
  });
});
