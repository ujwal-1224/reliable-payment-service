import React, { useEffect, useState } from 'react';
import api from '../api/axios';
import { formatDate } from '../utils/format';

export default function AdminPage() {
  const [reports, setReports] = useState([]);
  const [dlqJobs, setDlqJobs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const loadAdminData = async () => {
    setLoading(true);
    setError('');
    try {
      const [repRes, dlqRes] = await Promise.all([
        api.get('/reconciliation'),
        api.get('/jobs/dead-letter'),
      ]);
      setReports(repRes.data.data.reports);
      setDlqJobs(dlqRes.data.data.jobs);
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to load admin console.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAdminData();
  }, []);

  const triggerReconciliation = async () => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await api.post('/reconciliation/run', {});
      setNotice(`Reconciliation job queued (ID: ${res.data.data.jobId}). Refresh shortly for report.`);
      setTimeout(loadAdminData, 1200);
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to trigger reconciliation.');
    } finally {
      setBusy(false);
    }
  };

  const replayJob = async (jobId) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await api.post(`/jobs/replay/${jobId}`);
      setNotice(`Replayed dead-letter job for event ${res.data.data.eventId}.`);
      await loadAdminData();
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to replay job.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack">
      {error && <div className="alert-error">{error}</div>}
      {notice && <div className="alert-success">{notice}</div>}

      <div className="panel">
        <div className="panel-header">
          <div>
            <h2>Reconciliation Reports</h2>
            <p className="subtitle-inline">Provider vs local Payment &amp; LedgerEntry audit</p>
          </div>
          <div className="actions-row">
            <button onClick={loadAdminData} className="btn-secondary" disabled={loading || busy}>
              Refresh
            </button>
            <button onClick={triggerReconciliation} className="btn-primary-sm" disabled={busy}>
              {busy ? 'Triggering...' : 'Run Reconciliation'}
            </button>
          </div>
        </div>

        {loading ? (
          <p className="muted">Loading reports...</p>
        ) : reports.length === 0 ? (
          <p className="muted">No reconciliation reports yet. Click "Run Reconciliation" to start one.</p>
        ) : (
          <div className="stack">
            {reports.map((r) => (
              <div key={r._id} className="report-card">
                <div className="panel-header">
                  <div>
                    <strong className="mono">{r._id}</strong>
                    <div className="muted small">
                      Checked: {r.totalChecked} | Triggered by: {r.triggeredBy} | {formatDate(r.createdAt)}
                    </div>
                  </div>
                  <span className={`status-pill ${r.status === 'clean' ? 'status-captured' : 'status-failed'}`}>
                    {r.status}
                  </span>
                </div>
                {r.mismatches?.length > 0 && (
                  <pre className="json-pre">{JSON.stringify(r.mismatches, null, 2)}</pre>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="panel">
        <h3>Dead-Letter Queue ({dlqJobs.length})</h3>
        {dlqJobs.length === 0 ? (
          <p className="muted">Dead-letter queue is empty.</p>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Job ID</th>
                  <th>Event ID</th>
                  <th>Event Type</th>
                  <th>Failure Reason</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {dlqJobs.map((job) => (
                  <tr key={job.jobId}>
                    <td className="mono">{job.jobId}</td>
                    <td className="mono">{job.data?.eventId || '—'}</td>
                    <td>{job.data?.eventType || '—'}</td>
                    <td>{job.data?.failedReason || '—'}</td>
                    <td>
                      <button
                        disabled={busy}
                        onClick={() => replayJob(job.jobId)}
                        className="btn-primary-sm"
                      >
                        Replay
                      </button>
                    </td>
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
