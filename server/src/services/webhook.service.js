/**
 * Webhook Service
 *
 * Responsibilities:
 *   1. Verify Razorpay HMAC-SHA256 signature against untouched raw body bytes.
 *   2. Persist WebhookEvent with unique `eventId` to deduplicate replays.
 *   3. Process events via shared paymentService.executeTransition() inside
 *      session.withTransaction(), updating WebhookEvent.processedAt atomically.
 *   4. Throw retriable errors on out-of-order events (500 in Stage 5; BullMQ
 *      retries with exponential backoff in Stage 6).
 */

const crypto = require('crypto');
const mongoose = require('mongoose');
const env = require('../config/env');
const WebhookEvent = require('../models/WebhookEvent');
const Payment = require('../models/Payment');
const paymentService = require('./payment.service');
const AppError = require('../utils/AppError');
const { PAYMENT_STATUS } = require('../utils/constants');
const { enqueueWebhookEvent } = require('../jobs/queues');

const EVENT_STATUS_MAP = {
  'payment.authorized': PAYMENT_STATUS.AUTHORIZED,
  'payment.captured': PAYMENT_STATUS.CAPTURED,
  'payment.failed': PAYMENT_STATUS.FAILED,
  'payment.refunded': PAYMENT_STATUS.REFUNDED,
  'refund.processed': PAYMENT_STATUS.REFUNDED,
};

/**
 * Verify Razorpay webhook HMAC-SHA256 signature using constant-time comparison.
 */
const verifySignature = (rawBody, signature, secret = env.razorpay.webhookSecret) => {
  const expected = crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex');

  const expectedBuf = Buffer.from(expected, 'utf8');
  const actualBuf = Buffer.from(signature, 'utf8');

  if (
    expectedBuf.length !== actualBuf.length ||
    !crypto.timingSafeEqual(expectedBuf, actualBuf)
  ) {
    throw new AppError('Invalid webhook signature', 401, 'INVALID_WEBHOOK_SIGNATURE');
  }
};

/**
 * Extract providerOrderId and providerPaymentId from a Razorpay webhook payload.
 */
const extractProviderRefs = (payload) => {
  const paymentEntity = payload?.payload?.payment?.entity || null;
  const refundEntity = payload?.payload?.refund?.entity || null;

  return {
    providerOrderId: paymentEntity?.order_id || null,
    providerPaymentId: paymentEntity?.id || refundEntity?.payment_id || null,
  };
};

/**
 * Process a stored WebhookEvent atomically with payment status + ledger updates.
 * Designed so Stage 6's BullMQ worker can invoke this exact function.
 */
