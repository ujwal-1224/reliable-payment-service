/**
 * ReconciliationReport Model
 *
 * Persists the result of comparing Razorpay provider records against local
 * Payment documents and double-entry LedgerEntry balances.
 */

const mongoose = require('mongoose');

const mismatchSchema = new mongoose.Schema(
  {
    paymentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Payment',
      default: null,
    },
    providerPaymentId: {
      type: String,
      default: null,
    },
    providerOrderId: {
      type: String,
      default: null,
    },
    type: {
      type: String,
      enum: [
        'missing_local',
        'missing_provider',
        'amount_mismatch',
        'status_mismatch',
        'ledger_imbalance',
        'missing_ledger',
      ],
      required: true,
    },
    field: {
      type: String,
      required: true,
    },
    ours: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    theirs: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
  },
  { _id: false }
);

const reconciliationReportSchema = new mongoose.Schema(
  {
    rangeStart: {
      type: Date,
      required: true,
    },
    rangeEnd: {
      type: Date,
      required: true,
    },
    totalChecked: {
      type: Number,
      required: true,
      default: 0,
    },
    mismatches: {
      type: [mismatchSchema],
      default: [],
    },
    status: {
      type: String,
      enum: ['clean', 'discrepancies_found'],
      required: true,
    },
    triggeredBy: {
      type: String,
      default: 'schedule',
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

reconciliationReportSchema.index({ createdAt: -1 });
reconciliationReportSchema.index({ status: 1, createdAt: -1 });

const ReconciliationReport = mongoose.model(
  'ReconciliationReport',
  reconciliationReportSchema
);

module.exports = ReconciliationReport;
