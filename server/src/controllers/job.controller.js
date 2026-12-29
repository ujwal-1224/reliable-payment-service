/**
 * Job Controller (Admin-Only)
 *
 * Exposes dead-letter queue inspection and replay endpoints.
 */

const {
  listDeadLetterJobs,
  replayDeadLetterJob,
} = require('../jobs/deadLetterQueue');

const getDeadLetterJobs = async (req, res, next) => {
  try {
    const jobs = await listDeadLetterJobs();

    res.status(200).json({
      status: 'success',
      data: {
        count: jobs.length,
        jobs,
      },
    });
  } catch (err) {
    next(err);
  }
};

const replayJob = async (req, res, next) => {
  try {
    const result = await replayDeadLetterJob(req.params.jobId);

    res.status(200).json({
      status: 'success',
      data: result,
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getDeadLetterJobs,
  replayJob,
};
