/**
 * Payment Service
 *
 * Implements insert-first idempotency for payment creation and user-scoped reads.
 *
 * WHY insert-first idempotency:
 * Checking before inserting leaves a race window where two concurrent requests
 * both pass the check and both call the payment provider. By inserting the Payment
 * row first under the compound unique index { userId, idempotencyKey }, MongoDB
 * acts as the lock. Any concurrent duplicate hits E11000 and receives either:
 *   - 409 Conflict ("request in progress") if savedResponse is still null
 *   - 200 OK with savedResponse if the original request already completed
 *   - 422 Unprocessable Entity if the same key was reused with a different body
 */

const Payment = require('../models/Payment');
const AppError = require('../utils/AppError');
const { hashRequestBody } = require('../utils/crypto');
const { PAYMENT_STATUS } = require('../utils/constants');

/**
 * Resolve provider order ID for a newly claimed payment.
 * Returns null in Stage 2; Stage 5 integrates Razorpay createOrder() here.
 * Exported on module.exports so tests can simulate slow/failing provider calls.
 */
const resolveProviderOrder = async () => null;

/**
 * Handle an E11000 duplicate-key collision on { userId, idempotencyKey }.
 */
const handleDuplicateIdempotencyKey = async (userId, idempotencyKey, requestHash) => {
  const existing = await Payment.findOne({ userId, idempotencyKey });

  if (!existing) {
    throw new AppError(
      'A request with this Idempotency-Key is currently in progress. Please retry.',
      409,
      'IDEMPOTENCY_IN_PROGRESS'
    );
  }

  if (existing.requestHash !== requestHash) {
    throw new AppError(
      'Idempotency-Key was already used with a different request payload.',
      422,
      'IDEMPOTENCY_KEY_MISMATCH'
    );
  }

  if (!existing.savedResponse) {
    throw new AppError(
      'A request with this Idempotency-Key is currently in progress.',
      409,
      'IDEMPOTENCY_IN_PROGRESS'
    );
  }

  return {
    statusCode: 200,
    payment: existing.savedResponse,
    isReplay: true,
  };
};

/**
 * Create a new payment with insert-first idempotency.
 */
const createPayment = async (userId, idempotencyKey, body) => {
  const { amount, currency = 'INR', metadata = {} } = body;
  const requestHash = hashRequestBody({ amount, currency, metadata });

  let claimedPayment;

  try {
    claimedPayment = await Payment.create({
      userId,
      idempotencyKey,
      requestHash,
      amount,
      currency,
      metadata,
      status: PAYMENT_STATUS.CREATED,
      statusHistory: [
        {
          from: null,
          to: PAYMENT_STATUS.CREATED,
          timestamp: new Date(),
          reason: 'Payment created',
        },
      ],
      providerOrderId: null,
      savedResponse: null,
    });
  } catch (err) {
    if (err.code === 11000) {
      return handleDuplicateIdempotencyKey(userId, idempotencyKey, requestHash);
    }
    throw err;
  }

  // Key is now claimed in MongoDB; resolve provider order (if any) and finalize savedResponse
  try {
    const providerOrderId = await exports.resolveProviderOrder({
      payment: claimedPayment,
      amount,
      currency,
    });

    claimedPayment.providerOrderId = providerOrderId;
    const responseSnapshot = claimedPayment.toJSON();

    await Payment.findByIdAndUpdate(claimedPayment._id, {
      $set: {
        providerOrderId,
        savedResponse: responseSnapshot,
      },
    });

    return {
      statusCode: 201,
      payment: responseSnapshot,
      isReplay: false,
    };
  } catch (err) {
    // Release the claimed key if finalizing fails before savedResponse is persisted
    await Payment.deleteOne({ _id: claimedPayment._id, savedResponse: null });
    throw err;
  }
};

/**
 * List paginated payments belonging to the authenticated user.
 */
const getPayments = async (userId, { page = 1, limit = 10, status } = {}) => {
  const filter = { userId };
  if (status) {
    filter.status = status;
  }

  const skip = (page - 1) * limit;

  const [payments, total] = await Promise.all([
    Payment.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit),
    Payment.countDocuments(filter),
  ]);

  return {
    payments,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
    },
  };
};

/**
 * Fetch a single payment owned by the authenticated user.
 */
const getPaymentById = async (userId, paymentId) => {
  const payment = await Payment.findOne({ _id: paymentId, userId });

  if (!payment) {
    throw new AppError('Payment not found', 404, 'PAYMENT_NOT_FOUND');
  }

  return payment;
};

exports.resolveProviderOrder = resolveProviderOrder;
exports.createPayment = createPayment;
exports.getPayments = getPayments;
exports.getPaymentById = getPaymentById;
