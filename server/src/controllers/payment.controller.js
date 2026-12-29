/**
 * Payment Controller
 *
 * Thin HTTP layer: extracts validated input + user context and delegates
 * all business logic to payment.service.js.
 */

const paymentService = require('../services/payment.service');

const createPayment = async (req, res, next) => {
  try {
    const result = await paymentService.createPayment(
      req.user.id,
      req.idempotencyKey,
      req.body
    );

    res.status(result.statusCode).json({
      status: 'success',
      data: {
        payment: result.payment,
        idempotentReplay: result.isReplay,
      },
    });
  } catch (err) {
    next(err);
  }
};

const getPayments = async (req, res, next) => {
  try {
    const result = await paymentService.getPayments(req.user.id, req.query);

    res.status(200).json({
      status: 'success',
      data: result,
    });
  } catch (err) {
    next(err);
  }
};

const getPaymentById = async (req, res, next) => {
  try {
    const payment = await paymentService.getPaymentById(req.user.id, req.params.id);

    res.status(200).json({
      status: 'success',
      data: {
        payment,
      },
    });
  } catch (err) {
    next(err);
  }
};

const capturePayment = async (req, res, next) => {
  try {
    const payment = await paymentService.capturePayment(
      req.user.id,
      req.params.id,
      req.body
    );

    res.status(200).json({
      status: 'success',
      data: {
        payment,
      },
    });
  } catch (err) {
    next(err);
  }
};

const refundPayment = async (req, res, next) => {
  try {
    const payment = await paymentService.refundPayment(
      req.user.id,
      req.params.id,
      req.body
    );

    res.status(200).json({
      status: 'success',
      data: {
        payment,
      },
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  createPayment,
  getPayments,
  getPaymentById,
  capturePayment,
  refundPayment,
};
