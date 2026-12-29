/**
 * Payment State Machine
 *
 * Central source of truth for allowed payment status transitions.
 * Terminal states: refunded, failed (no outgoing transitions).
 *
 * Lifecycle:
 *   created    -> authorized | failed
 *   authorized -> captured   | failed
 *   captured   -> refunded
 *   refunded   -> (terminal)
 *   failed     -> (terminal)
 */

const AppError = require('../utils/AppError');
const { PAYMENT_STATUS } = require('../utils/constants');

const ALLOWED_TRANSITIONS = Object.freeze({
  [PAYMENT_STATUS.CREATED]: [PAYMENT_STATUS.AUTHORIZED, PAYMENT_STATUS.FAILED],
  [PAYMENT_STATUS.AUTHORIZED]: [PAYMENT_STATUS.CAPTURED, PAYMENT_STATUS.FAILED],
  [PAYMENT_STATUS.CAPTURED]: [PAYMENT_STATUS.REFUNDED],
  [PAYMENT_STATUS.REFUNDED]: [],
  [PAYMENT_STATUS.FAILED]: [],
});

/**
 * Check whether transitioning from `from` to `to` is allowed.
 * @param {string} from
 * @param {string} to
 * @returns {boolean}
 */
const canTransition = (from, to) => {
  const allowed = ALLOWED_TRANSITIONS[from];
  if (!allowed) return false;
  return allowed.includes(to);
};

/**
 * Assert that transitioning from `from` to `to` is valid.
 * Throws a 409 Conflict AppError if the transition is invalid.
 * @param {string} from
 * @param {string} to
 */
const assertTransition = (from, to) => {
  if (!canTransition(from, to)) {
    throw new AppError(
      `Invalid payment state transition from '${from}' to '${to}'.`,
      409,
      'INVALID_STATE_TRANSITION'
    );
  }
};

module.exports = {
  ALLOWED_TRANSITIONS,
  canTransition,
  assertTransition,
};
