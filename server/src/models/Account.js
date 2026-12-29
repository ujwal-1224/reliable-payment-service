/**
 * Account Model
 *
 * Represents a double-entry ledger account.
 * Types:
 *   - customer:          User's payer account (debited on capture, credited on refund)
 *   - merchant:          User's merchant payout account (credited amount - fee on capture)
 *   - platform_fee:      System account collecting the 2% platform fee (ownerId: null)
 *   - provider_clearing: System clearing account representing funds in transit via Razorpay (ownerId: null)
 *
 * IMPORTANT: No mutable `balance` field exists here.
 * Balances are always derived by aggregating LedgerEntry records.
 */

const mongoose = require('mongoose');
const { ACCOUNT_TYPES } = require('../utils/constants');

const accountSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      enum: Object.values(ACCOUNT_TYPES),
      required: [true, 'Account type is required'],
    },
    ownerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    currency: {
      type: String,
      enum: ['INR', 'USD'],
      default: 'INR',
      uppercase: true,
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (doc, ret) => {
        delete ret.__v;
        return ret;
      },
    },
  }
);

// One account per (type, ownerId, currency) combination
accountSchema.index({ type: 1, ownerId: 1, currency: 1 }, { unique: true });

const Account = mongoose.model('Account', accountSchema);

module.exports = Account;
