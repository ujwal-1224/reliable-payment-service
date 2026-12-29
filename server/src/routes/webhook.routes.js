/**
 * Webhook Routes
 *
 * Webhooks are authenticated via HMAC-SHA256 signature verification against
 * the raw request body (not JWT).
 */

const express = require('express');
const webhookController = require('../controllers/webhook.controller');
const { requireWebhookHeaders } = require('../middlewares/rawBody');

const router = express.Router();

router.post('/razorpay', requireWebhookHeaders, webhookController.handleRazorpayWebhook);

module.exports = router;
