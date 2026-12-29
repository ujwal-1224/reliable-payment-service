/**
 * HTTP Server Entry Point
 *
 * Connects to MongoDB replica set before opening HTTP port.
 * Implements graceful shutdown on termination signals (SIGTERM, SIGINT).
 */

const env = require('./config/env');
const logger = require('./utils/logger');
const { connectDB, disconnectDB } = require('./config/db');
const { disconnectRedis } = require('./config/redis');
const ledgerService = require('./services/ledger.service');
const { closeAllQueues } = require('./jobs/queues');
const { createWebhookWorker } = require('./jobs/workers/webhookWorker');
const { createNotificationWorker } = require('./jobs/workers/notificationWorker');
const { startWebhookSweeper } = require('./jobs/workers/webhookSweeper');
const {
  createReconciliationWorker,
  scheduleReconciliationJob,
} = require('./jobs/workers/reconciliationWorker');
const app = require('./app');

let server;
let webhookWorkerHandle;
let notificationWorkerHandle;
let reconciliationWorkerHandle;
let sweeperHandle;

const startServer = async () => {
  try {
    // Connect to MongoDB replica set
    await connectDB(env.mongoUri);

    // Seed system ledger accounts (platform_fee, provider_clearing)
    await ledgerService.ensureSystemAccounts();

    // Start BullMQ background workers and stale-event sweeper
    webhookWorkerHandle = createWebhookWorker();
    notificationWorkerHandle = createNotificationWorker();
    reconciliationWorkerHandle = createReconciliationWorker();
    await scheduleReconciliationJob();
    sweeperHandle = startWebhookSweeper();
    logger.info('✅ BullMQ workers, reconciliation schedule, and webhook sweeper started');

    // Start listening
    server = app.listen(env.port, () => {
      logger.info(`🚀 Server running in ${env.nodeEnv} mode on port ${env.port}`);
    });
  } catch (err) {
    logger.error(`Failed to start server: ${err.message}`);
    process.exit(1);
  }
};

const gracefulShutdown = async (signal) => {
  logger.info(`Received ${signal}. Initiating graceful shutdown...`);

  if (server) {
    server.close(async () => {
      logger.info('HTTP server closed.');
      try {
        if (sweeperHandle) sweeperHandle.stop();
        if (webhookWorkerHandle) await webhookWorkerHandle.close();
        if (notificationWorkerHandle) await notificationWorkerHandle.close();
        if (reconciliationWorkerHandle) await reconciliationWorkerHandle.close();
        await closeAllQueues();
        await disconnectDB();
        await disconnectRedis();
        logger.info('Cleanup complete. Exiting process.');
        process.exit(0);
      } catch (err) {
        logger.error(`Error during cleanup: ${err.message}`);
        process.exit(1);
      }
    });
  } else {
    process.exit(0);
  }

  // Force exit if not closed within 10s
  setTimeout(() => {
    logger.error('Shutdown timed out after 10s. Forcing exit.');
    process.exit(1);
  }, 10000);
};

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

process.on('unhandledRejection', (err) => {
  logger.error(`UNHANDLED REJECTION: ${err.stack || err.message}`);
  // In production, recommend restarting the container/process manager
});

process.on('uncaughtException', (err) => {
  logger.error(`UNCAUGHT EXCEPTION: ${err.stack || err.message}`);
  process.exit(1);
});

startServer();
