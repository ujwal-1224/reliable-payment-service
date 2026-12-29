/**
 * Provider Service (Razorpay Test Mode)
 *
 * Wraps all Razorpay SDK interactions so business services and tests
 * have a single, mockable boundary for external provider calls.
 */

const env = require('../config/env');
const { getRazorpayInstance } = require('../config/provider');
const AppError = require('../utils/AppError');

const getClient = () => getRazorpayInstance(env.razorpay);

const wrapProviderError = (action, err) => {
  const description =
    err?.error?.description || err?.message || 'Unknown provider error';
  const statusCode =
    err?.statusCode && err.statusCode >= 400 && err.statusCode < 500 ? 502 : 502;
  return new AppError(
    `Payment provider error during ${action}: ${description}`,
    statusCode,
    'PROVIDER_ERROR'
  );
};

/**
 * Create a Razorpay Order (amount in smallest unit: paise/cents).
 */
const createOrder = async ({ amount, currency = 'INR', receipt, notes = {} }) => {
  try {
    const client = getClient();
    const order = await client.orders.create({
      amount,
      currency,
      receipt,
      notes,
    });
    return order;
  } catch (err) {
    throw wrapProviderError('createOrder', err);
  }
};

/**
 * Capture an authorized Razorpay payment.
 */
const capturePayment = async (providerPaymentId, amount, currency = 'INR') => {
  try {
    const client = getClient();
    return await client.payments.capture(providerPaymentId, amount, currency);
  } catch (err) {
    throw wrapProviderError('capturePayment', err);
  }
};

/**
 * Issue a refund through Razorpay.
 */
const refundPayment = async (providerPaymentId, amount, notes = {}) => {
  try {
    const client = getClient();
    return await client.payments.refund(providerPaymentId, {
      amount,
      notes,
    });
  } catch (err) {
    throw wrapProviderError('refundPayment', err);
  }
};

/**
 * Fetch a single payment from Razorpay.
 */
const fetchPayment = async (providerPaymentId) => {
  try {
    const client = getClient();
    return await client.payments.fetch(providerPaymentId);
  } catch (err) {
    throw wrapProviderError('fetchPayment', err);
  }
};

/**
 * Fetch a list of payments from Razorpay within a Unix-timestamp range (seconds).
 * Used by Stage 7 reconciliation.
 */
const fetchPayments = async ({ from, to, count = 100, skip = 0 } = {}) => {
  try {
    const client = getClient();
    const params = { count, skip };
    if (from !== undefined) params.from = from;
    if (to !== undefined) params.to = to;
    return await client.payments.all(params);
  } catch (err) {
    throw wrapProviderError('fetchPayments', err);
  }
};

exports.createOrder = createOrder;
exports.capturePayment = capturePayment;
exports.refundPayment = refundPayment;
exports.fetchPayment = fetchPayment;
exports.fetchPayments = fetchPayments;
