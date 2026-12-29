/**
 * Jest Global Test Setup
 *
 * Uses MongoMemoryReplSet to spin up a single-node in-memory MongoDB replica set.
 * This guarantees real multi-document transaction support during automated tests.
 */

const { MongoMemoryReplSet } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const User = require('../src/models/User');
const Payment = require('../src/models/Payment');
const Account = require('../src/models/Account');
const LedgerEntry = require('../src/models/LedgerEntry');
const WebhookEvent = require('../src/models/WebhookEvent');
const ReconciliationReport = require('../src/models/ReconciliationReport');
const providerService = require('../src/services/provider.service');
const { closeAllQueues } = require('../src/jobs/queues');

let replSet;
let mockOrderSeq = 0;

beforeAll(async () => {
  // Start in-memory replica set (1 node is sufficient for transaction support)
  replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });

  const uri = replSet.getUri();
  await mongoose.connect(uri);

  // Ensure indexes are built before running test assertions
  await Promise.all([
    User.init(),
    Payment.init(),
    Account.init(),
    LedgerEntry.init(),
    WebhookEvent.init(),
    ReconciliationReport.init(),
  ]);
});

beforeEach(() => {
  // Default Razorpay provider stubs so tests run offline without real API calls.
  // Individual tests can override these with jest.spyOn(providerService, ...).
  jest.spyOn(providerService, 'createOrder').mockImplementation(async ({ amount, currency }) => ({
    id: `order_test_${++mockOrderSeq}`,
    amount,
    currency,
    status: 'created',
  }));

  jest.spyOn(providerService, 'capturePayment').mockImplementation(async (id, amount, currency) => ({
    id,
    amount,
    currency,
    status: 'captured',
  }));

  jest.spyOn(providerService, 'refundPayment').mockImplementation(async (id, amount) => ({
    id: `rfnd_test_${mockOrderSeq}`,
    payment_id: id,
    amount,
    status: 'processed',
  }));

  jest.spyOn(providerService, 'fetchPayment').mockImplementation(async (id) => ({
    id,
    status: 'captured',
  }));

  jest.spyOn(providerService, 'fetchPayments').mockResolvedValue({ items: [] });
});

afterEach(async () => {
  // Clear all collections between test cases
  const collections = mongoose.connection.collections;
  for (const key in collections) {
    await collections[key].deleteMany({});
  }
});

afterAll(async () => {
  await closeAllQueues();
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
  if (replSet) {
    await replSet.stop();
  }
});

