/**
 * Dead-Letter Queue (DLQ) Helpers
 *
 * When a webhook or background job exhausts all retry attempts, it is moved into
 * the dedicated `dead-letter` queue with failure context and the WebhookEvent
 * record is marked `status: 'failed'`. Admins can list and replay these jobs.
 */

const WebhookEvent = require('../models/WebhookEvent');
const AppError = require('../utils/AppError');
const logger = require('../utils/logger');
const {
  getDeadLetterQueue,
  getWebhookQueue,
  enqueueWebhookEvent,
} = require('./queues');

/**
 * Persist an exhausted job into the dead-letter queue and mark WebhookEvent failed.
 */
const moveToDeadLetter = async (job, error) => {
  const { eventId, eventType } = job.data || {};
  const dlq = getDeadLetterQueue();

  const dlqJob = await dlq.add(
    'failed-webhook',
    {
      originalQueue: job.queueName,
      originalJobId: job.id,
      eventId,
      eventType,
      payload: job.data,
      failedReason: error?.message || 'Unknown failure',
      attemptsMade: job.attemptsMade,
      failedAt: new Date().toISOString(),
    },
    {
      jobId: eventId ? `dlq-${eventId}-${Date.now()}` : undefined,
    }
  );

  if (eventId) {
    await WebhookEvent.updateOne(
      { eventId, processedAt: null },
      {
        $set: {
          status: 'failed',
          errorMessage: error?.message || 'Max retries exhausted',
        },
      }
    );
  }

  logger.error(
    `[DLQ] Moved job '${job.id}' (eventId: ${eventId}) to dead-letter queue: ${error?.message}`
  );

  return dlqJob;
};

/**
 * List entries currently in the dead-letter queue.
 */
const listDeadLetterJobs = async ({ start = 0, end = 50 } = {}) => {
  const dlq = getDeadLetterQueue();
  const jobs = await dlq.getJobs(['waiting', 'delayed', 'active', 'failed'], start, end);

  return jobs.map((job) => ({
    jobId: job.id,
    name: job.name,
    data: job.data,
    timestamp: job.timestamp,
  }));
};

/**
 * Replay a dead-letter job by its DLQ jobId (or original eventId).
 * Resets WebhookEvent status to 'pending', removes any lingering job with the
 * same jobId, re-enqueues into webhook-processing, and removes the DLQ item.
 */
const replayDeadLetterJob = async (jobId) => {
  const dlq = getDeadLetterQueue();
  let dlqJob = await dlq.getJob(jobId);

  // Also allow looking up by original eventId / originalJobId for convenience
  if (!dlqJob) {
    const allJobs = await dlq.getJobs(['waiting', 'delayed', 'failed'], 0, 100);
    dlqJob = allJobs.find(
      (j) => j.data?.eventId === jobId || j.data?.originalJobId === jobId
    );
  }

  if (!dlqJob) {
    throw new AppError(`Dead-letter job '${jobId}' not found`, 404, 'DLQ_JOB_NOT_FOUND');
  }

  const { eventId, eventType } = dlqJob.data;
  if (!eventId) {
    throw new AppError('Dead-letter job is missing eventId', 400, 'INVALID_DLQ_JOB');
  }

  await WebhookEvent.updateOne(
    { eventId, processedAt: null },
    { $set: { status: 'pending', errorMessage: null } }
  );

  // Clear any lingering job with jobId = eventId before re-enqueueing
  const webhookQueue = getWebhookQueue();
  const existing = await webhookQueue.getJob(eventId);
  if (existing) {
    await existing.remove();
  }

  const requeued = await enqueueWebhookEvent(eventId, eventType);
  await dlqJob.remove();

  logger.info(`[DLQ] Replayed dead-letter job '${dlqJob.id}' for eventId '${eventId}'`);

  return {
    requeuedJobId: requeued.id,
    eventId,
    eventType,
  };
};

module.exports = {
  moveToDeadLetter,
  listDeadLetterJobs,
  replayDeadLetterJob,
};
