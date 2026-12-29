/**
 * LedgerEntry Model (Append-Only)
 *
 * Every money movement creates balanced debit and credit entries grouped by
 * `transactionGroupId`. Entries are immutable: updates and deletes are blocked
 * at the schema middleware level; corrections must be new reversing entries.
 */

const mongoose = require('mongoose');
const { LEDGER_DIRECTIONS } = require('../utils/constants');

const ledgerEntrySchema = new mongoose.Schema(
  {
    accountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Account',
      required: [true, 'accountId is required'],
      index: true,
    },
    direction: {
      type: String,
      enum: Object.values(LEDGER_DIRECTIONS),
      required: [true, 'direction is required'],
    },
    amount: {
      type: Number,
      required: [true, 'amount is required'],
      validate: {
        validator: (val) => Number.isInteger(val) && val > 0,
        message: 'Ledger amount must be a positive integer in smallest currency unit',
      },
    },
    paymentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Payment',
      required: [true, 'paymentId is required'],
      index: true,
    },
    transactionGroupId: {
      type: String,
      required: [true, 'transactionGroupId is required'],
      index: true,
    },
    entryType: {
      type: String,
      enum: ['capture', 'refund', 'adjustment'],
      default: 'capture',
    },
    description: {
      type: String,
      required: [true, 'description is required'],
      trim: true,
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    toJSON: {
      transform: (doc, ret) => {
        delete ret.__v;
        return ret;
      },
    },
  }
);

// Enforce append-only immutability on Mongoose mutation operations
const rejectMutation = function (next) {
  next(new Error('LedgerEntry is append-only and cannot be updated or deleted'));
};

const blockedHooks = [
  'updateOne',
  'updateMany',
  'findOneAndUpdate',
  'replaceOne',
  'deleteOne',
  'deleteMany',
  'findOneAndDelete',
  'findByIdAndUpdate',
  'findByIdAndDelete',
];

blockedHooks.forEach((hook) => {
  ledgerEntrySchema.pre(hook, rejectMutation);
});

ledgerEntrySchema.index({ accountId: 1, createdAt: -1 });
ledgerEntrySchema.index({ paymentId: 1, createdAt: 1 });

const LedgerEntry = mongoose.model('LedgerEntry', ledgerEntrySchema);

module.exports = LedgerEntry;
