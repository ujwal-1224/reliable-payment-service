/**
 * Payment Model
 *
 * Represents a payment lifecycle record.
 * - Amounts are strictly stored as positive integers in smallest units (paise/cents).
 * - Compound unique index { userId: 1, idempotencyKey: 1 } guarantees per-user
 *   idempotency at the database layer (even under concurrent identical requests).
 * - providerOrderId and savedResponse start as null when the key is first claimed,
 *   allowing concurrent duplicates to detect an in-flight request (409 Conflict).
 */

const mongoose = require('mongoose');
const { PAYMENT_STATUS } = require('../utils/constants');

const statusHistorySchema = new mongoose.Schema(
  {
    from: {
      type: String,
      enum: [...Object.values(PAYMENT_STATUS), null],
      default: null,
    },
    to: {
      type: String,
      enum: Object.values(PAYMENT_STATUS),
      required: true,
    },
    timestamp: {
      type: Date,
      default: Date.now,
    },
    reason: {
      type: String,
      default: '',
    },
  },
  { _id: false }
);

const paymentSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'userId is required'],
    },
    idempotencyKey: {
      type: String,
      required: [true, 'idempotencyKey is required'],
      trim: true,
    },
    requestHash: {
      type: String,
      required: [true, 'requestHash is required'],
    },
    amount: {
      type: Number,
      required: [true, 'amount is required'],
      validate: {
        validator: (val) => Number.isInteger(val) && val > 0,
        message: 'Amount must be a positive integer in smallest currency unit (paise/cents)',
      },
    },
    currency: {
      type: String,
      enum: ['INR', 'USD'],
      default: 'INR',
      uppercase: true,
    },
    status: {
      type: String,
      enum: Object.values(PAYMENT_STATUS),
      default: PAYMENT_STATUS.CREATED,
    },
    statusHistory: {
      type: [statusHistorySchema],
      default: [],
    },
    providerOrderId: {
      type: String,
      default: null,
    },
    providerPaymentId: {
      type: String,
      default: null,
    },
    savedResponse: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (doc, ret) => {
        delete ret.__v;
        delete ret.requestHash;
        delete ret.savedResponse;
        return ret;
      },
    },
  }
);

// Compound unique index: idempotency keys are scoped per user
paymentSchema.index({ userId: 1, idempotencyKey: 1 }, { unique: true });
paymentSchema.index({ status: 1 });
paymentSchema.index({ providerOrderId: 1 });

const Payment = mongoose.model('Payment', paymentSchema);

module.exports = Payment;
