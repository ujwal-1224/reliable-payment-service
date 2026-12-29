/**
 * Express Application Configuration
 */

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const authRoutes = require('./routes/auth.routes');
const paymentRoutes = require('./routes/payment.routes');
const ledgerRoutes = require('./routes/ledger.routes');
const webhookRoutes = require('./routes/webhook.routes');
const jobRoutes = require('./routes/job.routes');
const reconciliationRoutes = require('./routes/reconciliation.routes');
const errorHandler = require('./middlewares/errorHandler');
const AppError = require('./utils/AppError');

const app = express();

// Security HTTP headers
app.use(helmet());

// Enable CORS
app.use(cors());

// Parse JSON request body with raw body buffer retained for webhook signature verification
app.use(
  express.json({
    verify: (req, res, buf) => {
      // Store raw bytes buffer for HMAC verification in Stage 5
      req.rawBody = buf;
    },
  })
);

// URL-encoded body parser
app.use(express.urlencoded({ extended: true }));

// Health check endpoint
app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
  });
});

// API Routes
app.use('/api/auth', authRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/ledger', ledgerRoutes);
app.use('/api/webhooks', webhookRoutes);
app.use('/api/jobs', jobRoutes);
app.use('/api/reconciliation', reconciliationRoutes);

// Catch-all route for unhandled requests
app.all('*', (req, res, next) => {
  next(new AppError(`Cannot find ${req.method} ${req.originalUrl} on this server`, 404, 'NOT_FOUND'));
});

// Centralized Error Handling Middleware
app.use(errorHandler);

module.exports = app;