const processEvent = async (eventId) => {
  const eventDoc = await WebhookEvent.findOne({ eventId });
  if (!eventDoc) {
    throw new AppError(`WebhookEvent '${eventId}' not found`, 404, 'WEBHOOK_EVENT_NOT_FOUND');
  }

  // Idempotency guard: skip if already processed
  if (eventDoc.processedAt || eventDoc.status === 'processed') {
    return { skipped: true, eventId, status: 'already_processed' };
  }

  const targetStatus = EVENT_STATUS_MAP[eventDoc.eventType];

  // Unhandled event types are acknowledged and marked processed so they don't retry forever
  if (!targetStatus) {
    await WebhookEvent.updateOne(
      { _id: eventDoc._id, processedAt: null },
      { $set: { status: 'processed', processedAt: new Date(), errorMessage: null } }
    );
    return { ignored: true, eventId, eventType: eventDoc.eventType };
  }

  const { providerOrderId, providerPaymentId } = extractProviderRefs(eventDoc.payload);
  const orConditions = [];
  if (providerOrderId) orConditions.push({ providerOrderId });
  if (providerPaymentId) orConditions.push({ providerPaymentId });

  if (orConditions.length === 0) {
    throw new AppError(
      `Webhook '${eventDoc.eventType}' missing order_id and payment_id`,
      400,
      'INVALID_WEBHOOK_PAYLOAD'
    );
  }

  const session = await mongoose.startSession();
  try {
    let outcome = null;

    await session.withTransaction(async () => {
      // Re-check inside transaction in case two workers raced
      const freshEvent = await WebhookEvent.findOne({ eventId }).session(session);
      if (freshEvent.processedAt || freshEvent.status === 'processed') {
        outcome = { skipped: true, eventId, status: 'already_processed' };
        return;
      }

      const payment = await Payment.findOne({ $or: orConditions }).session(session);
      if (!payment) {
        throw new AppError(
          `Payment not found for webhook event '${eventId}'`,
          500,
          'WEBHOOK_PAYMENT_NOT_FOUND'
        );
      }

      // If payment is already in the target state (e.g. synced via API first),
      // mark webhook processed atomically without failing.
      if (payment.status === targetStatus) {
        await WebhookEvent.updateOne(
          { _id: freshEvent._id },
          { $set: { status: 'processed', processedAt: new Date(), errorMessage: null } },
          { session }
        );
        outcome = {
          processed: true,
          alreadyInTargetState: true,
          eventId,
          paymentId: payment._id.toString(),
          status: payment.status,
        };
        return;
      }

      const updatedPayment = await paymentService.executeTransition(
        payment._id,
        targetStatus,
        session,
        {
          providerPaymentId,
          reason: `Webhook: ${eventDoc.eventType}`,
          returnNullOnInvalid: true,
        }
      );

      if (!updatedPayment) {
        // Out-of-order or conflicting state: abort transaction so processedAt stays null
        // and the caller/queue retries later.
        throw new AppError(
          `Out-of-order webhook '${eventDoc.eventType}' for payment in status '${payment.status}'`,
          500,
          'OUT_OF_ORDER_WEBHOOK'
        );
      }

      // Atomically mark WebhookEvent processed in the SAME transaction as the status change
      await WebhookEvent.updateOne(
        { _id: freshEvent._id },
        { $set: { status: 'processed', processedAt: new Date(), errorMessage: null } },
        { session }
      );

      outcome = {
        processed: true,
        eventId,
        paymentId: updatedPayment._id.toString(),
        status: updatedPayment.status,
      };
    });

    return outcome;
  } finally {
    await session.endSession();
  }
};

/**
 * Record an incoming Razorpay webhook (with signature check + dedup) and enqueue
 * it asynchronously into BullMQ with jobId = eventId so the HTTP endpoint
 * acknowledges with 200 immediately.
 */
const handleRazorpayWebhook = async ({ rawBody, signature, eventId, body }) => {
  verifySignature(rawBody, signature);

  if (!body || !body.event) {
    throw new AppError('Webhook payload must include an event type', 400, 'INVALID_WEBHOOK_PAYLOAD');
  }

  let isDuplicate = false;

  try {
    await WebhookEvent.create({
      eventId,
      eventType: body.event,
      payload: body,
      status: 'pending',
      processedAt: null,
    });
  } catch (err) {
    if (err.code === 11000) {
      isDuplicate = true;
      const existing = await WebhookEvent.findOne({ eventId });
      if (existing && (existing.processedAt || existing.status === 'processed')) {
        return {
          duplicate: true,
          queued: false,
          eventId,
          status: 'already_processed',
        };
      }
      // If still pending/failed, ensure a BullMQ job is queued (jobId=eventId deduplicates)
    } else {
      throw err;
    }
  }

  await enqueueWebhookEvent(eventId, body.event);

  return {
    duplicate: isDuplicate,
    queued: true,
    eventId,
    status: 'pending',
  };
};

exports.EVENT_STATUS_MAP = EVENT_STATUS_MAP;
exports.verifySignature = verifySignature;
exports.processEvent = processEvent;
exports.handleRazorpayWebhook = handleRazorpayWebhook;
