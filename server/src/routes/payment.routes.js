/**
 * Payment Routes
 */

const express = require('express');
const Joi = require('joi');
const paymentController = require('../controllers/payment.controller');
const { protect } = require('../middlewares/auth.middleware');
const { requireIdempotencyKey } = require('../middlewares/idempotency.middleware');
const validate = require('../middlewares/validate');
const { PAYMENT_STATUS } = require('../utils/constants');

const router = express.Router();

const createPaymentSchema = Joi.object({
  amount: Joi.number().integer().positive().strict().required().messages({
    'number.base': 'Amount must be a number',
    'number.integer': 'Amount must be an integer in smallest currency unit (paise/cents)',
    'number.positive': 'Amount must be greater than 0',
    'any.required': 'Amount is required',
  }),
  currency: Joi.string().valid('INR', 'USD').uppercase().default('INR'),
  metadata: Joi.object().default({}),
});

const listPaymentsSchema = {
  query: Joi.object({
    page: Joi.number().integer().min(1).default(1),
    limit: Joi.number().integer().min(1).max(100).default(10),
    status: Joi.string().valid(...Object.values(PAYMENT_STATUS)).optional(),
  }),
};

const paymentIdParamSchema = {
  params: Joi.object({
    id: Joi.string().hex().length(24).required().messages({
      'string.hex': 'Invalid payment ID format',
      'string.length': 'Invalid payment ID format',
    }),
  }),
};

const transitionBodySchema = {
  params: paymentIdParamSchema.params,
  body: Joi.object({
    reason: Joi.string().trim().min(1).max(255).optional(),
  }),
};

// All payment routes require JWT authentication
router.use(protect);

router.post(
  '/',
  requireIdempotencyKey,
  validate(createPaymentSchema),
  paymentController.createPayment
);

router.get('/', validate(listPaymentsSchema), paymentController.getPayments);
router.get('/:id', validate(paymentIdParamSchema), paymentController.getPaymentById);
router.post('/:id/capture', validate(transitionBodySchema), paymentController.capturePayment);
router.post('/:id/refund', validate(transitionBodySchema), paymentController.refundPayment);

module.exports = router;
