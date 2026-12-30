const crypto = require('crypto');
const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../src/app');
const env = require('../src/config/env');
const Payment = require('../src/models/Payment');
const Account = require('../src/models/Account');
const LedgerEntry = require('../src/models/LedgerEntry');
const WebhookEvent = require('../src/models/WebhookEvent');
const paymentService = require('../src/services/payment.service');
const providerService = require('../src/services/provider.service');
const ledgerService = require('../src/services/ledger.service');
const reconciliationService = require('../src/services/reconciliation.service');
const { createWebhookWorker } = require('../src/jobs/workers/webhookWorker');
const {
  getWebhookQueue,
  getNotificationQueue,
  getDeadLetterQueue,
  closeAllQueues,
} = require('../src/jobs/queues');
const {
  PAYMENT_STATUS,
  LEDGER_DIRECTIONS,
} = require('../src/utils/constants');

const signPayload = (rawJson) =>
  crypto
    .createHmac('sha256', env.razorpay.webhookSecret)
    .update(rawJson)
    .digest('hex');

const sendWebhook = (eventObj, eventId) => {
  const raw = JSON.stringify(eventObj);
  return request(app)
    .post('/api/webhooks/razorpay')
    .set('Content-Type', 'application/json')
    .set('x-razorpay-signature', signPayload(raw))
    .set('x-razorpay-event-id', eventId)
    .send(raw);
};

const waitForCondition = async (checkFn, { timeoutMs = 10000, intervalMs = 50 } = {}) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await checkFn();
    if (result) return result;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('Timed out waiting for condition');
};

const registerUser = async (email, role = 'user') => {
  const res = await request(app).post('/api/auth/register').send({
    name: `${role} Failure Tester`,
    email,
    password: 'password123',
    role,
  });
  return {
    token: res.body.data.token,
    user: res.body.data.user,
  };
};

