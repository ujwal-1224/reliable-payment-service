/**
 * Reconciliation BullMQ Worker
 *
 * Executes both scheduled (hourly repeatable) and on-demand reconciliation jobs.
 */

const { Worker } = require('bullmq');
const env = require('../../config/env');
const { createRedisConnection } = require('../../config/redis');
const {
  QUEUE_NAMES,
  getQueuePrefix,
  getReconciliationQueue,
} = require('../queues');
const reconciliationService = require('../../services/reconciliation.service');
const logger = require('../../utils/logger');

const DEFAULT_RECONCILIATION_INTERVAL_MS = 60 * 60 * 1000; // Hourly

const createReconciliationWorker = ({ concurrency = 1 } = {}) => {
  const connection = createRedisConnection(env.redisUrl);

  const worker = new Worker(
    QUEUE_NAMES.RECONCILIATION,
    async (job) => {
      const { rangeStart, rangeEnd, triggeredBy } = job.data || {};
      logger.info(`[ReconciliationWorker] Running reconciliation job '${job.id}'`);

      const report = await reconciliationService.runReconciliation({
        rangeStart,
        rangeEnd,
        triggeredBy: triggeredBy || 'schedule',
      });

      if (report.status === 'discrepancies_found') {
        logger.warn(
          `[ReconciliationWorker] Report ${report._id} found ${report.mismatches.length} mismatch(es)`
        );
      } else {
        logger.info(`[ReconciliationWorker] Report ${report._id} is clean`);
      }

      return {
        reportId: report._id.toString(),
        status: report.status,
        totalChecked: report.totalChecked,
        mismatchCount: report.mismatches.length,
      };
    },
    {
      connection,
      prefix: getQueuePrefix(),
      concurrency,
    }
  );

  worker.on('error', (err) => {
    logger.error(`[ReconciliationWorker] Worker error: ${err.message}`);
  });

  const close = async (force = false) => {
    await worker.close(force);
    await connection.quit().catch(() => {});
  };

  return { worker, close };
};

/**
 * Register a repeatable reconciliation job on the BullMQ queue.
 */
const scheduleReconciliationJob = async (
  everyMs = DEFAULT_RECONCILIATION_INTERVAL_MS
) => {
  const queue = getReconciliationQueue();
  return queue.add(
    'scheduled-reconciliation',
    { triggeredBy: 'schedule' },
    {
      repeat: { every: everyMs },
      jobId: 'scheduled-reconciliation',
    }
  );
};

module.exports = {
  DEFAULT_RECONCILIATION_INTERVAL_MS,
  createReconciliationWorker,
  scheduleReconciliationJob,
};
