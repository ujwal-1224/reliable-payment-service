/**
 * Reconciliation Routes (Admin-Only)
 */

const express = require('express');
const Joi = require('joi');
const reconciliationController = require('../controllers/reconciliation.controller');
const { protect } = require('../middlewares/auth.middleware');
const { authorize } = require('../middlewares/authorize.middleware');
const validate = require('../middlewares/validate');
const { ROLES } = require('../utils/constants');

const router = express.Router();

const runReconciliationSchema = Joi.object({
  rangeStart: Joi.date().iso().optional(),
  rangeEnd: Joi.date().iso().optional(),
});

const listReportsSchema = {
  query: Joi.object({
    page: Joi.number().integer().min(1).default(1),
    limit: Joi.number().integer().min(1).max(100).default(20),
    status: Joi.string().valid('clean', 'discrepancies_found').optional(),
  }),
};

const reportIdSchema = {
  params: Joi.object({
    id: Joi.string().hex().length(24).required().messages({
      'string.hex': 'Invalid report ID format',
      'string.length': 'Invalid report ID format',
    }),
  }),
};

router.use(protect, authorize(ROLES.ADMIN));

router.post(
  '/run',
  validate(runReconciliationSchema),
  reconciliationController.triggerReconciliation
);
router.get('/', validate(listReportsSchema), reconciliationController.listReports);
router.get('/:id', validate(reportIdSchema), reconciliationController.getReportById);

module.exports = router;
