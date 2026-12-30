import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../api/axios';
import { formatMoney, formatDate } from '../utils/format';

export default function LedgerPage() {
  const [accounts, setAccounts] = useState([]);
  const [entries, setEntries] = useState([]);
  const [selectedAccount, setSelectedAccount] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const loadLedger = async () => {
    setLoading(true);
    setError('');
    try {
      const entryParams = { limit: 30 };
      if (selectedAccount) entryParams.accountId = selectedAccount;

      const [accRes, entRes] = await Promise.all([
        api.get('/ledger/accounts'),
        api.get('/ledger/entries', { params: entryParams }),
      ]);
      setAccounts(accRes.data.data.accounts);
      setEntries(entRes.data.data.entries);
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to load ledger.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadLedger();
  }, [selectedAccount]);

  return (
    <div className="stack">
      <div className="panel">
        <div className="panel-header">
          <div>
            <h2>Derived Account Balances</h2>
            <p className="subtitle-inline">Computed live via MongoDB aggregation (credits − debits)</p>
          </div>
          {selectedAccount && (
            <button onClick={() => setSelectedAccount('')} className="btn-secondary">
              Clear Account Filter
            </button>
          )}
        </div>

        {error && <div className="alert-error">{error}</div>}

        <div className="balance-grid">
          {accounts.map((acc) => (
            <div
              key={acc.accountId}
              className={`balance-card ${selectedAccount === acc.accountId ? 'selected' : ''}`}
              onClick={() => setSelectedAccount(acc.accountId)}
            >
              <div className="balance-type">
                {acc.type} ({acc.currency}) {acc.ownerId ? '' : '• SYSTEM'}
              </div>
              <div className="balance-amount">{formatMoney(acc.balance, acc.currency)}</div>
              <div className="muted small">
                Credits: {acc.totalCredits} | Debits: {acc.totalDebits}
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="panel">
        <h3>Immutable Ledger Entries</h3>
        {loading ? (
          <p className="muted">Loading ledger entries...</p>
        ) : entries.length === 0 ? (
          <p className="muted">No ledger entries recorded yet.</p>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Account</th>
                  <th>Direction</th>
                  <th>Amount</th>
                  <th>Payment</th>
                  <th>Type</th>
                  <th>Description</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((entry) => (
                  <tr key={entry._id}>
                    <td>{formatDate(entry.createdAt)}</td>
                    <td>
                      {entry.accountId?.type || entry.accountId} ({entry.accountId?.currency || 'INR'})
                    </td>
                    <td>
                      <span className={`dir-pill dir-${entry.direction}`}>{entry.direction}</span>
                    </td>
                    <td>{formatMoney(entry.amount, entry.accountId?.currency || 'INR')}</td>
                    <td>
                      <Link to={`/payments/${entry.paymentId}`} className="mono link-action">
                        {entry.paymentId}
                      </Link>
                    </td>
                    <td>{entry.entryType}</td>
                    <td>{entry.description}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
