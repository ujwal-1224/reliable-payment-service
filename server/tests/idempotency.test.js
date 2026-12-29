const request = require('supertest');
const app = require('../src/app');
const Payment = require('../src/models/Payment');
const paymentService = require('../src/services/payment.service');

const registerAndGetToken = async (email, name = 'Test User') => {
  const res = await request(app)
    .post('/api/auth/register')
    .send({
      name,
      email,
      password: 'password123',
    });

  return {
    token: res.body.data.token,
    user: res.body.data.user,
  };
};

describe('Stage 2 Checkpoint: Payment API with Insert-First Idempotency', () => {
  let tokenA;
  let userA;
  let tokenB;
  let userB;

  beforeEach(async () => {
    ({ token: tokenA, user: userA } = await registerAndGetToken('usera@example.com', 'User A'));
    ({ token: tokenB, user: userB } = await registerAndGetToken('userb@example.com', 'User B'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('Input & Header Validation', () => {
    it('should reject unauthenticated requests (401)', async () => {
      const res = await request(app)
        .post('/api/payments')
        .set('Idempotency-Key', 'key-unauth')
        .send({ amount: 5000, currency: 'INR' });

      expect(res.status).toBe(401);
    });

    it('should reject missing Idempotency-Key header (400)', async () => {
      const res = await request(app)
        .post('/api/payments')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ amount: 5000, currency: 'INR' });

      expect(res.status).toBe(400);
      expect(res.body.errorCode).toBe('MISSING_IDEMPOTENCY_KEY');
    });

    it('should reject float or non-positive amounts (400)', async () => {
      const floatRes = await request(app)
        .post('/api/payments')
        .set('Authorization', `Bearer ${tokenA}`)
        .set('Idempotency-Key', 'key-float')
        .send({ amount: 10.5, currency: 'INR' });

      expect(floatRes.status).toBe(400);

      const zeroRes = await request(app)
        .post('/api/payments')
        .set('Authorization', `Bearer ${tokenA}`)
        .set('Idempotency-Key', 'key-zero')
        .send({ amount: 0, currency: 'INR' });

      expect(zeroRes.status).toBe(400);
    });
  });

  describe('Idempotent Creation, Replay, Mismatch & In-Flight Handling', () => {
    it('should create a payment (201) and return cached response (200) on replay', async () => {
      const key = 'order-replay-1';

      const first = await request(app)
        .post('/api/payments')
        .set('Authorization', `Bearer ${tokenA}`)
        .set('Idempotency-Key', key)
        .send({ amount: 10050, currency: 'INR', metadata: { orderRef: 'ORD-1' } });

      expect(first.status).toBe(201);
      expect(first.body.data.idempotentReplay).toBe(false);
      expect(first.body.data.payment.amount).toBe(10050);
      expect(first.body.data.payment.status).toBe('created');

      // Replay with identical payload but different key order in metadata/body
      const replay = await request(app)
        .post('/api/payments')
        .set('Authorization', `Bearer ${tokenA}`)
        .set('Idempotency-Key', key)
        .send({ currency: 'INR', metadata: { orderRef: 'ORD-1' }, amount: 10050 });

      expect(replay.status).toBe(200);
      expect(replay.body.data.idempotentReplay).toBe(true);
      expect(replay.body.data.payment._id).toBe(first.body.data.payment._id);

      const count = await Payment.countDocuments({ userId: userA.id, idempotencyKey: key });
      expect(count).toBe(1);
    });

    it('should return 422 when reusing an Idempotency-Key with a different body', async () => {
      const key = 'order-mismatch-1';

      const first = await request(app)
        .post('/api/payments')
        .set('Authorization', `Bearer ${tokenA}`)
        .set('Idempotency-Key', key)
        .send({ amount: 5000, currency: 'INR' });

      expect(first.status).toBe(201);

      const mismatch = await request(app)
        .post('/api/payments')
        .set('Authorization', `Bearer ${tokenA}`)
        .set('Idempotency-Key', key)
        .send({ amount: 9999, currency: 'INR' });

      expect(mismatch.status).toBe(422);
      expect(mismatch.body.errorCode).toBe('IDEMPOTENCY_KEY_MISMATCH');
    });

    it('should return 409 Conflict when a duplicate request arrives while the first is in-flight', async () => {
      const key = 'order-inflight-1';
      let releaseProvider;
      let providerStarted;

      const startedPromise = new Promise((resolve) => {
        providerStarted = resolve;
      });

      jest.spyOn(paymentService, 'resolveProviderOrder').mockImplementation(
        () =>
          new Promise((resolve) => {
            providerStarted();
            releaseProvider = () => resolve('order_test_123');
          })
      );

      // Supertest requests are lazy thenables; attach .then() to dispatch immediately
      const firstRequestPromise = request(app)
        .post('/api/payments')
        .set('Authorization', `Bearer ${tokenA}`)
        .set('Idempotency-Key', key)
        .send({ amount: 2500, currency: 'INR' })
        .then((res) => res);

      let firstRes;
      try {
        await startedPromise;

        // Second identical request arrives while first is in-flight
        const inflightDup = await request(app)
          .post('/api/payments')
          .set('Authorization', `Bearer ${tokenA}`)
          .set('Idempotency-Key', key)
          .send({ amount: 2500, currency: 'INR' });

        expect(inflightDup.status).toBe(409);
        expect(inflightDup.body.errorCode).toBe('IDEMPOTENCY_IN_PROGRESS');
      } finally {
        if (releaseProvider) releaseProvider();
        firstRes = await firstRequestPromise;
      }

      expect(firstRes.status).toBe(201);
      expect(firstRes.body.data.payment.providerOrderId).toBe('order_test_123');

      // Third request after completion gets cached 200 response
      const replayRes = await request(app)
        .post('/api/payments')
        .set('Authorization', `Bearer ${tokenA}`)
        .set('Idempotency-Key', key)
        .send({ amount: 2500, currency: 'INR' });

      expect(replayRes.status).toBe(200);
      expect(replayRes.body.data.payment._id).toBe(firstRes.body.data.payment._id);
    });

    it('should create exactly 1 payment when 10 parallel identical requests are fired', async () => {
      const key = 'parallel-10-key';

      const responses = await Promise.all(
        Array.from({ length: 10 }, () =>
          request(app)
            .post('/api/payments')
            .set('Authorization', `Bearer ${tokenA}`)
            .set('Idempotency-Key', key)
            .send({ amount: 7500, currency: 'INR' })
        )
      );

      const createdResponses = responses.filter((r) => r.status === 201);
      const duplicateResponses = responses.filter((r) => r.status === 200 || r.status === 409);

      expect(createdResponses).toHaveLength(1);
      expect(duplicateResponses).toHaveLength(9);

      const count = await Payment.countDocuments({ userId: userA.id, idempotencyKey: key });
      expect(count).toBe(1);
    });

    it('should scope Idempotency-Key per user (compound index { userId, idempotencyKey })', async () => {
      const sharedKey = 'shared-user-key-1';

      const resA = await request(app)
        .post('/api/payments')
        .set('Authorization', `Bearer ${tokenA}`)
        .set('Idempotency-Key', sharedKey)
        .send({ amount: 1000, currency: 'INR' });

      const resB = await request(app)
        .post('/api/payments')
        .set('Authorization', `Bearer ${tokenB}`)
        .set('Idempotency-Key', sharedKey)
        .send({ amount: 2000, currency: 'USD' });

      expect(resA.status).toBe(201);
      expect(resB.status).toBe(201);
      expect(resA.body.data.payment._id).not.toBe(resB.body.data.payment._id);

      const totalCount = await Payment.countDocuments({ idempotencyKey: sharedKey });
      expect(totalCount).toBe(2);
    });
  });

  describe('User-Scoped Read Endpoints', () => {
    it('should list only the authenticated user payments and block cross-user reads', async () => {
      const createA = await request(app)
        .post('/api/payments')
        .set('Authorization', `Bearer ${tokenA}`)
        .set('Idempotency-Key', 'user-a-read-1')
        .send({ amount: 3000, currency: 'INR' });

      await request(app)
        .post('/api/payments')
        .set('Authorization', `Bearer ${tokenB}`)
        .set('Idempotency-Key', 'user-b-read-1')
        .send({ amount: 4000, currency: 'INR' });

      const listA = await request(app)
        .get('/api/payments')
        .set('Authorization', `Bearer ${tokenA}`);

      expect(listA.status).toBe(200);
      expect(listA.body.data.payments).toHaveLength(1);
      expect(listA.body.data.payments[0].userId).toBe(userA.id);

      const listB = await request(app)
        .get('/api/payments')
        .set('Authorization', `Bearer ${tokenB}`);

      expect(listB.status).toBe(200);
      expect(listB.body.data.payments).toHaveLength(1);
      expect(listB.body.data.payments[0].userId).toBe(userB.id);

      // User B tries to fetch User A's payment by ID -> 404
      const paymentAId = createA.body.data.payment._id;
      const forbiddenGet = await request(app)
        .get(`/api/payments/${paymentAId}`)
        .set('Authorization', `Bearer ${tokenB}`);

      expect(forbiddenGet.status).toBe(404);

      // User A fetches their own payment -> 200
      const ownGet = await request(app)
        .get(`/api/payments/${paymentAId}`)
        .set('Authorization', `Bearer ${tokenA}`);

      expect(ownGet.status).toBe(200);
      expect(ownGet.body.data.payment._id).toBe(paymentAId);
    });
  });
});