describe('Stage 8 Checkpoint: Failure, Crash Recovery & High-Concurrency Tests', () => {
  let token;
  let user;
  let workerHandle;

  beforeAll(() => {
    workerHandle = createWebhookWorker({ backoffBaseMs: 40, concurrency: 5 });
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
    ({ token, user } = await registerUser('fail-user@example.com', 'user'));
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await Promise.all([
      getWebhookQueue().drain(true),
      getNotificationQueue().drain(true),
      getDeadLetterQueue().drain(true),
    ]);
  });

  it('1. Duplicate request with same Idempotency-Key + body returns cached 200', async () => {
    const key = 'fail-dup-1';
    const first = await request(app)
      .post('/api/payments')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', key)
      .send({ amount: 4500, currency: 'INR' });
    expect(first.status).toBe(201);

    const replay = await request(app)
      .post('/api/payments')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', key)
      .send({ amount: 4500, currency: 'INR' });
    expect(replay.status).toBe(200);
    expect(replay.body.data.idempotentReplay).toBe(true);
    expect(replay.body.data.payment._id).toBe(first.body.data.payment._id);
  });

  it('2. 10 parallel identical POST /api/payments requests create exactly 1 payment', async () => {
    const key = 'fail-parallel-10';
    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        request(app)
          .post('/api/payments')
          .set('Authorization', `Bearer ${token}`)
          .set('Idempotency-Key', key)
          .send({ amount: 9000, currency: 'INR' })
      )
    );

    expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
    expect(responses.filter((r) => r.status === 200 || r.status === 409)).toHaveLength(9);
    expect(await Payment.countDocuments({ userId: user.id, idempotencyKey: key })).toBe(1);
  });

  it('3. Concurrent duplicate while provider call is in-flight returns 409 Conflict', async () => {
    const key = 'fail-inflight-409';
    let releaseProvider;
    let notifyStarted;
    const providerStarted = new Promise((r) => {
      notifyStarted = r;
    });

    jest.spyOn(paymentService, 'resolveProviderOrder').mockImplementation(
      () =>
        new Promise((resolve) => {
          notifyStarted();
          releaseProvider = () => resolve('order_inflight_99');
        })
    );

    const req1 = request(app)
      .post('/api/payments')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', key)
      .send({ amount: 3100, currency: 'INR' })
      .then((res) => res);

    try {
      await providerStarted;
      const req2 = await request(app)
        .post('/api/payments')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', key)
        .send({ amount: 3100, currency: 'INR' });

      expect(req2.status).toBe(409);
      expect(req2.body.errorCode).toBe('IDEMPOTENCY_IN_PROGRESS');
    } finally {
      if (releaseProvider) releaseProvider();
      const res1 = await req1;
      expect(res1.status).toBe(201);
    }
  });

  it('4. Crash / DB error before commit rolls back payment and ledger writes cleanly', async () => {
    // 4a. Crash after provider order creation before saving response releases key cleanly
    jest
      .spyOn(Payment, 'findByIdAndUpdate')
      .mockRejectedValueOnce(new Error('Simulated DB outage before save'));

    const failedCreate = await request(app)
      .post('/api/payments')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', 'fail-crash-create-1')
      .send({ amount: 5500, currency: 'INR' });

    expect(failedCreate.status).toBe(500);
    expect(await Payment.countDocuments({ userId: user.id })).toBe(0);
    expect(await LedgerEntry.countDocuments({})).toBe(0);

    // 4b. Crash mid-capture transaction rolls back status and ledger
    const created = await request(app)
      .post('/api/payments')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', 'fail-crash-cap-1')
      .send({ amount: 5500, currency: 'INR' });
    const paymentId = created.body.data.payment._id;

    await paymentService.executeTransition(paymentId, PAYMENT_STATUS.AUTHORIZED);

    jest
      .spyOn(LedgerEntry, 'create')
      .mockRejectedValueOnce(new Error('Simulated DB crash before commit'));

    const failedCapture = await request(app)
      .post(`/api/payments/${paymentId}/capture`)
      .set('Authorization', `Bearer ${token}`);

    expect(failedCapture.status).toBe(500);
    expect((await Payment.findById(paymentId)).status).toBe('authorized');
    expect(await LedgerEntry.countDocuments({ paymentId })).toBe(0);
  });

  it('5. Refund provider call succeeds + DB commit fails is flagged by reconciliation and recovered by webhook', async () => {
    const createRes = await request(app)
      .post('/api/payments')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', 'fail-prov-ok-db-fail')
      .send({ amount: 7000, currency: 'INR' });

    const payment = createRes.body.data.payment;

    await paymentService.executeTransition(payment._id, PAYMENT_STATUS.AUTHORIZED, null, {
      providerPaymentId: 'pay_prov_ok_1',
    });

    await request(app)
      .post(`/api/payments/${payment._id}/capture`)
      .set('Authorization', `Bearer ${token}`);

    // Provider refund succeeds, DB commit fails
    jest
      .spyOn(paymentService, 'executeTransition')
      .mockRejectedValueOnce(new Error('Simulated DB commit failure after provider refund'));

    const refundAttempt = await request(app)
      .post(`/api/payments/${payment._id}/refund`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Crash test refund' });

    expect(refundAttempt.status).toBe(500);
    expect(providerService.refundPayment).toHaveBeenCalledTimes(1);
    expect((await Payment.findById(payment._id)).status).toBe('captured');

    // Safety net A: Reconciliation detects status mismatch (ours: captured, theirs: refunded)
    jest.spyOn(providerService, 'fetchPayments').mockResolvedValueOnce({
      items: [
        {
          id: 'pay_prov_ok_1',
          order_id: payment.providerOrderId,
          amount: 7000,
          status: 'refunded',
        },
      ],
    });
    const report = await reconciliationService.runReconciliation({ triggeredBy: 'failure-test' });
    expect(report.status).toBe('discrepancies_found');
    expect(report.mismatches[0].type).toBe('status_mismatch');

    // Safety net B: Razorpay webhook arrives and converges DB + ledger to refunded
    const whRes = await sendWebhook(
      {
        event: 'payment.refunded',
        payload: {
          payment: {
            entity: { id: 'pay_prov_ok_1', order_id: payment.providerOrderId, amount: 7000 },
          },
        },
      },
      'evt_fail_refund_recover_1'
    );
    expect(whRes.status).toBe(200);

    await waitForCondition(async () => (await Payment.findById(payment._id)).status === 'refunded');
    expect(await LedgerEntry.countDocuments({ paymentId: payment._id })).toBe(10);
  });

  it('6. Duplicate webhook replay is processed once', async () => {
    const createRes = await request(app)
      .post('/api/payments')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', 'fail-wh-dup-1')
      .send({ amount: 2200, currency: 'INR' });
    const payment = createRes.body.data.payment;

    const authEvent = {
      event: 'payment.authorized',
      payload: {
        payment: {
          entity: { id: 'pay_wh_dup_1', order_id: payment.providerOrderId, amount: 2200 },
        },
      },
    };

    const deliveries = await Promise.all(
      Array.from({ length: 5 }, () => sendWebhook(authEvent, 'evt_fail_dup_1'))
    );
    deliveries.forEach((r) => expect(r.status).toBe(200));

    await waitForCondition(async () => {
      const evt = await WebhookEvent.findOne({ eventId: 'evt_fail_dup_1' });
      return evt && evt.status === 'processed';
    });

    const dbPayment = await Payment.findById(payment._id);
    expect(dbPayment.status).toBe('authorized');
    expect(dbPayment.statusHistory).toHaveLength(2);
  });

  it('7. Out-of-order payment.captured before payment.authorized retries via BullMQ and converges cleanly', async () => {
    const createRes = await request(app)
      .post('/api/payments')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', 'fail-ooo-1')
      .send({ amount: 3600, currency: 'INR' });
    const payment = createRes.body.data.payment;

    await sendWebhook(
      {
        event: 'payment.captured',
        payload: {
          payment: {
            entity: { id: 'pay_ooo_fail_1', order_id: payment.providerOrderId, amount: 3600 },
          },
        },
      },
      'evt_fail_ooo_cap'
    );

    await sendWebhook(
      {
        event: 'payment.authorized',
        payload: {
          payment: {
            entity: { id: 'pay_ooo_fail_1', order_id: payment.providerOrderId, amount: 3600 },
          },
        },
      },
      'evt_fail_ooo_auth'
    );

    await waitForCondition(async () => {
      const p = await Payment.findById(payment._id);
      const evt = await WebhookEvent.findOne({ eventId: 'evt_fail_ooo_cap' });
      return p.status === 'captured' && evt && evt.status === 'processed';
    });

    expect(await LedgerEntry.countDocuments({ paymentId: payment._id })).toBe(5);
  });

  it('8. Forced ledger imbalance inside transaction rolls back both ledger entries and status transition', async () => {
    const createRes = await request(app)
      .post('/api/payments')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', 'fail-imbalance-1')
      .send({ amount: 5000, currency: 'INR' });
    const payment = createRes.body.data.payment;

    await paymentService.executeTransition(payment._id, PAYMENT_STATUS.AUTHORIZED);

    jest.spyOn(ledgerService, 'recordCaptureEntries').mockImplementationOnce(async (p, session) => {
      return ledgerService.recordEntries(
        [
          {
            accountId: new mongoose.Types.ObjectId(),
            direction: LEDGER_DIRECTIONS.DEBIT,
            amount: p.amount,
            paymentId: p._id,
            transactionGroupId: 'forced-imbalance',
            description: 'Debit without matching credit',
          },
          {
            accountId: new mongoose.Types.ObjectId(),
            direction: LEDGER_DIRECTIONS.CREDIT,
            amount: p.amount - 100,
            paymentId: p._id,
            transactionGroupId: 'forced-imbalance',
            description: 'Short credit',
          },
        ],
        session
      );
    });

    const captureRes = await request(app)
      .post(`/api/payments/${payment._id}/capture`)
      .set('Authorization', `Bearer ${token}`);

    expect(captureRes.status).toBe(500);
    expect(captureRes.body.errorCode).toBe('LEDGER_IMBALANCE');

    // Payment status rolled back to authorized; zero ledger entries persisted
    expect((await Payment.findById(payment._id)).status).toBe('authorized');
    expect(await LedgerEntry.countDocuments({ paymentId: payment._id })).toBe(0);
  });

  it('9. High-concurrency load test (60 concurrent mixed creates, captures, refunds) preserves global ledger balance', async () => {
    // Seed 10 authorized payments (to race captures) + 5 captured payments (to race refunds)
    const authorizedIds = [];
    for (let i = 0; i < 10; i += 1) {
      const res = await request(app)
        .post('/api/payments')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', `load-auth-${i}`)
        .send({ amount: 1000 + i * 101, currency: 'INR' });
      const id = res.body.data.payment._id;
      await paymentService.executeTransition(id, PAYMENT_STATUS.AUTHORIZED);
      authorizedIds.push(id);
    }

    const capturedIds = [];
    for (let i = 0; i < 5; i += 1) {
      const res = await request(app)
        .post('/api/payments')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', `load-cap-${i}`)
        .send({ amount: 2000 + i * 55, currency: 'INR' });
      const id = res.body.data.payment._id;
      await paymentService.executeTransition(id, PAYMENT_STATUS.AUTHORIZED);
      await request(app)
        .post(`/api/payments/${id}/capture`)
        .set('Authorization', `Bearer ${token}`);
      capturedIds.push(id);
    }

    // Fire 60 concurrent mixed operations:
    // - 20 distinct creates
    // - 10 parallel duplicate creates on one key
    // - 20 racing captures (2 per authorized payment)
    // - 10 racing refunds (2 per captured payment)
    const createOps = Array.from({ length: 20 }, (_, i) =>
      request(app)
        .post('/api/payments')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', `load-new-${i}`)
        .send({ amount: 500 + i, currency: 'INR' })
    );

    const duplicateCreateOps = Array.from({ length: 10 }, () =>
      request(app)
        .post('/api/payments')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', 'load-dup-burst')
        .send({ amount: 9999, currency: 'INR' })
    );

    const captureRaceOps = authorizedIds.flatMap((id) => [
      request(app).post(`/api/payments/${id}/capture`).set('Authorization', `Bearer ${token}`),
      request(app).post(`/api/payments/${id}/capture`).set('Authorization', `Bearer ${token}`),
    ]);

    const refundRaceOps = capturedIds.flatMap((id) => [
      request(app).post(`/api/payments/${id}/refund`).set('Authorization', `Bearer ${token}`),
      request(app).post(`/api/payments/${id}/refund`).set('Authorization', `Bearer ${token}`),
    ]);

    const allResults = await Promise.all([
      ...createOps,
      ...duplicateCreateOps,
      ...captureRaceOps,
      ...refundRaceOps,
    ]);

    // Zero unexpected 500s
    expect(allResults.filter((r) => r.status >= 500)).toHaveLength(0);

    // Exactly 10 capture winners + 5 refund winners
    const captureResults = allResults.slice(30, 50);
    const refundResults = allResults.slice(50, 60);
    expect(captureResults.filter((r) => r.status === 200)).toHaveLength(10);
    expect(captureResults.filter((r) => r.status === 409)).toHaveLength(10);
    expect(refundResults.filter((r) => r.status === 200)).toHaveLength(5);
    expect(refundResults.filter((r) => r.status === 409)).toHaveLength(5);

    // Total payments = 10 + 5 + 20 + 1 = 36
    expect(await Payment.countDocuments({ userId: user.id })).toBe(36);

    // Global ledger invariant: sum(debits) === sum(credits) across ALL entries
    const allEntries = await LedgerEntry.find({});
    const totalDebits = allEntries
      .filter((e) => e.direction === LEDGER_DIRECTIONS.DEBIT)
      .reduce((sum, e) => sum + e.amount, 0);
    const totalCredits = allEntries
      .filter((e) => e.direction === LEDGER_DIRECTIONS.CREDIT)
      .reduce((sum, e) => sum + e.amount, 0);

    expect(totalDebits).toBeGreaterThan(0);
    expect(totalDebits).toBe(totalCredits);

    // Sum of derived balances across all accounts must equal 0
    const accounts = await Account.find({ currency: 'INR' });
    let netSystemBalance = 0;
    for (const acc of accounts) {
      const bal = await ledgerService.getAccountBalance(acc._id, {
        id: 'admin',
        role: 'admin',
      });
      netSystemBalance += bal.balance;
    }
    expect(netSystemBalance).toBe(0);
  });
});
