import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../api/axios';
import { useAuth } from '../context/AuthContext';
import { formatMoney } from '../utils/format';

const generateKey = () =>
  typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `idem-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

export default function CreatePaymentPage() {
  const { user } = useAuth();
  const [amount, setAmount] = useState('50000');
  const [currency, setCurrency] = useState('INR');
  const [idempotencyKey, setIdempotencyKey] = useState(generateKey);
  const [note, setNote] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setLoading(true);

    try {
      const parsedAmount = Number(amount);
      const res = await api.post(
        '/payments',
        {
          amount: parsedAmount,
          currency,
          metadata: note ? { note } : {},
        },
        {
          headers: {
            'Idempotency-Key': idempotencyKey,
          },
        }
      );

      setResult({
        statusCode: res.status,
        ...res.data.data,
      });
    } catch (err) {
      setError(
        `${err.response?.status || ''} ${err.response?.data?.message || 'Failed to create payment.'}`.trim()
      );
    } finally {
      setLoading(false);
    }
  };

  const launchRazorpayCheckout = () => {
    const razorpayKeyId = import.meta.env.VITE_RAZORPAY_KEY_ID;
    if (!razorpayKeyId) {
      setError('Set VITE_RAZORPAY_KEY_ID in client/.env to open Razorpay Test Checkout.');
      return;
    }
    if (!window.Razorpay || !result?.payment?.providerOrderId) {
      setError('Razorpay Checkout script or providerOrderId is unavailable.');
      return;
    }

    const rzp = new window.Razorpay({
      key: razorpayKeyId,
      amount: result.payment.amount,
      currency: result.payment.currency,
      name: 'Reliable Payment Service',
      description: `Payment ${result.payment._id}`,
      order_id: result.payment.providerOrderId,
      prefill: {
        name: user?.name,
        email: user?.email,
      },
      handler: () => {
        alert('Checkout completed! Razorpay will deliver authorization/capture webhooks to the backend.');
      },
    });
    rzp.open();
  };

  return (
    <div className="panel narrow-panel">
      <h2>Create Payment</h2>
      <p className="subtitle">
        Amounts are integers in smallest currency unit (paise/cents). Submit twice with the same
        Idempotency-Key to see cached 200 replay, or change the amount to trigger 422.
      </p>

      {error && <div className="alert-error">{error}</div>}

      <form onSubmit={handleSubmit}>
        <div className="form-group">
          <label>Amount (integer paise / cents)</label>
          <input
            type="number"
            min="1"
            step="1"
            required
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
          <small className="helper-text">Preview: {formatMoney(amount, currency)}</small>
        </div>

        <div className="form-group">
          <label>Currency</label>
          <select value={currency} onChange={(e) => setCurrency(e.target.value)}>
            <option value="INR">INR</option>
            <option value="USD">USD</option>
          </select>
        </div>

        <div className="form-group">
          <label>Idempotency-Key</label>
          <div className="inline-input-group">
            <input
              type="text"
              required
              value={idempotencyKey}
              onChange={(e) => setIdempotencyKey(e.target.value)}
            />
            <button
              type="button"
              className="btn-secondary"
              onClick={() => {
                setIdempotencyKey(generateKey());
                setResult(null);
              }}
            >
              New Key
            </button>
          </div>
        </div>

        <div className="form-group">
          <label>Order Note (optional metadata)</label>
          <input
            type="text"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Invoice #1042"
          />
        </div>

        <button type="submit" disabled={loading} className="btn-primary">
          {loading ? 'Submitting...' : 'Create Payment'}
        </button>
      </form>

      {result && (
        <div className="result-box">
          <h3>
            {result.idempotentReplay ? 'Idempotent Replay (200 OK)' : 'Payment Created (201 Created)'}
          </h3>
          <p>
            <strong>Payment ID:</strong> <span className="mono">{result.payment._id}</span>
          </p>
          <p>
            <strong>Status:</strong>{' '}
            <span className={`status-pill status-${result.payment.status}`}>{result.payment.status}</span>
          </p>
          <p>
            <strong>Provider Order ID:</strong>{' '}
            <span className="mono">{result.payment.providerOrderId || '—'}</span>
          </p>
          <div className="actions-row" style={{ marginTop: '12px' }}>
            <Link to={`/payments/${result.payment._id}`} className="btn-primary-sm">
              View Details &amp; History
            </Link>
            {result.payment.providerOrderId && (
              <button type="button" onClick={launchRazorpayCheckout} className="btn-secondary">
                Launch Razorpay Test Checkout
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
