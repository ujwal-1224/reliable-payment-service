/**
 * Environment Configuration & Validation
 *
 * Validates all required environment variables at startup using Joi.
 * Fails fast with a clear error message if anything is missing or invalid.
 * This prevents the server from starting in a misconfigured state.
 */

const Joi = require('joi');
const dotenv = require('dotenv');
const path = require('path');

// Load .env file from server root
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

const envSchema = Joi.object({
  // Server
  NODE_ENV: Joi.string().valid('development', 'production', 'test').default('development'),
  PORT: Joi.number().default(5000),

  // MongoDB — must be a replica set URI for transactions
  MONGO_URI: Joi.string().uri().required().messages({
    'any.required': 'MONGO_URI is required (must be a replica set connection string)',
  }),

  // JWT
  JWT_SECRET: Joi.string().min(32).required().messages({
    'string.min': 'JWT_SECRET must be at least 32 characters for security',
    'any.required': 'JWT_SECRET is required',
  }),
  JWT_EXPIRES_IN: Joi.string().default('7d'),

  // Redis
  REDIS_URL: Joi.string().default('redis://localhost:6379'),

  // Razorpay
  RAZORPAY_KEY_ID: Joi.string().required().messages({
    'any.required': 'RAZORPAY_KEY_ID is required (use test mode key)',
  }),
  RAZORPAY_KEY_SECRET: Joi.string().required().messages({
    'any.required': 'RAZORPAY_KEY_SECRET is required (use test mode secret)',
  }),
  RAZORPAY_WEBHOOK_SECRET: Joi.string().required().messages({
    'any.required': 'RAZORPAY_WEBHOOK_SECRET is required for webhook signature verification',
  }),
}).unknown(); // Allow other env vars (PATH, HOME, etc.)

const { error, value: env } = envSchema.validate(process.env, {
  abortEarly: false, // Report ALL missing vars, not just the first
});

if (error) {
  const details = error.details.map((d) => `  ✗ ${d.message}`).join('\n');
  console.error(`\n❌ Environment validation failed:\n${details}\n`);
  process.exit(1);
}

module.exports = {
  nodeEnv: env.NODE_ENV,
  port: env.PORT,
  mongoUri: env.MONGO_URI,
  jwtSecret: env.JWT_SECRET,
  jwtExpiresIn: env.JWT_EXPIRES_IN,
  redisUrl: env.REDIS_URL,
  razorpay: {
    keyId: env.RAZORPAY_KEY_ID,
    keySecret: env.RAZORPAY_KEY_SECRET,
    webhookSecret: env.RAZORPAY_WEBHOOK_SECRET,
  },
};

