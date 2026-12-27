/**
 * MongoDB Connection
 *
 * Connects to MongoDB as a REPLICA SET. This is non-negotiable because
 * multi-document transactions (which we use for atomic status + ledger updates)
 * require a replica set. A standalone MongoDB instance will throw
 * "Transaction numbers are only allowed on a replica set member" errors.
 *
 * For local development, use a single-node replica set or MongoDB Atlas (free tier).
 */

const mongoose = require('mongoose');
const logger = require('../utils/logger');

/**
 * Connect to MongoDB.
 * @param {string} uri - MongoDB connection string (must include replicaSet param or use Atlas)
 */
const connectDB = async (uri) => {
  try {
    await mongoose.connect(uri);
    logger.info('✅ MongoDB connected (replica set)');
  } catch (err) {
    logger.error(`❌ MongoDB connection failed: ${err.message}`);
    process.exit(1);
  }
};

/**
 * Disconnect from MongoDB. Used in graceful shutdown and test teardown.
 */
const disconnectDB = async () => {
  await mongoose.disconnect();
  logger.info('MongoDB disconnected');
};

module.exports = { connectDB, disconnectDB };

