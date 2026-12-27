/**
 * Logger — Winston
 *
 * Centralized logging with structured output.
 * - Development: colorized, human-readable console output
 * - Production: JSON format for log aggregation (ELK, CloudWatch, etc.)
 * - Test: silent to keep test output clean
 */

const { createLogger, format, transports } = require('winston');

const logger = createLogger({
  level: process.env.NODE_ENV === 'production' ? 'info' : 'debug',
  silent: process.env.NODE_ENV === 'test',
  format: format.combine(
    format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
    format.errors({ stack: true }),
    process.env.NODE_ENV === 'production'
      ? format.json()
      : format.combine(format.colorize(), format.printf(({ timestamp, level, message, stack }) => {
          return `${timestamp} ${level}: ${stack || message}`;
        }))
  ),
  transports: [new transports.Console()],
});

module.exports = logger;

