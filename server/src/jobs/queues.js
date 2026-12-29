/**
 * BullMQ Queue Definitions
 *
 * Queues:
 *   - webhook-processing : Async Razorpay webhook event processing (with retries)
 *   - notifications      : Payment status notification jobs
 *   - dead-letter        : Exhausted webhook/background jobs awaiting admin inspection/replay
 *   - reconciliation     : Scheduled and manual payment reconciliation jobs (Stage 7)
 */

const { Queue } = require('bullmq');
const env = require('../config/env');
const { createRedisConnection } = require('../config/redis');

const QUEUE_NAMES = Object.freeze({
  WEBHOOK_PROCESSING: 'webhook-processing',
  NOTIFICATIONS: 'notifications',
  DEAD_LETTER: 'dead-letter',
  RECONCILIATION: 'reconciliation',
});

// Isolate test queue keys in Redis so automated tests never collide with dev/prod jobs
const getQueuePrefix = () =>
  process.env.NODE_ENV === 'test' ? `bull-test-${process.pid}` : 'bull';

let sharedQueueConnection = null;
const queues = {};

const getSharedQueueConnection = () => {
  if (!sharedQueueConnection) {
    sharedQueueConnection = createRedisConnection(env.redisUrl);
  }
  return sharedQueueConnection;
};

const getQueue = (name, defaultJobOptions = {}) => {
  if (!queues[name]) {
    queues[name] = new Queue(name, {
      connection: getSharedQueueConnection(),
      prefix: getQueuePrefix(),
      defaultJobOptions,
    });
  }
  return queues[name];
};

const getWebhookQueue = () =>
  getQueue(QUEUE_NAMES.WEBHOOK_PROCESSING, {
    attempts: 5,
    backoff: {
      type: 'quadExponential',
      delay: 1000,
    },
    removeOnComplete: { count: 100 },
    removeOnFail: true, // Dead-letter handler persists exhausted jobs in DEAD_LETTER queue
  });

const getNotificationQueue = () =>
  getQueue(QUEUE_NAMES.NOTIFICATIONS, {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 1000,
    },
    removeOnComplete: { count: 100 },
    removeOnFail: { count: 100 },
  });

const getDeadLetterQueue = () =>
  getQueue(QUEUE_NAMES.DEAD_LETTER, {
    removeOnComplete: false,
    removeOnFail: false,
  });

const getReconciliationQueue = () =>
  getQueue(QUEUE_NAMES.RECONCILIATION, {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 2000,
    },
    removeOnComplete: { count: 50 },
    removeOnFail: { count: 50 },
  });

/**
 * Enqueue a webhook event for async processing using jobId = eventId
 * so BullMQ silently deduplicates duplicate enqueues.
 */
const enqueueWebhookEvent = async (eventId, eventType, extraOptions = {}) => {
  const queue = getWebhookQueue();
  return queue.add(
    'process-webhook',
    { eventId, eventType },
    {
      jobId: eventId,
      ...extraOptions,
    }
  );
};

/**
 * Enqueue a payment notification job.
 */
const enqueueNotification = async ({ paymentId, status, eventType }) => {
  const queue = getNotificationQueue();
  return queue.add('send-notification', {
    paymentId,
    status,
    eventType,
    enqueuedAt: new Date().toISOString(),
  });
};

/**
 * Enqueue an on-demand reconciliation job.
 */
const enqueueReconciliationJob = async ({
  rangeStart,
  rangeEnd,
  triggeredBy = 'manual',
} = {}) => {
  const queue = getReconciliationQueue();
  return queue.add('run-reconciliation', {
    rangeStart,
    rangeEnd,
    triggeredBy,
  });
};

/**
 * Close all open queue instances and their shared Redis connection.
 */
const closeAllQueues = async () => {
  const activeQueues = Object.values(queues);
  await Promise.all(activeQueues.map((q) => q.close()));
  for (const key of Object.keys(queues)) {
    delete queues[key];
  }
  if (sharedQueueConnection) {
    await sharedQueueConnection.quit();
    sharedQueueConnection = null;
  }
};

module.exports = {
  QUEUE_NAMES,
  getQueuePrefix,
  getWebhookQueue,
  getNotificationQueue,
  getDeadLetterQueue,
  getReconciliationQueue,
  enqueueWebhookEvent,
  enqueueNotification,
  enqueueReconciliationJob,
  closeAllQueues,
};
