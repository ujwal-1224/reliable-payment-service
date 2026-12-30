/**
 * Double-Entry Ledger Service
 *
 * Manages immutable double-entry accounting across 4 account types:
 *   - customer
 *   - provider_clearing
 *   - merchant
 *   - platform_fee
 *
 * Correctness guarantees:
 *   - Total debits MUST equal total credits before any insert.
 *   - Entries are written inside the same MongoDB transaction as payment status transitions.
 *   - Refunds reverse the original capture's exact ledger amounts (never recomputing fees).
 *   - Account balances are always derived via aggregation over LedgerEntry rows.
 */

const mongoose = require('mongoose');
const { v4: uuidv4 } = require('uuid');
const Account = require('../models/Account');
const LedgerEntry = require('../models/LedgerEntry');
const Payment = require('../models/Payment');
const AppError = require('../utils/AppError');
const {
  ACCOUNT_TYPES,
  LEDGER_DIRECTIONS,
  PLATFORM_FEE_RATE,
  ROLES,
} = require('../utils/constants');

const SUPPORTED_CURRENCIES = ['INR', 'USD'];

/**
 * Compute integer platform fee using Math.round (rounds half up to nearest
 * smallest unit so no fractional paise/cents enter the ledger).
 * @param {number} amount
 * @returns {number}
 */
const calculatePlatformFee = (amount) => Math.round(amount * PLATFORM_FEE_RATE);

/**
 * Idempotently ensure a single account exists.
 */
const ensureAccount = async (type, ownerId, currency, session = null) => {
  const existing = await Account.findOne({ type, ownerId, currency }).session(session);
  if (existing) return existing;

  if (session) {
    const [created] = await Account.create([{ type, ownerId, currency }], {
      session,
      ordered: true,
    });
    return created;
  }

  return Account.findOneAndUpdate(
    { type, ownerId, currency },
    { $setOnInsert: { type, ownerId, currency } },
    { upsert: true, new: true }
  );
};

/**
 * Seed system-wide accounts (platform_fee, provider_clearing) for all supported currencies.
 */
const ensureSystemAccounts = async (currencies = SUPPORTED_CURRENCIES) => {
  const systemTypes = [ACCOUNT_TYPES.PLATFORM_FEE, ACCOUNT_TYPES.PROVIDER_CLEARING];
  const tasks = [];

  for (const currency of currencies) {
    for (const type of systemTypes) {
      tasks.push(ensureAccount(type, null, currency));
    }
  }

  return Promise.all(tasks);
};

/**
 * Create customer and merchant accounts for a user.
 */
const ensureUserAccounts = async (userId, currencies = SUPPORTED_CURRENCIES) => {
  const userTypes = [ACCOUNT_TYPES.CUSTOMER, ACCOUNT_TYPES.MERCHANT];
  const tasks = [];

  for (const currency of currencies) {
    for (const type of userTypes) {
      tasks.push(ensureAccount(type, userId, currency));
    }
  }

  return Promise.all(tasks);
};

/**
 * Validate and atomically insert balanced ledger entries inside a DB session.
 * @param {Array<object>} entries
 * @param {ClientSession} session
 */
const recordEntries = async (entries, session) => {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new AppError('Ledger entries array cannot be empty', 400, 'EMPTY_LEDGER_ENTRIES');
  }

  let totalDebits = 0;
  let totalCredits = 0;

  for (const entry of entries) {
    if (!Number.isInteger(entry.amount) || entry.amount <= 0) {
      throw new AppError(
        'Every ledger entry amount must be a positive integer',
        400,
        'INVALID_LEDGER_AMOUNT'
      );
    }

    if (entry.direction === LEDGER_DIRECTIONS.DEBIT) {
      totalDebits += entry.amount;
    } else if (entry.direction === LEDGER_DIRECTIONS.CREDIT) {
      totalCredits += entry.amount;
    } else {
      throw new AppError(
        `Invalid ledger direction: ${entry.direction}`,
        400,
        'INVALID_LEDGER_DIRECTION'
      );
    }
  }

  if (totalDebits !== totalCredits) {
    throw new AppError(
      `Ledger imbalance detected: debits (${totalDebits}) !== credits (${totalCredits})`,
      500,
      'LEDGER_IMBALANCE'
    );
  }

  return LedgerEntry.create(entries, { session, ordered: true });
};

