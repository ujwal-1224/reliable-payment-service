const crypto = require('crypto');
const request = require('supertest');
const app = require('../src/app');
const env = require('../src/config/env');
const Payment = require('../src/models/Payment');
const WebhookEvent = require('../src/models/WebhookEvent');
const LedgerEntry = require('../src/models/LedgerEntry');
const providerService = require('../src/services/provider.service');
const paymentService = require('../src/services/payment.service');
const webhookService = require('../src/services/webhook.service');
const { createWebhookWorker } = require('../src/jobs/workers/webhookWorker');
const {
  getWebhookQueue,
  getNotificationQueue,
  getDeadLetterQueue,
  closeAllQueues,
} = require('../src/jobs/queues');

const signPayload = (rawJsonString, secret = env.razorpay.webhookSecret) => {
  return crypto.createHmac('sha256', secret).update(rawJsonString).digest('hex');
};

const sendSignedWebhook = (payloadObj, eventId, signatureOverride = null) => {
  const rawBody = JSON.stringify(payloadObj);
  const signature = signatureOverride || signPayload(rawBody);

  return request(app)
    .post('/api/webhooks/razorpay')
    .set('Content-Type', 'application/json')
    .set('x-razorpay-signature', signature)
    .set('x-razorpay-event-id', eventId)
    .send(rawBody);
};

const buildPaymentEvent = (eventType, { orderId, paymentId, amount = 5000 }) => ({
  entity: 'event',
  event: eventType,
  payload: {
    payment: {
      entity: {
        id: paymentId,
        order_id: orderId,
        amount,
        currency: 'INR',
      },
    },
  },
});

const waitForCondition = async (checkFn, { timeoutMs = 8000, intervalMs = 50 } = {}) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await checkFn();
    if (result) return result;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('Timed out waiting for async webhook condition');
};

const registerUser = async (email = 'wh-user@example.com') => {
  const res = await request(app).post('/api/auth/register').send({
    name: 'Webhook User',
    email,
    password: 'password123',
  });
  return res.body.data.token;
};

