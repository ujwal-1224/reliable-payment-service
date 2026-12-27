/**
 * Authorization Middleware (Role-Based Access Control)
 *
 * Restricts access to specified user roles.
 * Must be used after auth.middleware (protect).
 *
 * Example:
 *   router.get('/admin-only', protect, authorize('admin'), controller);
 */

const AppError = require('../utils/AppError');

const authorize = (...roles) => {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return next(
        new AppError(
          'You do not have permission to perform this action.',
          403,
          'FORBIDDEN'
        )
      );
    }
    next();
  };
};

module.exports = { authorize };
