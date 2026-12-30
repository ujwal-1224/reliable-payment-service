/**
 * Ledger Routes
 */

const express = require('express');
const Joi = require('joi');
const ledgerController = require('../controllers/ledger.controller');
const { protect } = require('../middlewares/auth.middleware');
const validate = require('../middlewares/validate');

const router = express.Router();

const objectIdValidator = Joi.string().hex().length(24).messages({
  'string.hex': 'Invalid ID format',
  'string.length': 'Invalid ID format',
});

const getEntriesSchema = {
  query: Joi.object({
    accountId: objectIdValidator.optional(),
    paymentId: objectIdValidator.optional(),
    entryType: Joi.string().valid('capture', 'refund', 'adjustment').optional(),
    page: Joi.number().integer().min(1).default(1),
    limit: Joi.number().integer().min(1).max(100).default(20),
  }),
};

const getBalanceSchema = {
  params: Joi.object({
    accountId: objectIdValidator.required(),
  }),
};

router.use(protect);

router.get('/accounts', ledgerController.getAccounts);
router.get('/entries', validate(getEntriesSchema), ledgerController.getEntries);
router.get('/balance/:accountId', validate(getBalanceSchema), ledgerController.getAccountBalance);

module.exports = router;
