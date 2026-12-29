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

const mongoose = require('mongoose');
const Payment = require('../models/Payment');
const AppError = require('../utils/AppError');
const { hashRequestBody } = require('../utils/crypto');
const { PAYMENT_STATUS } = require('../utils/constants');
const { canTransition, assertTransition } = require('./stateMachine');
const ledgerService = require('./ledger.service');
const providerService = require('./provider.service');

/**
 * Resolve provider order ID for a newly claimed payment via Razorpay.
 * Exported on module.exports so tests can simulate slow/failing provider calls.
 */
const resolveProviderOrder = async ({ payment, amount, currency }) => {
  const order = await providerService.createOrder({
    amount,
    currency,
    receipt: payment._id.toString(),
  });
  return order ? order.id : null;
};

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

  // Key is now claimed in MongoDB; ensure accounts exist, resolve provider order, and finalize savedResponse
  try {
    await Promise.all([
      ledgerService.ensureSystemAccounts([currency]),
      ledgerService.ensureUserAccounts(userId, [currency]),
    ]);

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

/**
 * Run a callback inside a MongoDB transaction.
 * Reuses an already-active external transaction if provided; otherwise starts
 * a new session and runs session.withTransaction().
 */
const runInTransaction = async (externalSession, fn) => {
  if (externalSession) {
    if (externalSession.inTransaction()) {
      return fn(externalSession);
    }
    let result;
    await externalSession.withTransaction(async () => {
      result = await fn(externalSession);
    });
    return result;
  }

  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await fn(session);
    });
    return result;
  } finally {
    await session.endSession();
  }
};

/**
 * Atomically transition a payment to `toStatus` inside a MongoDB transaction.
 * Used by both API endpoints (capture/refund) and webhook processors.
 *
 * @param {string|ObjectId} paymentId
 * @param {string} toStatus
 * @param {ClientSession|null} [session]
 * @param {object} [options]
 * @param {string} [options.reason]
 * @param {string} [options.providerPaymentId]
 * @param {string|ObjectId} [options.userId]
 * @param {boolean} [options.returnNullOnInvalid] - Return null instead of throwing on invalid transition
 * @returns {Promise<Document|null>} Updated Payment document, or null if not matched
 */
const executeTransition = async (paymentId, toStatus, session = null, options = {}) => {
  const {
    reason = '',
    providerPaymentId = null,
    userId = null,
    returnNullOnInvalid = false,
  } = options;

  return runInTransaction(session, async (txSession) => {
    const lookupQuery = userId ? { _id: paymentId, userId } : { _id: paymentId };
    const current = await Payment.findOne(lookupQuery).session(txSession);

    if (!current) {
      return null;
    }

    if (returnNullOnInvalid && !canTransition(current.status, toStatus)) {
      return null;
    }

    assertTransition(current.status, toStatus);

    const setFields = { status: toStatus };
    if (providerPaymentId) {
      setFields.providerPaymentId = providerPaymentId;
    }

    const historyEntry = {
      from: current.status,
      to: toStatus,
      timestamp: new Date(),
      reason: reason || `Transitioned from ${current.status} to ${toStatus}`,
    };

    // Atomic conditional update: succeeds only if status still equals what we validated
    const updated = await Payment.findOneAndUpdate(
      { _id: paymentId, status: current.status },
      {
        $set: setFields,
        $push: { statusHistory: historyEntry },
      },
      { new: true, session: txSession }
    );

    if (!updated) {
      return null;
    }

    // Write balanced double-entry ledger entries inside the SAME transaction
    if (toStatus === PAYMENT_STATUS.CAPTURED) {
      await ledgerService.recordCaptureEntries(updated, txSession);
    } else if (toStatus === PAYMENT_STATUS.REFUNDED) {
      await ledgerService.recordRefundReversalEntries(updated, txSession);
    }

    return updated;
  });
};

/**
 * Shared helper for user-initiated state transitions (capture / refund).
 */
const transitionOwnedPayment = async (
  userId,
  paymentId,
  toStatus,
  reason,
  providerCall = null
) => {
  const payment = await getPaymentById(userId, paymentId);

  // Pre-validate transition before calling external provider so invalid states
  // (e.g. created -> captured, double refund) never hit Razorpay.
  assertTransition(payment.status, toStatus);

  if (providerCall) {
    await providerCall(payment);
  }

  const updated = await exports.executeTransition(paymentId, toStatus, null, {
    userId,
    reason,
  });

  if (!updated) {
    throw new AppError(
      `Payment state changed concurrently; transition to '${toStatus}' could not be completed.`,
      409,
      'CONCURRENT_STATE_CONFLICT'
    );
  }

  return updated;
};

const callProviderIfLinked = async (action, payment) => {
  if (!payment.providerPaymentId) {
    if (process.env.NODE_ENV !== 'test') {
      throw new AppError(
        `Cannot ${action} payment without a providerPaymentId`,
        400,
        'MISSING_PROVIDER_PAYMENT_ID'
      );
    }
    return;
  }

  if (action === 'capture') {
    await providerService.capturePayment(
      payment.providerPaymentId,
      payment.amount,
      payment.currency
    );
  } else if (action === 'refund') {
    await providerService.refundPayment(payment.providerPaymentId, payment.amount);
  }
};

const capturePayment = (userId, paymentId, { reason } = {}) =>
  transitionOwnedPayment(
    userId,
    paymentId,
    PAYMENT_STATUS.CAPTURED,
    reason || 'Payment captured via API',
    (payment) => callProviderIfLinked('capture', payment)
  );

const refundPayment = (userId, paymentId, { reason } = {}) =>
  transitionOwnedPayment(
    userId,
    paymentId,
    PAYMENT_STATUS.REFUNDED,
    reason || 'Customer requested refund',
    (payment) => callProviderIfLinked('refund', payment)
  );

exports.resolveProviderOrder = resolveProviderOrder;
exports.createPayment = createPayment;
exports.getPayments = getPayments;
exports.getPaymentById = getPaymentById;
exports.executeTransition = executeTransition;
exports.capturePayment = capturePayment;
exports.refundPayment = refundPayment;