/**
 * Record the 5 double-entry rows for a captured payment inside `session`.
 */
const recordCaptureEntries = async (payment, session) => {
  const currency = payment.currency || 'INR';

  const [customerAcc, clearingAcc, merchantAcc, feeAcc] = await Promise.all([
    ensureAccount(ACCOUNT_TYPES.CUSTOMER, payment.userId, currency, session),
    ensureAccount(ACCOUNT_TYPES.PROVIDER_CLEARING, null, currency, session),
    ensureAccount(ACCOUNT_TYPES.MERCHANT, payment.userId, currency, session),
    ensureAccount(ACCOUNT_TYPES.PLATFORM_FEE, null, currency, session),
  ]);

  const fee = calculatePlatformFee(payment.amount);
  const merchantAmount = payment.amount - fee;
  const transactionGroupId = uuidv4();

  const entries = [
    {
      accountId: customerAcc._id,
      direction: LEDGER_DIRECTIONS.DEBIT,
      amount: payment.amount,
      paymentId: payment._id,
      transactionGroupId,
      entryType: 'capture',
      description: 'Payment captured — customer debit',
    },
    {
      accountId: clearingAcc._id,
      direction: LEDGER_DIRECTIONS.CREDIT,
      amount: payment.amount,
      paymentId: payment._id,
      transactionGroupId,
      entryType: 'capture',
      description: 'Payment captured — funds from provider',
    },
    {
      accountId: clearingAcc._id,
      direction: LEDGER_DIRECTIONS.DEBIT,
      amount: payment.amount,
      paymentId: payment._id,
      transactionGroupId,
      entryType: 'capture',
      description: 'Payment captured — settlement split',
    },
    {
      accountId: merchantAcc._id,
      direction: LEDGER_DIRECTIONS.CREDIT,
      amount: merchantAmount,
      paymentId: payment._id,
      transactionGroupId,
      entryType: 'capture',
      description: 'Payment captured — merchant payout',
    },
  ];

  if (fee > 0) {
    entries.push({
      accountId: feeAcc._id,
      direction: LEDGER_DIRECTIONS.CREDIT,
      amount: fee,
      paymentId: payment._id,
      transactionGroupId,
      entryType: 'capture',
      description: 'Payment captured — platform fee',
    });
  }

  return exports.recordEntries(entries, session);
};

/**
 * Record reversing ledger entries for a refund by reading the original
 * capture entries from the ledger (never recomputing the fee).
 */
const recordRefundReversalEntries = async (payment, session) => {
  const captureEntries = await LedgerEntry.find({
    paymentId: payment._id,
    entryType: 'capture',
  })
    .sort({ createdAt: 1 })
    .session(session);

  if (!captureEntries.length) {
    throw new AppError(
      'Original capture ledger entries not found for refund reversal',
      500,
      'MISSING_CAPTURE_LEDGER'
    );
  }

  const transactionGroupId = uuidv4();

  const reversingEntries = captureEntries.map((entry) => ({
    accountId: entry.accountId,
    direction:
      entry.direction === LEDGER_DIRECTIONS.DEBIT
        ? LEDGER_DIRECTIONS.CREDIT
        : LEDGER_DIRECTIONS.DEBIT,
    amount: entry.amount,
    paymentId: payment._id,
    transactionGroupId,
    entryType: 'refund',
    description: `Refund reversal — ${entry.description}`,
  }));

  return exports.recordEntries(reversingEntries, session);
};

/**
 * Derive an account's balance by aggregating its LedgerEntry history.
 * Balance = sum(credits) - sum(debits).
 */
const getAccountBalance = async (accountId, requestingUser) => {
  const account = await Account.findById(accountId);
  if (!account) {
    throw new AppError('Account not found', 404, 'ACCOUNT_NOT_FOUND');
  }

  if (
    requestingUser.role !== ROLES.ADMIN &&
    (!account.ownerId || account.ownerId.toString() !== requestingUser.id)
  ) {
    throw new AppError(
      'You do not have permission to view this account balance.',
      403,
      'FORBIDDEN'
    );
  }

  const [agg] = await LedgerEntry.aggregate([
    { $match: { accountId: new mongoose.Types.ObjectId(accountId) } },
    {
      $group: {
        _id: '$accountId',
        totalCredits: {
          $sum: {
            $cond: [{ $eq: ['$direction', LEDGER_DIRECTIONS.CREDIT] }, '$amount', 0],
          },
        },
        totalDebits: {
          $sum: {
            $cond: [{ $eq: ['$direction', LEDGER_DIRECTIONS.DEBIT] }, '$amount', 0],
          },
        },
      },
    },
  ]);

  const totalCredits = agg ? agg.totalCredits : 0;
  const totalDebits = agg ? agg.totalDebits : 0;

  return {
    accountId: account._id,
    type: account.type,
    currency: account.currency,
    totalCredits,
    totalDebits,
    balance: totalCredits - totalDebits,
  };
};

