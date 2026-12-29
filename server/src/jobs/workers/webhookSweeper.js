/**
 * Webhook Sweeper
 *
 * Safety net for the crash window between inserting a WebhookEvent in MongoDB
 * and enqueueing its BullMQ job in Redis. Periodically scans for `pending`
 * WebhookEvent rows older than `staleThresholdMs` (default 5 minutes) with
 * `processedAt: null` and re-enqueues them with jobId = eventId.
 */

const WebhookEvent = require('../../models/WebhookEvent');
const { enqueueWebhookEvent } = require('../queues');
const logger = require('../../utils/logger');

const DEFAULT_STALE_THRESHOLD_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_SWEEP_INTERVAL_MS = 60 * 1000; // 1 minute

/**
 * Scan for stale pending WebhookEvents and re-enqueue them.
 */
const sweepStalePendingEvents = async ({
  staleThresholdMs = DEFAULT_STALE_THRESHOLD_MS,
  limit = 100,
} = {}) => {
  const cutoff = new Date(Date.now() - staleThresholdMs);

  const staleEvents = await WebhookEvent.find({
    status: 'pending',
    processedAt: null,
    createdAt: { $lte: cutoff },
  })
    .sort({ createdAt: 1 })
    .limit(limit);

  const requeuedIds = [];

  for (const eventDoc of staleEvents) {
    await enqueueWebhookEvent(eventDoc.eventId, eventDoc.eventType);
    requeuedIds.push(eventDoc.eventId);
  }

  if (requeuedIds.length > 0) {
    logger.warn(
      `[WebhookSweeper] Re-enqueued ${requeuedIds.length} stale pending webhook event(s)`
    );
  }

  return {
    scanned: staleEvents.length,
    requeuedCount: requeuedIds.length,
    requeuedIds,
  };
};

/**
 * Start a recurring sweeper interval. Returns a stop() handle for shutdown.
 */
const startWebhookSweeper = ({
  intervalMs = DEFAULT_SWEEP_INTERVAL_MS,
  staleThresholdMs = DEFAULT_STALE_THRESHOLD_MS,
} = {}) => {
  const timer = setInterval(() => {
    sweepStalePendingEvents({ staleThresholdMs }).catch((err) => {
      logger.error(`[WebhookSweeper] Sweep error: ${err.message}`);
    });
  }, intervalMs);

  if (timer.unref) timer.unref();

  return {
    stop: () => clearInterval(timer),
  };
};

module.exports = {
  DEFAULT_STALE_THRESHOLD_MS,
  DEFAULT_SWEEP_INTERVAL_MS,
  sweepStalePendingEvents,
  startWebhookSweeper,
};
