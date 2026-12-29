/**
 * Idempotency Key Middleware
 *
 * Requires a non-empty `Idempotency-Key` request header on payment creation.
 * Attaches the trimmed key to `req.idempotencyKey`.
 */

const AppError = require('../utils/AppError');

const requireIdempotencyKey = (req, res, next) => {
  const rawKey = req.get('Idempotency-Key');

  if (!rawKey || !rawKey.trim()) {
    return next(
      new AppError(
        'Idempotency-Key header is required for this request.',
        400,
        'MISSING_IDEMPOTENCY_KEY'
      )
    );
  }

  const key = rawKey.trim();
  if (key.length > 255) {
    return next(
      new AppError(
        'Idempotency-Key header must not exceed 255 characters.',
        400,
        'INVALID_IDEMPOTENCY_KEY'
      )
    );
  }

  req.idempotencyKey = key;
  next();
};

module.exports = { requireIdempotencyKey };
