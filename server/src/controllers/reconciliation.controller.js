/**
 * Reconciliation Controller (Admin-Only)
 */

const reconciliationService = require('../services/reconciliation.service');
const { enqueueReconciliationJob } = require('../jobs/queues');

const triggerReconciliation = async (req, res, next) => {
  try {
    const { rangeStart, rangeEnd } = req.body || {};

    const job = await enqueueReconciliationJob({
      rangeStart,
      rangeEnd,
      triggeredBy: `admin:${req.user.id}`,
    });

    res.status(202).json({
      status: 'success',
      data: {
        queued: true,
        jobId: job.id,
      },
    });
  } catch (err) {
    next(err);
  }
};

const listReports = async (req, res, next) => {
  try {
    const result = await reconciliationService.listReports(req.query);

    res.status(200).json({
      status: 'success',
      data: result,
    });
  } catch (err) {
    next(err);
  }
};

const getReportById = async (req, res, next) => {
  try {
    const report = await reconciliationService.getReportById(req.params.id);

    res.status(200).json({
      status: 'success',
      data: {
        report,
      },
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  triggerReconciliation,
  listReports,
  getReportById,
};
