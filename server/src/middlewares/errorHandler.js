/**
 * Centralized Error Handler Middleware
 *
 * Catches all errors forwarded via next(err).
 * Normalizes Mongoose errors, JWT errors, and operational AppErrors.
 * Conceals internal stack traces in production while providing detailed output in development.
 */

const logger = require('../utils/logger');
const AppError = require('../utils/AppError');

const handleCastErrorDB = (err) => {
  const message = `Invalid ${err.path}: ${err.value}`;
  return new AppError(message, 400, 'INVALID_RESOURCE_ID');
};

const handleDuplicateFieldsDB = (err) => {
  // Extract duplicate field key and value if available
  const keys = Object.keys(err.keyValue || {});
  const field = keys.length ? keys.join(', ') : 'field';
  const message = `Duplicate value for ${field}. Please use another value.`;
  return new AppError(message, 409, 'DUPLICATE_KEY_ERROR');
};

const handleValidationErrorDB = (err) => {
  const errors = Object.values(err.errors).map((el) => el.message);
  const message = `Validation error: ${errors.join('. ')}`;
  return new AppError(message, 400, 'VALIDATION_ERROR');
};

const handleJWTError = () =>
  new AppError('Invalid token. Please log in again.', 401, 'INVALID_TOKEN');

const handleJWTExpiredError = () =>
  new AppError('Your token has expired. Please log in again.', 401, 'TOKEN_EXPIRED');

const errorHandler = (err, req, res, next) => {
  let error = { ...err };
  error.message = err.message;
  error.statusCode = err.statusCode || 500;
  error.status = err.status || 'error';

  // Handle Mongoose & JWT specific errors
  if (err.name === 'CastError') error = handleCastErrorDB(err);
  if (err.code === 11000) error = handleDuplicateFieldsDB(err);
  if (err.name === 'ValidationError') error = handleValidationErrorDB(err);
  if (err.name === 'JsonWebTokenError') error = handleJWTError();
  if (err.name === 'TokenExpiredError') error = handleJWTExpiredError();

  if (process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test') {
    if (error.statusCode === 500) {
      logger.error(`[Unhandled Error] ${err.stack || err.message}`);
    }

    return res.status(error.statusCode).json({
      status: error.status,
      message: error.message,
      errorCode: error.errorCode || null,
      error: err,
      stack: err.stack,
    });
  }

  // Production error response
  if (error.isOperational) {
    return res.status(error.statusCode).json({
      status: error.status,
      message: error.message,
      errorCode: error.errorCode || null,
    });
  }

  // Programming or unknown error: don't leak details to clients
  logger.error(`[Production 500] ${err.stack || err.message}`);
  return res.status(500).json({
    status: 'error',
    message: 'An unexpected internal error occurred.',
    errorCode: 'INTERNAL_SERVER_ERROR',
  });
};

module.exports = errorHandler;
