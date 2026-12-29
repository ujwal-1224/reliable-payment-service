/**
 * Reconciliation Service
 *
 * Compares Razorpay provider payment records against our local Payment documents
 * and double-entry LedgerEntry totals for a time range.
 *
 * Detects:
 *   - missing_local     : Provider has a payment that does not exist in our DB
 *   - missing_provider  : Local payment with providerPaymentId missing from provider fetch
 *   - amount_mismatch   : Local Payment.amount !== provider payment.amount
 *   - status_mismatch   : Local Payment.status !== normalized provider status
 *   - ledger_imbalance  : Local LedgerEntry debits !== credits for a payment
 *   - missing_ledger    : Captured/refunded local payment is missing expected ledger entries
 */

const Payment = require('../models/Payment');
const LedgerEntry = require('../models/LedgerEntry');
const ReconciliationReport = require('../models/ReconciliationReport');
const providerService = require('./provider.service');
const AppError = require('../utils/AppError');
const { LEDGER_DIRECTIONS, PAYMENT_STATUS } = require('../utils/constants');

const DEFAULT_LOOKBACK_MS = 24 * 60 * 60 * 1000; // 24 hours

/**
 * Map a Razorpay payment object to our internal state machine status.
 */
const normalizeProviderStatus = (providerPayment) => {
  if (!providerPayment) return null;
  if (
    providerPayment.status === 'refunded' ||
    (providerPayment.amount_refunded &&
      providerPayment.amount_refunded >= providerPayment.amount)
  ) {
    return PAYMENT_STATUS.REFUNDED;
  }
  return providerPayment.status || null;
};

/**
 * Fetch all provider payments across pagination pages for [rangeStart, rangeEnd].
 */
const fetchAllProviderPayments = async (rangeStart, rangeEnd) => {
  const from = Math.floor(rangeStart.getTime() / 1000);
  const to = Math.floor(rangeEnd.getTime() / 1000);
  const count = 100;
  const maxPages = 50;
  const items = [];

  for (let page = 0; page < maxPages; page += 1) {
    const res = await providerService.fetchPayments({
      from,
      to,
      count,
      skip: page * count,
    });
    const batch = res?.items || [];
    items.push(...batch);
    if (batch.length < count) break;
  }

  return items;
};

/**
 * Aggregate LedgerEntry sums per paymentId for the given list of payment ObjectIds.
 */
const getLedgerSummaryByPaymentIds = async (paymentIds) => {
  if (!paymentIds.length) return new Map();

  const rows = await LedgerEntry.aggregate([
    { $match: { paymentId: { $in: paymentIds } } },
    {
      $group: {
        _id: '$paymentId',
        totalDebits: {
          $sum: {
            $cond: [{ $eq: ['$direction', LEDGER_DIRECTIONS.DEBIT] }, '$amount', 0],
          },
        },
        totalCredits: {
          $sum: {
            $cond: [{ $eq: ['$direction', LEDGER_DIRECTIONS.CREDIT] }, '$amount', 0],
          },
        },
        captureCount: {
          $sum: { $cond: [{ $eq: ['$entryType', 'capture'] }, 1, 0] },
        },
        refundCount: {
          $sum: { $cond: [{ $eq: ['$entryType', 'refund'] }, 1, 0] },
        },
      },
    },
  ]);

  const map = new Map();
  for (const row of rows) {
    map.set(row._id.toString(), row);
  }
  return map;
};

/**
 * Execute reconciliation for [rangeStart, rangeEnd] and persist a ReconciliationReport.
 */
