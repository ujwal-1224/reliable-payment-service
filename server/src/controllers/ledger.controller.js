/**
 * Ledger Controller
 *
 * Thin HTTP layer delegating balance aggregation and entry queries to ledger.service.js.
 */

const ledgerService = require('../services/ledger.service');

const getEntries = async (req, res, next) => {
  try {
    const result = await ledgerService.getEntries(req.query, req.user);

    res.status(200).json({
      status: 'success',
      data: result,
    });
  } catch (err) {
    next(err);
  }
};

const getAccountBalance = async (req, res, next) => {
  try {
    const result = await ledgerService.getAccountBalance(req.params.accountId, req.user);

    res.status(200).json({
      status: 'success',
      data: result,
    });
  } catch (err) {
    next(err);
  }
};

const getAccounts = async (req, res, next) => {
  try {
    const accounts = await ledgerService.getAccountsWithBalances(req.user);

    res.status(200).json({
      status: 'success',
      data: {
        accounts,
      },
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getEntries,
  getAccountBalance,
  getAccounts,
};
