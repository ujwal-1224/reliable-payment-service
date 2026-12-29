/**
 * Webhook BullMQ Worker
 *
 * Processes queued webhook events asynchronously via webhookService.processEvent().
 * - Retry policy: 5 attempts with exponential backoff (1s, 4s, 16s, 64s, 256s).
 * - Idempotency: processEvent() checks WebhookEvent.processedAt so crash restarts
 *   never double-apply transitions or ledger entries.
 * - Dead-letter: once max attempts are exhausted, moves the job to dead-letter.
 */

const { Worker } = require('bullmq');
const env = require('../../config/env');
const { createRedisConnection } = require('../../config/redis');
const {
  QUEUE_NAMES,
  getQueuePrefix,
  enqueueNotification,
} = require('../queues');
const { moveToDeadLetter } = require('../deadLetterQueue');
const webhookService = require('../../services/webhook.service');
const logger = require('../../utils/logger');

const createWebhookWorker = ({
  backoffBaseMs = 1000,
  concurrency = 5,
  lockDuration = 30000,
  stalledInterval = 30000,
} = {}) => {
  const connection = createRedisConnection(env.redisUrl);

  const worker = new Worker(
    QUEUE_NAMES.WEBHOOK_PROCESSING,
    async (job) => {
      const { eventId, eventType } = job.data;
      logger.debug(`[WebhookWorker] Processing job '${job.id}' (attempt ${job.attemptsMade + 1})`);

      try {
        const result = await webhookService.processEvent(eventId);

        if (result?.processed && result.paymentId) {
          await enqueueNotification({
            paymentId: result.paymentId,
            status: result.status,
            eventType,
          });
        }

        return result;
      } catch (err) {
        const maxAttempts = job.opts?.attempts || 5;
        if (job.attemptsMade + 1 >= maxAttempts) {
          await moveToDeadLetter(job, err);
        }
        throw err;
      }
    },
    {
      connection,
      prefix: getQueuePrefix(),
      concurrency,
      lockDuration,
      stalledInterval,
      settings: {
        backoffStrategy: (attemptsMade) =>
          Math.pow(4, Math.max(0, attemptsMade - 1)) * backoffBaseMs,
      },
    }
  );

  worker.on('error', (err) => {
    logger.error(`[WebhookWorker] Worker error: ${err.message}`);
  });

  const close = async (force = false) => {
    await worker.close(force);
    await connection.quit().catch(() => {});
  };

  return { worker, close };
};

module.exports = { createWebhookWorker };
