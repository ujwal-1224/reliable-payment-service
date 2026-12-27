/**
 * Razorpay Provider Configuration
 *
 * Initializes the Razorpay SDK with test-mode credentials.
 * All provider API calls go through services/provider.service.js (Stage 5),
 * but the SDK instance is created here so it's available globally.
 *
 * NEVER hardcode keys here — they come from validated env vars.
 */

const Razorpay = require('razorpay');

let instance = null;

/**
 * Get or create the Razorpay SDK singleton.
 * @param {{ keyId: string, keySecret: string }} config
 * @returns {Razorpay}
 */
const getRazorpayInstance = (config) => {
  if (instance) return instance;

  instance = new Razorpay({
    key_id: config.keyId,
    key_secret: config.keySecret,
  });

  return instance;
};

module.exports = { getRazorpayInstance };

