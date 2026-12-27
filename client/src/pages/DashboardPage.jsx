import React from 'react';
import { useAuth } from '../context/AuthContext';

export default function DashboardPage() {
  const { user, logout } = useAuth();

  return (
    <div className="dashboard-container">
      <header className="header">
        <h1>Payment Service Dashboard</h1>
        <div className="user-info">
          <span>{user?.name} (<strong>{user?.role}</strong>)</span>
          <button onClick={logout} className="btn-secondary">Logout</button>
        </div>
      </header>

      <main className="main-content">
        <div className="welcome-card">
          <h2>Welcome, {user?.name}!</h2>
          <p>Stage 1 Foundation is active. Minimal JWT authentication and API client verified.</p>
          <div className="badge-row">
            <span className="badge">User ID: {user?.id}</span>
            <span className="badge">Role: {user?.role}</span>
            <span className="badge">Email: {user?.email}</span>
          </div>
        </div>
      </main>
    </div>
  );
}

