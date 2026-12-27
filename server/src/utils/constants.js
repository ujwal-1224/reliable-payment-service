/**
 * System Constants
 */

const ROLES = {
  USER: 'user',
  ADMIN: 'admin',
};

const PAYMENT_STATUS = {
  CREATED: 'created',
  AUTHORIZED: 'authorized',
  CAPTURED: 'captured',
  REFUNDED: 'refunded',
  FAILED: 'failed',
};

const ACCOUNT_TYPES = {
  CUSTOMER: 'customer',
  MERCHANT: 'merchant',
  PLATFORM_FEE: 'platform_fee',
  PROVIDER_CLEARING: 'provider_clearing',
};

const LEDGER_DIRECTIONS = {
  DEBIT: 'debit',
  CREDIT: 'credit',
};

// Platform fee rate: 2%
const PLATFORM_FEE_RATE = 0.02;

module.exports = {
  ROLES,
  PAYMENT_STATUS,
  ACCOUNT_TYPES,
  LEDGER_DIRECTIONS,
  PLATFORM_FEE_RATE,
};