const runReconciliation = async ({
  rangeStart = new Date(Date.now() - DEFAULT_LOOKBACK_MS),
  rangeEnd = new Date(),
  triggeredBy = 'manual',
} = {}) => {
  const start = new Date(rangeStart);
  const end = new Date(rangeEnd);

  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) {
    throw new AppError('Invalid reconciliation time range', 400, 'INVALID_RECONCILIATION_RANGE');
  }

  const providerPayments = await fetchAllProviderPayments(start, end);

  const providerOrderIds = providerPayments.map((p) => p.order_id).filter(Boolean);
  const providerPaymentIds = providerPayments.map((p) => p.id).filter(Boolean);

  const localQuery = {
    $or: [{ createdAt: { $gte: start, $lte: end } }],
  };
  if (providerOrderIds.length) {
    localQuery.$or.push({ providerOrderId: { $in: providerOrderIds } });
  }
  if (providerPaymentIds.length) {
    localQuery.$or.push({ providerPaymentId: { $in: providerPaymentIds } });
  }

  const localPayments = await Payment.find(localQuery);
  const ledgerMap = await getLedgerSummaryByPaymentIds(localPayments.map((p) => p._id));

  const byProviderPaymentId = new Map();
  const byProviderOrderId = new Map();
  for (const lp of localPayments) {
    if (lp.providerPaymentId) byProviderPaymentId.set(lp.providerPaymentId, lp);
    if (lp.providerOrderId) byProviderOrderId.set(lp.providerOrderId, lp);
  }

  const seenLocalIds = new Set();
  const mismatches = [];

  // 1. Compare provider payments against local Payment records
  for (const pp of providerPayments) {
    const local =
      (pp.id && byProviderPaymentId.get(pp.id)) ||
      (pp.order_id && byProviderOrderId.get(pp.order_id)) ||
      null;

    if (!local) {
      mismatches.push({
        paymentId: null,
        providerPaymentId: pp.id || null,
        providerOrderId: pp.order_id || null,
        type: 'missing_local',
        field: 'payment',
        ours: null,
        theirs: { id: pp.id, order_id: pp.order_id, amount: pp.amount, status: pp.status },
      });
      continue;
    }

    seenLocalIds.add(local._id.toString());

    if (local.amount !== pp.amount) {
      mismatches.push({
        paymentId: local._id,
        providerPaymentId: pp.id || local.providerPaymentId,
        providerOrderId: pp.order_id || local.providerOrderId,
        type: 'amount_mismatch',
        field: 'amount',
        ours: local.amount,
        theirs: pp.amount,
      });
    }

    const providerStatus = normalizeProviderStatus(pp);
    if (providerStatus && local.status !== providerStatus) {
      mismatches.push({
        paymentId: local._id,
        providerPaymentId: pp.id || local.providerPaymentId,
        providerOrderId: pp.order_id || local.providerOrderId,
        type: 'status_mismatch',
        field: 'status',
        ours: local.status,
        theirs: providerStatus,
      });
    }
  }

  // 2. Check local payments missing from provider + verify ledger integrity for all local payments
  const providerPaymentIdSet = new Set(providerPaymentIds);

  for (const lp of localPayments) {
    if (
      lp.providerPaymentId &&
      !seenLocalIds.has(lp._id.toString()) &&
      !providerPaymentIdSet.has(lp.providerPaymentId)
    ) {
      mismatches.push({
        paymentId: lp._id,
        providerPaymentId: lp.providerPaymentId,
        providerOrderId: lp.providerOrderId,
        type: 'missing_provider',
        field: 'providerPaymentId',
        ours: lp.providerPaymentId,
        theirs: null,
      });
    }

    const ledger = ledgerMap.get(lp._id.toString());

    if (ledger && ledger.totalDebits !== ledger.totalCredits) {
      mismatches.push({
        paymentId: lp._id,
        providerPaymentId: lp.providerPaymentId,
        providerOrderId: lp.providerOrderId,
        type: 'ledger_imbalance',
        field: 'ledger',
        ours: { debits: ledger.totalDebits, credits: ledger.totalCredits },
        theirs: 'debits === credits',
      });
    }

    if (lp.status === PAYMENT_STATUS.CAPTURED && (!ledger || ledger.captureCount === 0)) {
      mismatches.push({
        paymentId: lp._id,
        providerPaymentId: lp.providerPaymentId,
        providerOrderId: lp.providerOrderId,
        type: 'missing_ledger',
        field: 'ledgerEntries',
        ours: ledger ? ledger.captureCount : 0,
        theirs: 'capture entries expected',
      });
    }

    if (
      lp.status === PAYMENT_STATUS.REFUNDED &&
      (!ledger || ledger.captureCount === 0 || ledger.refundCount === 0)
    ) {
      mismatches.push({
        paymentId: lp._id,
        providerPaymentId: lp.providerPaymentId,
        providerOrderId: lp.providerOrderId,
        type: 'missing_ledger',
        field: 'ledgerEntries',
        ours: ledger
          ? { captureCount: ledger.captureCount, refundCount: ledger.refundCount }
          : null,
        theirs: 'capture and refund entries expected',
      });
    }
  }

  const uniqueCheckedIds = new Set(localPayments.map((p) => p._id.toString()));
  const missingLocalCount = mismatches.filter((m) => m.type === 'missing_local').length;
  const totalChecked = uniqueCheckedIds.size + missingLocalCount;

  const report = await ReconciliationReport.create({
    rangeStart: start,
    rangeEnd: end,
    totalChecked,
    mismatches,
    status: mismatches.length === 0 ? 'clean' : 'discrepancies_found',
    triggeredBy,
  });

  return report;
};

/**
 * List paginated reconciliation reports (newest first).
 */
const listReports = async ({ page = 1, limit = 20, status } = {}) => {
  const filter = {};
  if (status) filter.status = status;

  const skip = (page - 1) * limit;

  const [reports, total] = await Promise.all([
    ReconciliationReport.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit),
    ReconciliationReport.countDocuments(filter),
  ]);

  return {
    reports,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
    },
  };
};

/**
 * Fetch a single reconciliation report by ID.
 */
const getReportById = async (reportId) => {
  const report = await ReconciliationReport.findById(reportId);
  if (!report) {
    throw new AppError('Reconciliation report not found', 404, 'REPORT_NOT_FOUND');
  }
  return report;
};

module.exports = {
  normalizeProviderStatus,
  runReconciliation,
  listReports,
  getReportById,
};
