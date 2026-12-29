/**
 * Job Routes (Admin-Only)
 */

const express = require('express');
const Joi = require('joi');
const jobController = require('../controllers/job.controller');
const { protect } = require('../middlewares/auth.middleware');
const { authorize } = require('../middlewares/authorize.middleware');
const validate = require('../middlewares/validate');
const { ROLES } = require('../utils/constants');

const router = express.Router();

const replayParamsSchema = {
  params: Joi.object({
    jobId: Joi.string().trim().min(1).required(),
  }),
};

// All job management routes require admin role
router.use(protect, authorize(ROLES.ADMIN));

router.get('/dead-letter', jobController.getDeadLetterJobs);
router.post('/replay/:jobId', validate(replayParamsSchema), jobController.replayJob);

module.exports = router;
