/**
 * Crypto Helpers
 *
 * Canonicalizes JSON payloads before SHA-256 hashing so key ordering differences
 * (e.g., { amount: 100, currency: "INR" } vs { currency: "INR", amount: 100 })
 * produce the exact same request hash.
 */

const crypto = require('crypto');

const canonicalize = (value) => {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
    return Object.keys(value)
      .sort()
      .reduce((acc, key) => {
        if (value[key] !== undefined) {
          acc[key] = canonicalize(value[key]);
        }
        return acc;
      }, {});
  }
  return value;
};

/**
 * Compute a deterministic SHA-256 hex digest for a request payload.
 * @param {object} payload
 * @returns {string}
 */
const hashRequestBody = (payload) => {
  const normalized = JSON.stringify(canonicalize(payload || {}));
  return crypto.createHash('sha256').update(normalized).digest('hex');
};

module.exports = {
  canonicalize,
  hashRequestBody,
};
