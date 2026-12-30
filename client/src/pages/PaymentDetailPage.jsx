import React, { useEffect, useState } from 'react';
import { useParams, Link } from 'react-router-dom';
import api from '../api/axios';
import { formatMoney, formatDate } from '../utils/format';

export default function PaymentDetailPage() {
  const { id } = useParams();
  const [payment, setPayment] = useState(null);
  const [entries, setEntries] = useState([]);
  const [reason, setReason] = useState('');
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const loadData = async () => {
    setLoading(true);
    setError('');
    try {
      const [payRes, ledgerRes] = await Promise.all([
        api.get(`/payments/${id}`),
        api.get('/ledger/entries', { params: { paymentId: id, limit: 50 } }),
      ]);
      setPayment(payRes.data.data.payment);
      setEntries(ledgerRes.data.data.entries);
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to load payment details.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, [id]);

  const handleAction = async (action) => {
    setActionLoading(true);
    setError('');
    setMessage('');
    try {
      const body = reason.trim() ? { reason: reason.trim() } : {};
      await api.post(`/payments/${id}/${action}`, body);
      setMessage(`Payment ${action}d successfully.`);
      setReason('');
      await loadData();
    } catch (err) {
      setError(err.response?.data?.message || `Failed to ${action} payment.`);
    } finally {
      setActionLoading(false);
    }
  };

  if (loading) return <p className="muted">Loading payment details...</p>;
  if (!payment) return <div className="alert-error">{error || 'Payment not found.'}</div>;

  return (
    <div className="stack">
      <div className="panel">
        <div className="panel-header">
          <div>
            <Link to="/" className="back-link">
              ← Back to Payments
            </Link>
            <h2>Payment Detail</h2>
          </div>
          <span className={`status-pill status-${payment.status}`}>{payment.status}</span>
        </div>

        {error && <div className="alert-error">{error}</div>}
        {message && <div className="alert-success">{message}</div>}

        <div className="detail-grid">
          <div>
            <span className="label">Payment ID</span>
            <p className="mono">{payment._id}</p>
          </div>
          <div>
            <span className="label">Amount</span>
            <p>{formatMoney(payment.amount, payment.currency)}</p>
          </div>
          <div>
            <span className="label">Idempotency Key</span>
            <p className="mono">{payment.idempotencyKey}</p>
          </div>
          <div>
            <span className="label">Provider Order ID</span>
            <p className="mono">{payment.providerOrderId || '—'}</p>
          </div>
          <div>
            <span className="label">Provider Payment ID</span>
            <p className="mono">{payment.providerPaymentId || '—'}</p>
          </div>
          <div>
            <span className="label">Updated</span>
            <p>{formatDate(payment.updatedAt)}</p>
          </div>
        </div>

        {(payment.status === 'authorized' || payment.status === 'captured') && (
          <div className="action-bar">
            <input
              type="text"
              placeholder="Optional transition reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
            {payment.status === 'authorized' && (
              <button
                disabled={actionLoading}
                onClick={() => handleAction('capture')}
                className="btn-primary-sm"
              >
                {actionLoading ? 'Working...' : 'Capture Payment'}
              </button>
            )}
            {payment.status === 'captured' && (
              <button
                disabled={actionLoading}
                onClick={() => handleAction('refund')}
                className="btn-danger-sm"
              >
                {actionLoading ? 'Working...' : 'Refund Payment'}
              </button>
            )}
          </div>
        )}
      </div>

      <div className="panel">
        <h3>Status History</h3>
        <div className="timeline">
          {(payment.statusHistory || []).map((item, idx) => (
            <div key={idx} className="timeline-item">
              <div>
                <strong>{item.from || 'init'}</strong> → <strong>{item.to}</strong>
                {item.reason && <span className="muted"> — {item.reason}</span>}
              </div>
              <small className="muted">{formatDate(item.timestamp)}</small>
            </div>
          ))}
        </div>
      </div>

      <div className="panel">
        <h3>Associated Ledger Entries ({entries.length})</h3>
        {entries.length === 0 ? (
          <p className="muted">No ledger entries yet (written atomically on capture/refund).</p>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Account Type</th>
                  <th>Direction</th>
                  <th>Amount</th>
                  <th>Entry Type</th>
                  <th>Group ID</th>
                  <th>Description</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((e) => (
                  <tr key={e._id}>
                    <td>{e.accountId?.type || e.accountId}</td>
                    <td>
                      <span className={`dir-pill dir-${e.direction}`}>{e.direction}</span>
                    </td>
                    <td>{formatMoney(e.amount, e.accountId?.currency || payment.currency)}</td>
                    <td>{e.entryType}</td>
                    <td className="mono">{e.transactionGroupId}</td>
                    <td>{e.description}</td>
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
