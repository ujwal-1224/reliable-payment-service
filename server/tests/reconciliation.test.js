const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../src/app');
const Payment = require('../src/models/Payment');
const LedgerEntry = require('../src/models/LedgerEntry');
const ReconciliationReport = require('../src/models/ReconciliationReport');
const paymentService = require('../src/services/payment.service');
const providerService = require('../src/services/provider.service');
const reconciliationService = require('../src/services/reconciliation.service');
const {
  getReconciliationQueue,
  closeAllQueues,
} = require('../src/jobs/queues');
const { createReconciliationWorker } = require('../src/jobs/workers/reconciliationWorker');
const { PAYMENT_STATUS, LEDGER_DIRECTIONS } = require('../src/utils/constants');

const waitForCondition = async (checkFn, { timeoutMs = 8000, intervalMs = 50 } = {}) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await checkFn();
    if (result) return result;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('Timed out waiting for reconciliation report');
};

const registerUser = async (email, role = 'user') => {
  const res = await request(app).post('/api/auth/register').send({
    name: `${role} User`,
    email,
    password: 'password123',
    role,
  });
  return res.body.data.token;
};

const createCapturedPayment = async (token, key, amount, providerPaymentId) => {
  const createRes = await request(app)
    .post('/api/payments')
    .set('Authorization', `Bearer ${token}`)
    .set('Idempotency-Key', key)
    .send({ amount, currency: 'INR' });

  const payment = createRes.body.data.payment;

  await paymentService.executeTransition(payment._id, PAYMENT_STATUS.AUTHORIZED, null, {
    providerPaymentId,
    reason: 'Authorized for reconciliation test',
  });

  await request(app)
    .post(`/api/payments/${payment._id}/capture`)
    .set('Authorization', `Bearer ${token}`)
    .send({});

  return Payment.findById(payment._id);
};

describe('Stage 7 Checkpoint: Reconciliation', () => {
  let userToken;
  let adminToken;
  let workerHandle;

  beforeAll(() => {
    workerHandle = createReconciliationWorker();
  });

  afterAll(async () => {
    if (workerHandle) {
      await workerHandle.close();
    }
    await getReconciliationQueue().obliterate({ force: true });
    await closeAllQueues();
  });

  beforeEach(async () => {
    userToken = await registerUser('rec-user@example.com', 'user');
    adminToken = await registerUser('rec-admin@example.com', 'admin');
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await getReconciliationQueue().drain(true);
  });

  describe('Access Control', () => {
    it('should restrict /api/reconciliation/* endpoints to admin users (403)', async () => {
      const runRes = await request(app)
        .post('/api/reconciliation/run')
        .set('Authorization', `Bearer ${userToken}`)
        .send({});
      expect(runRes.status).toBe(403);

      const listRes = await request(app)
        .get('/api/reconciliation')
        .set('Authorization', `Bearer ${userToken}`);
      expect(listRes.status).toBe(403);
    });
  });

  describe('Clean Reconciliation & Corrupt Record Detection', () => {
    it('should generate a clean report via BullMQ job when provider, payments, and ledger match', async () => {
      const p1 = await createCapturedPayment(userToken, 'rec-clean-1', 5000, 'pay_rec_1');
      const p2 = await createCapturedPayment(userToken, 'rec-clean-2', 2500, 'pay_rec_2');

      jest.spyOn(providerService, 'fetchPayments').mockResolvedValue({
        items: [
          { id: 'pay_rec_1', order_id: p1.providerOrderId, amount: 5000, status: 'captured' },
          { id: 'pay_rec_2', order_id: p2.providerOrderId, amount: 2500, status: 'captured' },
        ],
      });

      const triggerRes = await request(app)
        .post('/api/reconciliation/run')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({});

      expect(triggerRes.status).toBe(202);
      expect(triggerRes.body.data.queued).toBe(true);

      const report = await waitForCondition(() => ReconciliationReport.findOne({}));
      expect(report.status).toBe('clean');
      expect(report.totalChecked).toBe(2);
      expect(report.mismatches).toHaveLength(0);

      const listRes = await request(app)
        .get('/api/reconciliation')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(listRes.status).toBe(200);
      expect(listRes.body.data.reports).toHaveLength(1);

      const detailRes = await request(app)
        .get(`/api/reconciliation/${report._id}`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(detailRes.status).toBe(200);
      expect(detailRes.body.data.report.status).toBe('clean');
    });

    it('should flag amount_mismatch and status_mismatch when a local payment record is corrupted', async () => {
      const payment = await createCapturedPayment(userToken, 'rec-corrupt-1', 8000, 'pay_corrupt_1');

      // Manually corrupt the local DB record (amount and status drift from Razorpay)
      await Payment.updateOne(
        { _id: payment._id },
        { $set: { amount: 7999, status: PAYMENT_STATUS.AUTHORIZED } }
      );

      jest.spyOn(providerService, 'fetchPayments').mockResolvedValue({
        items: [
          {
            id: 'pay_corrupt_1',
            order_id: payment.providerOrderId,
            amount: 8000,
            status: 'captured',
          },
        ],
      });

      await request(app)
        .post('/api/reconciliation/run')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({});

      const report = await waitForCondition(() => ReconciliationReport.findOne({}));
      expect(report.status).toBe('discrepancies_found');

      const types = report.mismatches.map((m) => m.type);
      expect(types).toContain('amount_mismatch');
      expect(types).toContain('status_mismatch');

      const amountMismatch = report.mismatches.find((m) => m.type === 'amount_mismatch');
      expect(amountMismatch.paymentId.toString()).toBe(payment._id.toString());
      expect(amountMismatch.ours).toBe(7999);
      expect(amountMismatch.theirs).toBe(8000);
    });

    it('should detect missing_local, missing_provider, and missing_ledger discrepancies', async () => {
      const localOnly = await createCapturedPayment(userToken, 'rec-local-only', 3000, 'pay_missing_at_rzp');

      // Create a captured payment directly with NO ledger entries
      const noLedger = await Payment.create({
        userId: localOnly.userId,
        idempotencyKey: 'rec-no-ledger-key',
        requestHash: 'hash',
        amount: 1200,
        currency: 'INR',
        status: PAYMENT_STATUS.CAPTURED,
        providerOrderId: 'order_no_ledger',
        providerPaymentId: 'pay_no_ledger',
      });

      jest.spyOn(providerService, 'fetchPayments').mockResolvedValue({
        items: [
          { id: 'pay_no_ledger', order_id: 'order_no_ledger', amount: 1200, status: 'captured' },
          { id: 'pay_only_at_rzp', order_id: 'order_only_at_rzp', amount: 9000, status: 'captured' },
        ],
      });

      const report = await reconciliationService.runReconciliation({
        triggeredBy: 'unit-test',
      });

      expect(report.status).toBe('discrepancies_found');
      const types = report.mismatches.map((m) => m.type);
      expect(types).toContain('missing_local');
      expect(types).toContain('missing_provider');
      expect(types).toContain('missing_ledger');

      // Also verify ledger_imbalance detection
      const imbalanceCollection = mongoose.connection.collections['ledgerentries'];
      await imbalanceCollection.insertOne({
        accountId: new mongoose.Types.ObjectId(),
        direction: LEDGER_DIRECTIONS.DEBIT,
        amount: 500,
        paymentId: noLedger._id,
        transactionGroupId: 'corrupt-grp',
        entryType: 'capture',
        description: 'Corrupted orphan debit',
        createdAt: new Date(),
      });

      const report2 = await reconciliationService.runReconciliation();
      expect(report2.mismatches.map((m) => m.type)).toContain('ledger_imbalance');
    });
  });
});
