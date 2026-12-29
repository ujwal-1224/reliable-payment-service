const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../src/app');
const Payment = require('../src/models/Payment');
const paymentService = require('../src/services/payment.service');
const { canTransition, assertTransition } = require('../src/services/stateMachine');
const { PAYMENT_STATUS } = require('../src/utils/constants');

const registerUser = async (email, name = 'Test User') => {
  const res = await request(app).post('/api/auth/register').send({
    name,
    email,
    password: 'password123',
  });
  return {
    token: res.body.data.token,
    user: res.body.data.user,
  };
};

const createTestPayment = async (token, key, amount = 10000) => {
  const res = await request(app)
    .post('/api/payments')
    .set('Authorization', `Bearer ${token}`)
    .set('Idempotency-Key', key)
    .send({ amount, currency: 'INR' });
  return res.body.data.payment;
};

describe('Stage 3 Checkpoint: Payment State Machine', () => {
  let tokenA;
  let tokenB;

  beforeEach(async () => {
    ({ token: tokenA } = await registerUser('sm-usera@example.com', 'User A'));
    ({ token: tokenB } = await registerUser('sm-userb@example.com', 'User B'));
  });

  describe('Transition Map Rules', () => {
    it('should allow valid transitions and reject invalid ones', () => {
      expect(canTransition('created', 'authorized')).toBe(true);
      expect(canTransition('created', 'failed')).toBe(true);
      expect(canTransition('authorized', 'captured')).toBe(true);
      expect(canTransition('authorized', 'failed')).toBe(true);
      expect(canTransition('captured', 'refunded')).toBe(true);

      expect(canTransition('created', 'captured')).toBe(false);
      expect(canTransition('created', 'refunded')).toBe(false);
      expect(canTransition('captured', 'authorized')).toBe(false);
      expect(canTransition('refunded', 'captured')).toBe(false);
      expect(canTransition('failed', 'authorized')).toBe(false);

      expect(() => assertTransition('created', 'captured')).toThrow(
        /Invalid payment state transition/i
      );
    });
  });

  describe('Lifecycle Happy Path & Status History', () => {
    it('should transition created -> authorized -> captured -> refunded and record statusHistory', async () => {
      const payment = await createTestPayment(tokenA, 'sm-happy-1');
      expect(payment.status).toBe('created');

      // Authorize via shared executeTransition (simulating provider/webhook authorization)
      const authorized = await paymentService.executeTransition(
        payment._id,
        PAYMENT_STATUS.AUTHORIZED,
        null,
        { reason: 'Authorized by provider', providerPaymentId: 'pay_test_001' }
      );
      expect(authorized.status).toBe('authorized');
      expect(authorized.providerPaymentId).toBe('pay_test_001');

      // Capture via HTTP API
      const captureRes = await request(app)
        .post(`/api/payments/${payment._id}/capture`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ reason: 'Merchant captured order' });

      expect(captureRes.status).toBe(200);
      expect(captureRes.body.data.payment.status).toBe('captured');

      // Refund via HTTP API
      const refundRes = await request(app)
        .post(`/api/payments/${payment._id}/refund`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ reason: 'Customer returned item' });

      expect(refundRes.status).toBe(200);
      const finalPayment = refundRes.body.data.payment;
      expect(finalPayment.status).toBe('refunded');

      expect(finalPayment.statusHistory).toHaveLength(4);
      expect(finalPayment.statusHistory.map((h) => [h.from, h.to])).toEqual([
        [null, 'created'],
        ['created', 'authorized'],
        ['authorized', 'captured'],
        ['captured', 'refunded'],
      ]);
      expect(finalPayment.statusHistory[2].reason).toBe('Merchant captured order');
      expect(finalPayment.statusHistory[3].reason).toBe('Customer returned item');
    });
  });

  describe('Invalid Transitions, Double Refunds & Terminal States', () => {
    it('should reject skipping authorized (created -> captured) with 409', async () => {
      const payment = await createTestPayment(tokenA, 'sm-skip-1');

      const res = await request(app)
        .post(`/api/payments/${payment._id}/capture`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({});

      expect(res.status).toBe(409);
      expect(res.body.errorCode).toBe('INVALID_STATE_TRANSITION');

      const dbPayment = await Payment.findById(payment._id);
      expect(dbPayment.status).toBe('created');
      expect(dbPayment.statusHistory).toHaveLength(1);
    });

    it('should reject double refund with 409', async () => {
      const payment = await createTestPayment(tokenA, 'sm-double-refund-1');

      await paymentService.executeTransition(payment._id, PAYMENT_STATUS.AUTHORIZED);
      await request(app)
        .post(`/api/payments/${payment._id}/capture`)
        .set('Authorization', `Bearer ${tokenA}`);

      const firstRefund = await request(app)
        .post(`/api/payments/${payment._id}/refund`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ reason: 'First refund' });

      expect(firstRefund.status).toBe(200);
      expect(firstRefund.body.data.payment.status).toBe('refunded');

      const secondRefund = await request(app)
        .post(`/api/payments/${payment._id}/refund`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ reason: 'Duplicate refund attempt' });

      expect(secondRefund.status).toBe(409);
      expect(secondRefund.body.errorCode).toBe('INVALID_STATE_TRANSITION');

      const dbPayment = await Payment.findById(payment._id);
      expect(dbPayment.statusHistory).toHaveLength(4);
    });

    it('should treat failed as terminal and reject any subsequent transition', async () => {
      const payment = await createTestPayment(tokenA, 'sm-failed-1');

      const failed = await paymentService.executeTransition(
        payment._id,
        PAYMENT_STATUS.FAILED,
        null,
        { reason: 'Card declined' }
      );
      expect(failed.status).toBe('failed');

      await expect(
        paymentService.executeTransition(payment._id, PAYMENT_STATUS.AUTHORIZED)
      ).rejects.toThrow(/Invalid payment state transition/);

      const captureRes = await request(app)
        .post(`/api/payments/${payment._id}/capture`)
        .set('Authorization', `Bearer ${tokenA}`);
      expect(captureRes.status).toBe(409);

      const refundRes = await request(app)
        .post(`/api/payments/${payment._id}/refund`)
        .set('Authorization', `Bearer ${tokenA}`);
      expect(refundRes.status).toBe(409);
    });

    it('should support returnNullOnInvalid option and return null inside an external session', async () => {
      const payment = await createTestPayment(tokenA, 'sm-null-opt-1');
      const session = await mongoose.startSession();

      try {
        let result;
        await session.withTransaction(async () => {
          result = await paymentService.executeTransition(
            payment._id,
            PAYMENT_STATUS.CAPTURED,
            session,
            { returnNullOnInvalid: true }
          );
        });
        expect(result).toBeNull();
      } finally {
        await session.endSession();
      }
    });
  });

  describe('Concurrency & Ownership Enforcement', () => {
    it('should allow only 1 winner when 5 concurrent capture requests race', async () => {
      const payment = await createTestPayment(tokenA, 'sm-concurrent-capture-1');
      await paymentService.executeTransition(payment._id, PAYMENT_STATUS.AUTHORIZED);

      const responses = await Promise.all(
        Array.from({ length: 5 }, () =>
          request(app)
            .post(`/api/payments/${payment._id}/capture`)
            .set('Authorization', `Bearer ${tokenA}`)
            .send({})
        )
      );

      const successes = responses.filter((r) => r.status === 200);
      const conflicts = responses.filter((r) => r.status === 409);

      expect(successes).toHaveLength(1);
      expect(conflicts).toHaveLength(4);

      const dbPayment = await Payment.findById(payment._id);
      expect(dbPayment.status).toBe('captured');
      expect(
        dbPayment.statusHistory.filter((h) => h.to === PAYMENT_STATUS.CAPTURED)
      ).toHaveLength(1);
    });

    it('should reject capture/refund on another user payment with 404', async () => {
      const payment = await createTestPayment(tokenA, 'sm-owner-1');
      await paymentService.executeTransition(payment._id, PAYMENT_STATUS.AUTHORIZED);

      const res = await request(app)
        .post(`/api/payments/${payment._id}/capture`)
        .set('Authorization', `Bearer ${tokenB}`);

      expect(res.status).toBe(404);
    });
  });
});
