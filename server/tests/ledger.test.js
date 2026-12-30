const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../src/app');
const Account = require('../src/models/Account');
const LedgerEntry = require('../src/models/LedgerEntry');
const Payment = require('../src/models/Payment');
const paymentService = require('../src/services/payment.service');
const ledgerService = require('../src/services/ledger.service');
const {
  ACCOUNT_TYPES,
  LEDGER_DIRECTIONS,
  PAYMENT_STATUS,
} = require('../src/utils/constants');

const registerUser = async (email, role = 'user', name = 'Test User') => {
  const res = await request(app).post('/api/auth/register').send({
    name,
    email,
    password: 'password123',
    role,
  });
  return {
    token: res.body.data.token,
    user: res.body.data.user,
  };
};

const createAuthorizedPayment = async (token, key, amount, currency = 'INR') => {
  const createRes = await request(app)
    .post('/api/payments')
    .set('Authorization', `Bearer ${token}`)
    .set('Idempotency-Key', key)
    .send({ amount, currency });

  const paymentId = createRes.body.data.payment._id;
  await paymentService.executeTransition(paymentId, PAYMENT_STATUS.AUTHORIZED, null, {
    reason: 'Authorized in test',
  });
  return paymentId;
};

describe('Stage 4 Checkpoint: Double-Entry Ledger', () => {
  let userToken;
  let user;
  let adminToken;

  beforeEach(async () => {
    ({ token: userToken, user } = await registerUser('ledger-user@example.com', 'user', 'Merchant User'));
    ({ token: adminToken } = await registerUser('ledger-admin@example.com', 'admin', 'Admin User'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('Capture & Fee Rounding', () => {
    it('should write 5 balanced ledger entries on capture and derive exact account balances', async () => {
      const paymentId = await createAuthorizedPayment(userToken, 'ledger-cap-1', 1000, 'INR');

      const captureRes = await request(app)
        .post(`/api/payments/${paymentId}/capture`)
        .set('Authorization', `Bearer ${userToken}`)
        .send({});

      expect(captureRes.status).toBe(200);

      const entries = await LedgerEntry.find({ paymentId }).populate('accountId');
      expect(entries).toHaveLength(5);

      // All entries from one capture share one transactionGroupId
      const groupIds = new Set(entries.map((e) => e.transactionGroupId));
      expect(groupIds.size).toBe(1);

      // Global debits == credits check
      const totalDebits = entries
        .filter((e) => e.direction === LEDGER_DIRECTIONS.DEBIT)
        .reduce((sum, e) => sum + e.amount, 0);
      const totalCredits = entries
        .filter((e) => e.direction === LEDGER_DIRECTIONS.CREDIT)
        .reduce((sum, e) => sum + e.amount, 0);

      expect(totalDebits).toBe(2000);
      expect(totalCredits).toBe(2000);

      // Verify derived balances via API
      const customerAcc = await Account.findOne({ type: ACCOUNT_TYPES.CUSTOMER, ownerId: user.id, currency: 'INR' });
      const merchantAcc = await Account.findOne({ type: ACCOUNT_TYPES.MERCHANT, ownerId: user.id, currency: 'INR' });
      const feeAcc = await Account.findOne({ type: ACCOUNT_TYPES.PLATFORM_FEE, ownerId: null, currency: 'INR' });
      const clearingAcc = await Account.findOne({ type: ACCOUNT_TYPES.PROVIDER_CLEARING, ownerId: null, currency: 'INR' });

      const custBal = await request(app)
        .get(`/api/ledger/balance/${customerAcc._id}`)
        .set('Authorization', `Bearer ${userToken}`);
      expect(custBal.status).toBe(200);
      expect(custBal.body.data.balance).toBe(-1000);

      const merchBal = await request(app)
        .get(`/api/ledger/balance/${merchantAcc._id}`)
        .set('Authorization', `Bearer ${userToken}`);
      expect(merchBal.status).toBe(200);
      expect(merchBal.body.data.balance).toBe(980);

      // System accounts require admin role to inspect via API
      const forbiddenFeeBal = await request(app)
        .get(`/api/ledger/balance/${feeAcc._id}`)
        .set('Authorization', `Bearer ${userToken}`);
      expect(forbiddenFeeBal.status).toBe(403);

      const feeBal = await request(app)
        .get(`/api/ledger/balance/${feeAcc._id}`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(feeBal.status).toBe(200);
      expect(feeBal.body.data.balance).toBe(20);

      const clearingBal = await request(app)
        .get(`/api/ledger/balance/${clearingAcc._id}`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(clearingBal.status).toBe(200);
      expect(clearingBal.body.data.balance).toBe(0);
    });

    it('should round platform fee with Math.round on odd amounts (101 -> fee 2, merchant 99)', async () => {
      expect(ledgerService.calculatePlatformFee(101)).toBe(2);
      expect(ledgerService.calculatePlatformFee(1050)).toBe(21);
      expect(ledgerService.calculatePlatformFee(125)).toBe(3); // 2.5 -> rounds half up to 3

      const paymentId = await createAuthorizedPayment(userToken, 'ledger-odd-101', 101, 'INR');

      const captureRes = await request(app)
        .post(`/api/payments/${paymentId}/capture`)
        .set('Authorization', `Bearer ${userToken}`);
      expect(captureRes.status).toBe(200);

      const merchantAcc = await Account.findOne({ type: ACCOUNT_TYPES.MERCHANT, ownerId: user.id, currency: 'INR' });
      const feeAcc = await Account.findOne({ type: ACCOUNT_TYPES.PLATFORM_FEE, ownerId: null, currency: 'INR' });

      const merchBal = await ledgerService.getAccountBalance(merchantAcc._id, { id: user.id, role: 'user' });
      const feeBal = await ledgerService.getAccountBalance(feeAcc._id, { id: 'admin', role: 'admin' });

      expect(merchBal.balance).toBe(99);
      expect(feeBal.balance).toBe(2);
    });
  });

  describe('Refund Reversals & Original Fee Preservation', () => {
    it('should write reversing ledger entries on refund and return all balances to 0', async () => {
      const paymentId = await createAuthorizedPayment(userToken, 'ledger-ref-1', 5000, 'USD');

      await request(app)
        .post(`/api/payments/${paymentId}/capture`)
        .set('Authorization', `Bearer ${userToken}`);

      // Simulate changing fee calculation on refund to prove refund reverses ORIGINAL ledger entries
      jest.spyOn(ledgerService, 'calculatePlatformFee').mockReturnValue(999);

      const refundRes = await request(app)
        .post(`/api/payments/${paymentId}/refund`)
        .set('Authorization', `Bearer ${userToken}`)
        .send({ reason: 'Full refund' });

      expect(refundRes.status).toBe(200);

      const allEntries = await LedgerEntry.find({ paymentId });
      expect(allEntries).toHaveLength(10); // 5 capture + 5 refund reversal

      const totalDebits = allEntries
        .filter((e) => e.direction === LEDGER_DIRECTIONS.DEBIT)
        .reduce((sum, e) => sum + e.amount, 0);
      const totalCredits = allEntries
        .filter((e) => e.direction === LEDGER_DIRECTIONS.CREDIT)
        .reduce((sum, e) => sum + e.amount, 0);
      expect(totalDebits).toBe(totalCredits);

      // Every USD account returns to 0 balance
      const usdAccounts = await Account.find({ currency: 'USD' });
      for (const acc of usdAccounts) {
        const bal = await ledgerService.getAccountBalance(acc._id, { id: 'admin', role: 'admin' });
        expect(bal.balance).toBe(0);
      }
    });
  });

  describe('Ledger Integrity, Append-Only & Atomicity', () => {
    it('should reject imbalanced ledger writes and roll back the payment status change', async () => {
      const paymentId = await createAuthorizedPayment(userToken, 'ledger-rollback-1', 2000, 'INR');

      const session = await mongoose.startSession();
      try {
        await expect(
          ledgerService.recordEntries(
            [
              {
                accountId: new mongoose.Types.ObjectId(),
                direction: LEDGER_DIRECTIONS.DEBIT,
                amount: 1000,
                paymentId,
                transactionGroupId: 'grp-bad',
                description: 'Imbalanced debit',
              },
              {
                accountId: new mongoose.Types.ObjectId(),
                direction: LEDGER_DIRECTIONS.CREDIT,
                amount: 900,
                paymentId,
                transactionGroupId: 'grp-bad',
                description: 'Imbalanced credit',
              },
            ],
            session
          )
        ).rejects.toThrow(/Ledger imbalance/);
      } finally {
        await session.endSession();
      }

      // If recordEntries throws inside capture transition, status MUST roll back to authorized
      jest.spyOn(ledgerService, 'recordEntries').mockRejectedValueOnce(
        new Error('Simulated ledger failure')
      );

      const res = await request(app)
        .post(`/api/payments/${paymentId}/capture`)
        .set('Authorization', `Bearer ${userToken}`);

      expect(res.status).toBe(500);

      const dbPayment = await Payment.findById(paymentId);
      expect(dbPayment.status).toBe('authorized');
      expect(await LedgerEntry.countDocuments({ paymentId })).toBe(0);
    });

    it('should block updates and deletes on LedgerEntry (append-only)', async () => {
      const paymentId = await createAuthorizedPayment(userToken, 'ledger-append-1', 1000, 'INR');
      await request(app)
        .post(`/api/payments/${paymentId}/capture`)
        .set('Authorization', `Bearer ${userToken}`);

      const entry = await LedgerEntry.findOne({ paymentId });
      await expect(
        LedgerEntry.updateOne({ _id: entry._id }, { $set: { amount: 99999 } })
      ).rejects.toThrow(/append-only/i);

      await expect(
        LedgerEntry.deleteOne({ _id: entry._id })
      ).rejects.toThrow(/append-only/i);
    });

    it('should paginate and scope GET /api/ledger/entries per user', async () => {
      const { token: otherToken } = await registerUser('ledger-other@example.com', 'user', 'Other');

      const p1 = await createAuthorizedPayment(userToken, 'ledger-list-1', 1000, 'INR');
      const p2 = await createAuthorizedPayment(otherToken, 'ledger-list-2', 2000, 'INR');

      await request(app).post(`/api/payments/${p1}/capture`).set('Authorization', `Bearer ${userToken}`);
      await request(app).post(`/api/payments/${p2}/capture`).set('Authorization', `Bearer ${otherToken}`);

      const userEntries = await request(app)
        .get('/api/ledger/entries')
        .set('Authorization', `Bearer ${userToken}`);

      expect(userEntries.status).toBe(200);
      // User sees their customer debit + merchant credit for p1 (2 entries), NOT other user's or system entries
      expect(userEntries.body.data.entries).toHaveLength(2);
      expect(
        userEntries.body.data.entries.every((e) => e.paymentId.toString() === p1)
      ).toBe(true);

      const adminEntries = await request(app)
        .get('/api/ledger/entries?limit=50')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(adminEntries.status).toBe(200);
      expect(adminEntries.body.data.entries).toHaveLength(10); // 5 for p1 + 5 for p2

      // Regular user sees only their own accounts via GET /api/ledger/accounts
      const userAccs = await request(app)
        .get('/api/ledger/accounts')
        .set('Authorization', `Bearer ${userToken}`);
      expect(userAccs.status).toBe(200);
      expect(userAccs.body.data.accounts.every((a) => a.ownerId === user.id)).toBe(true);
      const inrMerchant = userAccs.body.data.accounts.find(
        (a) => a.type === ACCOUNT_TYPES.MERCHANT && a.currency === 'INR'
      );
      expect(inrMerchant.balance).toBe(980);
    });
  });
});
