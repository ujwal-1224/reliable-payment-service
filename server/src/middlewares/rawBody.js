/**
 * Raw Body Verification Middleware for Webhooks
 *
 * Razorpay computes the webhook HMAC-SHA256 signature over the exact raw request
 * bytes. Parsing JSON first can alter whitespace or key ordering.
 * app.js captures `req.rawBody` during express.json({ verify }), and this
 * middleware enforces its presence along with required Razorpay webhook headers.
 */

const AppError = require('../utils/AppError');

const requireWebhookHeaders = (req, res, next) => {
  if (!req.rawBody || !Buffer.isBuffer(req.rawBody)) {
    return next(
      new AppError('Raw request body is required for webhook signature verification', 400, 'MISSING_RAW_BODY')
    );
  }

  const signature = req.get('x-razorpay-signature');
  if (!signature || !signature.trim()) {
    return next(
      new AppError('Missing x-razorpay-signature header', 400, 'MISSING_WEBHOOK_SIGNATURE')
    );
  }

  const eventId = req.get('x-razorpay-event-id') || req.body?.event_id || req.body?.id;
  if (!eventId || typeof eventId !== 'string' || !eventId.trim()) {
    return next(
      new AppError('Missing webhook event ID (x-razorpay-event-id)', 400, 'MISSING_WEBHOOK_EVENT_ID')
    );
  }

  req.webhookSignature = signature.trim();
  req.webhookEventId = eventId.trim();
  next();
};

module.exports = { requireWebhookHeaders };
