import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../api/axios';
import { formatMoney, formatDate } from '../utils/format';

export default function PaymentsPage() {
  const [payments, setPayments] = useState([]);
  const [statusFilter, setStatusFilter] = useState('');
  const [page, setPage] = useState(1);
  const [pagination, setPagination] = useState({ page: 1, totalPages: 1, total: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const fetchPayments = async () => {
    setLoading(true);
    setError('');
    try {
      const params = { page, limit: 10 };
      if (statusFilter) params.status = statusFilter;
      const res = await api.get('/payments', { params });
      setPayments(res.data.data.payments);
      setPagination(res.data.data.pagination);
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to load payments.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchPayments();
  }, [page, statusFilter]);

  return (
    <div className="panel">
      <div className="panel-header">
        <div>
          <h2>Payments</h2>
          <p className="subtitle-inline">User-scoped payment records ({pagination.total} total)</p>
        </div>
        <div className="actions-row">
          <select
            value={statusFilter}
            onChange={(e) => {
              setPage(1);
              setStatusFilter(e.target.value);
            }}
            className="inline-select"
          >
            <option value="">All Statuses</option>
            <option value="created">created</option>
            <option value="authorized">authorized</option>
            <option value="captured">captured</option>
            <option value="refunded">refunded</option>
            <option value="failed">failed</option>
          </select>
          <Link to="/payments/new" className="btn-primary-sm">
            + New Payment
          </Link>
        </div>
      </div>

      {error && <div className="alert-error">{error}</div>}

      {loading ? (
        <p className="muted">Loading payments...</p>
      ) : payments.length === 0 ? (
        <p className="muted">No payments found. Create your first payment to get started.</p>
      ) : (
        <>
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Payment ID</th>
                  <th>Amount</th>
                  <th>Status</th>
                  <th>Provider Order ID</th>
                  <th>Idempotency Key</th>
                  <th>Created</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {payments.map((p) => (
                  <tr key={p._id}>
                    <td className="mono">{p._id}</td>
                    <td>{formatMoney(p.amount, p.currency)}</td>
                    <td>
                      <span className={`status-pill status-${p.status}`}>{p.status}</span>
                    </td>
                    <td className="mono">{p.providerOrderId || '—'}</td>
                    <td className="mono">{p.idempotencyKey}</td>
                    <td>{formatDate(p.createdAt)}</td>
                    <td>
                      <Link to={`/payments/${p._id}`} className="link-action">
                        Inspect →
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="pagination-row">
            <button
              className="btn-secondary"
              disabled={page <= 1}
              onClick={() => setPage((p) => p - 1)}
            >
              Previous
            </button>
            <span>
              Page {pagination.page} of {pagination.totalPages}
            </span>
            <button
              className="btn-secondary"
              disabled={page >= pagination.totalPages}
              onClick={() => setPage((p) => p + 1)}
            >
              Next
            </button>
          </div>
        </>
      )}
    </div>
  );
}
