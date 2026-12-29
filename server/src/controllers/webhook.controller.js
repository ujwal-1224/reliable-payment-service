/**
 * Webhook Controller
 *
 * Thin HTTP layer forwarding verified rawBody, signature, and eventId to webhook.service.js.
 */

const webhookService = require('../services/webhook.service');

const handleRazorpayWebhook = async (req, res, next) => {
  try {
    const result = await webhookService.handleRazorpayWebhook({
      rawBody: req.rawBody,
      signature: req.webhookSignature,
      eventId: req.webhookEventId,
      body: req.body,
    });

    res.status(200).json({
      status: 'success',
      data: result,
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  handleRazorpayWebhook,
};
