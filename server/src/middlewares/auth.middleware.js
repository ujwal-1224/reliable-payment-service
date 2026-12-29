/**
 * Authentication Middleware
 *
 * Verifies JWT token from Authorization header (Bearer <token>).
 * Attaches decoded user payload ({ id, name, email, role }) to req.user.
 */

const jwt = require('jsonwebtoken');
const AppError = require('../utils/AppError');
const env = require('../config/env');
const User = require('../models/User');

const protect = async (req, res, next) => {
  try {
    let token = null;

    if (
      req.headers.authorization &&
      req.headers.authorization.startsWith('Bearer ')
    ) {
      token = req.headers.authorization.split(' ')[1];
    }

    if (!token) {
      return next(
        new AppError('You are not logged in. Please provide an authentication token.', 401, 'UNAUTHORIZED')
      );
    }

    // Verify token
    const decoded = jwt.verify(token, env.jwtSecret);

    // Verify user still exists
    const currentUser = await User.findById(decoded.id);
    if (!currentUser) {
      return next(
        new AppError('The user belonging to this token no longer exists.', 401, 'USER_NOT_FOUND')
      );
    }

    // Attach user information to request
    req.user = {
      id: currentUser._id.toString(),
      name: currentUser.name,
      email: currentUser.email,
      role: currentUser.role,
    };

    next();
  } catch (err) {
    next(err);
  }
};

module.exports = { protect };