/**
 * Fetch paginated ledger entries, scoped to user's own accounts unless admin.
 */
const getEntries = async (
  { accountId, paymentId, entryType, page = 1, limit = 20 } = {},
  requestingUser
) => {
  const filter = {};

  if (requestingUser.role !== ROLES.ADMIN) {
    const userAccounts = await Account.find({ ownerId: requestingUser.id }).select('_id');
    const ownedIds = userAccounts.map((a) => a._id.toString());

    if (accountId) {
      if (!ownedIds.includes(accountId.toString())) {
        throw new AppError(
          'You do not have permission to view entries for this account.',
          403,
          'FORBIDDEN'
        );
      }
      filter.accountId = accountId;
    } else {
      filter.accountId = { $in: userAccounts.map((a) => a._id) };
    }

    if (paymentId) {
      const payment = await Payment.findOne({ _id: paymentId, userId: requestingUser.id });
      if (!payment) {
        throw new AppError('Payment not found', 404, 'PAYMENT_NOT_FOUND');
      }
      filter.paymentId = paymentId;
    }
  } else {
    if (accountId) filter.accountId = accountId;
    if (paymentId) filter.paymentId = paymentId;
  }

  if (entryType) {
    filter.entryType = entryType;
  }

  const skip = (page - 1) * limit;

  const [entries, total] = await Promise.all([
    LedgerEntry.find(filter)
      .populate('accountId', 'type ownerId currency')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit),
    LedgerEntry.countDocuments(filter),
  ]);

  return {
    entries,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
    },
  };
};

/**
 * List accounts accessible to `requestingUser` along with their derived balances.
 */
const getAccountsWithBalances = async (requestingUser) => {
  const filter =
    requestingUser.role === ROLES.ADMIN
      ? { $or: [{ ownerId: requestingUser.id }, { ownerId: null }] }
      : { ownerId: requestingUser.id };

  const accounts = await Account.find(filter).sort({ type: 1, currency: 1 });
  const accountIds = accounts.map((a) => a._id);

  const aggregates = accountIds.length
    ? await LedgerEntry.aggregate([
        { $match: { accountId: { $in: accountIds } } },
        {
          $group: {
            _id: '$accountId',
            totalCredits: {
              $sum: {
                $cond: [{ $eq: ['$direction', LEDGER_DIRECTIONS.CREDIT] }, '$amount', 0],
              },
            },
            totalDebits: {
              $sum: {
                $cond: [{ $eq: ['$direction', LEDGER_DIRECTIONS.DEBIT] }, '$amount', 0],
              },
            },
          },
        },
      ])
    : [];

  const aggMap = new Map(aggregates.map((row) => [row._id.toString(), row]));

  return accounts.map((acc) => {
    const agg = aggMap.get(acc._id.toString());
    const totalCredits = agg ? agg.totalCredits : 0;
    const totalDebits = agg ? agg.totalDebits : 0;
    return {
      accountId: acc._id,
      type: acc.type,
      ownerId: acc.ownerId,
      currency: acc.currency,
      totalCredits,
      totalDebits,
      balance: totalCredits - totalDebits,
    };
  });
};

exports.calculatePlatformFee = calculatePlatformFee;
exports.ensureAccount = ensureAccount;
exports.ensureSystemAccounts = ensureSystemAccounts;
exports.ensureUserAccounts = ensureUserAccounts;
exports.recordEntries = recordEntries;
exports.recordCaptureEntries = recordCaptureEntries;
exports.recordRefundReversalEntries = recordRefundReversalEntries;
exports.getAccountBalance = getAccountBalance;
exports.getEntries = getEntries;
exports.getAccountsWithBalances = getAccountsWithBalances;
