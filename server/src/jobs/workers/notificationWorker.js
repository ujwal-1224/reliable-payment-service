/**
 * Notification BullMQ Worker
 *
 * Consumes payment lifecycle notification jobs (email/push integration point).
 */

const { Worker } = require('bullmq');
const env = require('../../config/env');
const { createRedisConnection } = require('../../config/redis');
const { QUEUE_NAMES, getQueuePrefix } = require('../queues');
const logger = require('../../utils/logger');

const createNotificationWorker = ({ concurrency = 5 } = {}) => {
  const connection = createRedisConnection(env.redisUrl);

  const worker = new Worker(
    QUEUE_NAMES.NOTIFICATIONS,
    async (job) => {
      const { paymentId, status, eventType } = job.data;
      logger.info(
        `[NotificationWorker] Payment ${paymentId} transitioned to '${status}' (${eventType})`
      );
      return { notified: true, paymentId, status };
    },
    {
      connection,
      prefix: getQueuePrefix(),
      concurrency,
    }
  );

  worker.on('error', (err) => {
    logger.error(`[NotificationWorker] Worker error: ${err.message}`);
  });

  const close = async (force = false) => {
    await worker.close(force);
    await connection.quit().catch(() => {});
  };

  return { worker, close };
};

module.exports = { createNotificationWorker };
