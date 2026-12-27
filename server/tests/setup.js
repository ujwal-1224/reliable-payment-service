/**
 * Jest Global Test Setup
 *
 * Uses MongoMemoryReplSet to spin up a single-node in-memory MongoDB replica set.
 * This guarantees real multi-document transaction support during automated tests.
 */

const { MongoMemoryReplSet } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const User = require('../src/models/User');

let replSet;

beforeAll(async () => {
  // Start in-memory replica set (1 node is sufficient for transaction support)
  replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });

  const uri = replSet.getUri();
  await mongoose.connect(uri);

  // Ensure indexes are built before running test assertions
  await User.init();
});

afterEach(async () => {
  // Clear all collections between test cases
  const collections = mongoose.connection.collections;
  for (const key in collections) {
    await collections[key].deleteMany({});
  }
});

afterAll(async () => {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
  if (replSet) {
    await replSet.stop();
  }
});

