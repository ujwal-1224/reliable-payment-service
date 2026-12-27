/**
 * Redis Connection
 *
 * Creates a shared Redis connection for BullMQ job queues.
 * Wired up in Stage 1, actively used starting in Stage 6.
 *
 * WHY ioredis: BullMQ requires ioredis (not the `redis` package).
 * We export the connection so BullMQ queues and workers can share it.
 */

const Redis = require('ioredis');
const logger = require('../utils/logger');

let connection = null;

/**
 * Get or create the Redis connection singleton.
 * @param {string} url - Redis connection URL
 * @returns {Redis} ioredis connection instance
 */
const getRedisConnection = (url) => {
  if (connection) return connection;

  connection = new Redis(url, {
    maxRetriesPerRequest: null, // Required by BullMQ
    enableReadyCheck: false,
  });

  connection.on('connect', () => {
    logger.info('✅ Redis connected');
  });

  connection.on('error', (err) => {
    logger.error(`❌ Redis error: ${err.message}`);
  });

  return connection;
};

/**
 * Disconnect Redis. Used in graceful shutdown.
 */
const disconnectRedis = async () => {
  if (connection) {
    await connection.quit();
    connection = null;
    logger.info('Redis disconnected');
  }
};

module.exports = { getRedisConnection, disconnectRedis };

