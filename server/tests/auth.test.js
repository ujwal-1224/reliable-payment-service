const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../src/app');
const User = require('../src/models/User');

describe('Stage 1 Checkpoint: Auth & MongoDB Multi-Document Transactions', () => {
  describe('User Registration', () => {
    it('should register a new user successfully and return user object + JWT token', async () => {
      const res = await request(app)
        .post('/api/auth/register')
        .send({
          name: 'Alice Johnson',
          email: 'alice@example.com',
          password: 'password123',
          role: 'user',
        });

      expect(res.status).toBe(201);
      expect(res.body.status).toBe('success');
      expect(res.body.data.user).toBeDefined();
      expect(res.body.data.user.email).toBe('alice@example.com');
      expect(res.body.data.user.name).toBe('Alice Johnson');
      expect(res.body.data.user.role).toBe('user');
      expect(res.body.data.user.password).toBeUndefined();
      expect(res.body.data.token).toBeDefined();

      const savedUser = await User.findOne({ email: 'alice@example.com' });
      expect(savedUser).not.toBeNull();
    });

    it('should reject registration if email is already taken (409 Conflict)', async () => {
      await User.create({
        name: 'Existing User',
        email: 'duplicate@example.com',
        password: 'password123',
      });

      const res = await request(app)
        .post('/api/auth/register')
        .send({
          name: 'Another User',
          email: 'duplicate@example.com',
          password: 'password456',
        });

      expect(res.status).toBe(409);
      expect(res.body.message).toMatch(/already registered/i);
    });

    it('should reject registration with invalid input (400 Bad Request)', async () => {
      const res = await request(app)
        .post('/api/auth/register')
        .send({
          name: 'A', // min 2
          email: 'not-an-email',
          password: '123', // min 6
        });

      expect(res.status).toBe(400);
    });
  });

  describe('User Login & Protected Route', () => {
    beforeEach(async () => {
      await User.create({
        name: 'Bob Smith',
        email: 'bob@example.com',
        password: 'securePassword123',
        role: 'admin',
      });
    });

    it('should log in successfully with valid credentials and return JWT', async () => {
      const res = await request(app)
        .post('/api/auth/login')
        .send({
          email: 'bob@example.com',
          password: 'securePassword123',
        });

      expect(res.status).toBe(200);
      expect(res.body.data.token).toBeDefined();
      expect(res.body.data.user.email).toBe('bob@example.com');
      expect(res.body.data.user.role).toBe('admin');
    });

    it('should reject login with wrong password (401 Unauthorized)', async () => {
      const res = await request(app)
        .post('/api/auth/login')
        .send({
          email: 'bob@example.com',
          password: 'wrongPassword',
        });

      expect(res.status).toBe(401);
    });

    it('should access /api/auth/me when authenticated with Bearer token', async () => {
      const loginRes = await request(app)
        .post('/api/auth/login')
        .send({
          email: 'bob@example.com',
          password: 'securePassword123',
        });

      const token = loginRes.body.data.token;

      const meRes = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${token}`);

      expect(meRes.status).toBe(200);
      expect(meRes.body.data.user.name).toBe('Bob Smith');
      expect(meRes.body.data.user.email).toBe('bob@example.com');
      expect(meRes.body.data.user.role).toBe('admin');
    });

    it('should reject /api/auth/me without token (401)', async () => {
      const res = await request(app).get('/api/auth/me');
      expect(res.status).toBe(401);
    });
  });

  describe('MongoDB Replica Set Multi-Document Transactions', () => {
    it('should COMMIT all operations inside session.withTransaction()', async () => {
      const session = await mongoose.startSession();

      await session.withTransaction(async () => {
        await User.create(
          [
            {
              name: 'Tx User 1',
              email: 'tx1@example.com',
              password: 'password123',
            },
            {
              name: 'Tx User 2',
              email: 'tx2@example.com',
              password: 'password123',
            },
          ],
          { session, ordered: true }
        );
      });

      await session.endSession();

      // Verify both documents persisted after commit
      const user1 = await User.findOne({ email: 'tx1@example.com' });
      const user2 = await User.findOne({ email: 'tx2@example.com' });

      expect(user1).not.toBeNull();
      expect(user2).not.toBeNull();
      expect(user1.name).toBe('Tx User 1');
      expect(user2.name).toBe('Tx User 2');
    });

    it('should ROLL BACK all operations when an error occurs inside session.withTransaction()', async () => {
      const session = await mongoose.startSession();

      const transactionPromise = session.withTransaction(async () => {
        await User.create(
          [
            {
              name: 'Rollback User',
              email: 'rollback@example.com',
              password: 'password123',
            },
          ],
          { session }
        );

        // Intentionally throw an error mid-transaction to force abort
        throw new Error('Simulated failure triggering transaction rollback');
      });

      await expect(transactionPromise).rejects.toThrow(
        'Simulated failure triggering transaction rollback'
      );

      await session.endSession();

      // Verify document was NOT persisted to DB
      const user = await User.findOne({ email: 'rollback@example.com' });
      expect(user).toBeNull();
    });
  });
});

