/**
 * Custom Application Error Class
 *
 * Operational errors are expected errors (validation, auth failure, duplicate keys, not found).
 * Programming errors are unexpected bugs (null pointer, syntax, etc.).
 * Differentiating them allows the centralized error handler to send clean error messages
 * for operational issues while logging full stack traces for bugs.
 */

class AppError extends Error {
  /**
   * @param {string} message - Human-readable error message
   * @param {number} statusCode - HTTP status code (400, 401, 403, 404, 409, 422, 500)
   * @param {string} [errorCode] - Machine-readable error code (e.g., 'IDEMPOTENCY_CONFLICT')
   */
  constructor(message, statusCode, errorCode = null) {
    super(message);
    this.statusCode = statusCode;
    this.status = `${statusCode}`.startsWith('4') ? 'fail' : 'error';
    this.isOperational = true;
    this.errorCode = errorCode;

    Error.captureStackTrace(this, this.constructor);
  }
}

module.exports = AppError;
