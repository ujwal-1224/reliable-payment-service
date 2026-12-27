/**
 * Generic Request Validation Middleware using Joi
 *
 * Usage:
 *   router.post('/login', validate(loginSchema), loginController);
 *
 * Can validate body, query, and params.
 */

const AppError = require('../utils/AppError');

const validate = (schema) => (req, res, next) => {
  const validationTargets = {};
  if (schema.body) validationTargets.body = req.body;
  if (schema.query) validationTargets.query = req.query;
  if (schema.params) validationTargets.params = req.params;

  // If schema is a direct Joi object, validate req.body by default
  const isDirectJoi = typeof schema.validate === 'function';
  const target = isDirectJoi ? req.body : validationTargets;
  const targetSchema = isDirectJoi ? schema : schema;

  if (isDirectJoi) {
    const { error, value } = targetSchema.validate(target, {
      abortEarly: false,
      stripUnknown: true,
    });

    if (error) {
      const message = error.details.map((d) => d.message).join(', ');
      return next(new AppError(message, 400, 'VALIDATION_FAILED'));
    }

    req.body = value;
    return next();
  }

  // Composite schema validation (body, query, params)
  for (const [key, partSchema] of Object.entries(schema)) {
    if (partSchema && req[key]) {
      const { error, value } = partSchema.validate(req[key], {
        abortEarly: false,
        stripUnknown: true,
      });

      if (error) {
        const message = error.details.map((d) => d.message).join(', ');
        return next(new AppError(message, 400, 'VALIDATION_FAILED'));
      }

      req[key] = value;
    }
  }

  next();
};

module.exports = validate;
