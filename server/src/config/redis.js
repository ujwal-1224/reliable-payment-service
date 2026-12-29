/**
 * Redis Connection
 *
 * Provides both a shared Redis singleton (for queues) and a factory
 * createRedisConnection() (for BullMQ Workers, which use blocking commands
 * and require dedicated connections).
 */

const Redis = require('ioredis');
const logger = require('../utils/logger');

let connection = null;

/**
 * Create a new ioredis connection configured for BullMQ.
 * @param {string} url - Redis connection URL
 * @returns {Redis}
 */
const createRedisConnection = (url) => {
  const client = new Redis(url, {
    maxRetriesPerRequest: null, // Required by BullMQ
    enableReadyCheck: false,
  });

  client.on('error', (err) => {
    logger.error(`❌ Redis error: ${err.message}`);
  });

  return client;
};

/**
 * Get or create the shared Redis connection singleton.
 * @param {string} url - Redis connection URL
 * @returns {Redis} ioredis connection instance
 */
const getRedisConnection = (url) => {
  if (connection) return connection;

  connection = createRedisConnection(url);
  connection.on('connect', () => {
    logger.info('✅ Redis connected');
  });

  return connection;
};

/**
 * Disconnect the shared Redis singleton. Used in graceful shutdown.
 */
const disconnectRedis = async () => {
  if (connection) {
    await connection.quit();
    connection = null;
    logger.info('Redis disconnected');
  }
};

module.exports = {
  createRedisConnection,
  getRedisConnection,
  disconnectRedis,
};