describe('Stage 5 & 6 Checkpoint: Provider Integration & Async Webhooks', () => {
  let token;
  let workerHandle;

  beforeAll(() => {
    workerHandle = createWebhookWorker({
      backoffBaseMs: 50,
      concurrency: 3,
    });
  });

  afterAll(async () => {
    if (workerHandle) {
      await workerHandle.close();
    }
    await Promise.all([
      getWebhookQueue().obliterate({ force: true }),
      getNotificationQueue().obliterate({ force: true }),
      getDeadLetterQueue().obliterate({ force: true }),
    ]);
    await closeAllQueues();
  });

  beforeEach(async () => {
    token = await registerUser();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await Promise.all([
      getWebhookQueue().drain(true),
      getNotificationQueue().drain(true),
      getDeadLetterQueue().drain(true),
    ]);
  });

  describe('Provider Order Creation, Capture & Refund Calls', () => {
    it('should create a Razorpay order during payment creation and store providerOrderId', async () => {
      const res = await request(app)
        .post('/api/payments')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', 'wh-create-1')
        .send({ amount: 5000, currency: 'INR' });

      expect(res.status).toBe(201);
      expect(res.body.data.payment.providerOrderId).toMatch(/^order_test_/);
      expect(providerService.createOrder).toHaveBeenCalledTimes(1);
    });

    it('should call provider capturePayment and refundPayment before DB transitions when providerPaymentId exists', async () => {
      const createRes = await request(app)
        .post('/api/payments')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', 'wh-provider-flow-1')
        .send({ amount: 4000, currency: 'INR' });

      const payment = createRes.body.data.payment;

      // Authorize via async webhook and wait for worker completion
      const authRes = await sendSignedWebhook(
        buildPaymentEvent('payment.authorized', {
          orderId: payment.providerOrderId,
          paymentId: 'pay_rzp_100',
          amount: 4000,
        }),
        'evt_auth_100'
      );
      expect(authRes.status).toBe(200);
      expect(authRes.body.data.queued).toBe(true);

      await waitForCondition(async () => {
        const p = await Payment.findById(payment._id);
        return p.status === 'authorized';
      });

      // Capture via API -> calls providerService.capturePayment
      const capRes = await request(app)
        .post(`/api/payments/${payment._id}/capture`)
        .set('Authorization', `Bearer ${token}`)
        .send({});
      expect(capRes.status).toBe(200);
      expect(providerService.capturePayment).toHaveBeenCalledWith('pay_rzp_100', 4000, 'INR');

      // Refund via API -> calls providerService.refundPayment
      const refRes = await request(app)
        .post(`/api/payments/${payment._id}/refund`)
        .set('Authorization', `Bearer ${token}`)
        .send({ reason: 'Test refund' });
      expect(refRes.status).toBe(200);
      expect(providerService.refundPayment).toHaveBeenCalledWith('pay_rzp_100', 4000);
    });
  });

  describe('Webhook Signature Verification', () => {
    it('should reject missing headers (400) and invalid signatures (401)', async () => {
      const noSig = await request(app)
        .post('/api/webhooks/razorpay')
        .send({ event: 'payment.authorized' });
      expect(noSig.status).toBe(400);

      const badSig = await sendSignedWebhook(
        { event: 'payment.authorized', payload: {} },
        'evt_bad_sig_1',
        'deadbeef'.repeat(8)
      );
      expect(badSig.status).toBe(401);
      expect(badSig.body.errorCode).toBe('INVALID_WEBHOOK_SIGNATURE');
    });
  });

  describe('Webhook Idempotency (5x Replay) & Shared Ledger Writes', () => {
    it('should process a replayed webhook 5 times exactly once and write ledger entries on capture', async () => {
      const createRes = await request(app)
        .post('/api/payments')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', 'wh-replay-5x')
        .send({ amount: 2000, currency: 'INR' });

      const payment = createRes.body.data.payment;

      // Authorize first
      await sendSignedWebhook(
        buildPaymentEvent('payment.authorized', {
          orderId: payment.providerOrderId,
          paymentId: 'pay_rzp_5x',
          amount: 2000,
        }),
        'evt_auth_5x'
      );

      await waitForCondition(async () => {
        const p = await Payment.findById(payment._id);
        return p.status === 'authorized';
      });

      // Replay payment.captured 5 times with the same eventId
      const capturePayload = buildPaymentEvent('payment.captured', {
        orderId: payment.providerOrderId,
        paymentId: 'pay_rzp_5x',
        amount: 2000,
      });

      const results = await Promise.all(
        Array.from({ length: 5 }, () => sendSignedWebhook(capturePayload, 'evt_cap_replay_5x'))
      );

      results.forEach((r) => expect(r.status).toBe(200));

      await waitForCondition(async () => {
        const evt = await WebhookEvent.findOne({ eventId: 'evt_cap_replay_5x' });
        return evt && evt.status === 'processed' && evt.processedAt;
      });

      // Replay once more after already processed -> immediate duplicate response
      const lateReplay = await sendSignedWebhook(capturePayload, 'evt_cap_replay_5x');
      expect(lateReplay.status).toBe(200);
      expect(lateReplay.body.data.duplicate).toBe(true);
      expect(lateReplay.body.data.queued).toBe(false);

      const dbPayment = await Payment.findById(payment._id);
      expect(dbPayment.status).toBe('captured');
      expect(dbPayment.statusHistory).toHaveLength(3);
      expect(await LedgerEntry.countDocuments({ paymentId: payment._id })).toBe(5);
    });
  });

  describe('Out-of-Order Webhooks & Crash Recovery Path', () => {
    it('should retry out-of-order payment.captured via BullMQ backoff and succeed once payment.authorized arrives', async () => {
      const createRes = await request(app)
        .post('/api/payments')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', 'wh-ooo-1')
        .send({ amount: 3000, currency: 'INR' });

      const payment = createRes.body.data.payment;

      // 1. Out-of-order capture arrives first -> returns 200 immediately, BullMQ retries in background
      const earlyCapture = await sendSignedWebhook(
        buildPaymentEvent('payment.captured', {
          orderId: payment.providerOrderId,
          paymentId: 'pay_rzp_ooo',
          amount: 3000,
        }),
        'evt_ooo_cap_1'
      );
      expect(earlyCapture.status).toBe(200);
      expect(earlyCapture.body.data.queued).toBe(true);

      // Verify processEvent directly throws OUT_OF_ORDER_WEBHOOK while status is still created
      await expect(webhookService.processEvent('evt_ooo_cap_1')).rejects.toThrow(
        /Out-of-order webhook/
      );

      // 2. Authorized webhook arrives
      const authRes = await sendSignedWebhook(
        buildPaymentEvent('payment.authorized', {
          orderId: payment.providerOrderId,
          paymentId: 'pay_rzp_ooo',
          amount: 3000,
        }),
        'evt_ooo_auth_1'
      );
      expect(authRes.status).toBe(200);

      // 3. BullMQ retries evt_ooo_cap_1 automatically and converges to captured + 5 ledger entries
      await waitForCondition(async () => {
        const p = await Payment.findById(payment._id);
        const evt = await WebhookEvent.findOne({ eventId: 'evt_ooo_cap_1' });
        return p.status === 'captured' && evt && evt.status === 'processed';
      });

      expect(await LedgerEntry.countDocuments({ paymentId: payment._id })).toBe(5);
    });

    it('should recover via payment.refunded webhook when provider refund succeeded but DB commit failed', async () => {
      const createRes = await request(app)
        .post('/api/payments')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', 'wh-recovery-1')
        .send({ amount: 6000, currency: 'INR' });

      const payment = createRes.body.data.payment;

      await sendSignedWebhook(
        buildPaymentEvent('payment.authorized', {
          orderId: payment.providerOrderId,
          paymentId: 'pay_rzp_rec_1',
          amount: 6000,
        }),
        'evt_rec_auth_1'
      );

      await waitForCondition(async () => (await Payment.findById(payment._id)).status === 'authorized');

      await request(app)
        .post(`/api/payments/${payment._id}/capture`)
        .set('Authorization', `Bearer ${token}`);

      // Simulate provider refund succeeding, then DB transition failing
      jest
        .spyOn(paymentService, 'executeTransition')
        .mockRejectedValueOnce(new Error('Simulated DB commit failure after provider refund'));

      const failedRefund = await request(app)
        .post(`/api/payments/${payment._id}/refund`)
        .set('Authorization', `Bearer ${token}`)
        .send({ reason: 'DB failure simulation' });

      expect(failedRefund.status).toBe(500);
      expect(providerService.refundPayment).toHaveBeenCalledTimes(1);
      expect((await Payment.findById(payment._id)).status).toBe('captured');

      // Recovery via Razorpay payment.refunded webhook
      const webhookRecovery = await sendSignedWebhook(
        buildPaymentEvent('payment.refunded', {
          orderId: payment.providerOrderId,
          paymentId: 'pay_rzp_rec_1',
          amount: 6000,
        }),
        'evt_rec_refund_1'
      );
      expect(webhookRecovery.status).toBe(200);

      await waitForCondition(async () => (await Payment.findById(payment._id)).status === 'refunded');
      expect(await LedgerEntry.countDocuments({ paymentId: payment._id })).toBe(10);
    });
  });
});
