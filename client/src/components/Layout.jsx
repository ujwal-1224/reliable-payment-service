import React from 'react';
import { NavLink, Outlet } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';

export default function Layout() {
  const { user, logout } = useAuth();

  return (
    <div className="dashboard-container">
      <header className="header">
        <div className="header-left">
          <h1>Reliable Payment Service</h1>
          <nav className="nav-links">
            <NavLink to="/" end className={({ isActive }) => (isActive ? 'nav-link active' : 'nav-link')}>
              Payments
            </NavLink>
            <NavLink to="/payments/new" className={({ isActive }) => (isActive ? 'nav-link active' : 'nav-link')}>
              New Payment
            </NavLink>
            <NavLink to="/ledger" className={({ isActive }) => (isActive ? 'nav-link active' : 'nav-link')}>
              Ledger &amp; Balances
            </NavLink>
            {user?.role === 'admin' && (
              <NavLink to="/admin" className={({ isActive }) => (isActive ? 'nav-link active' : 'nav-link')}>
                Admin (Recon &amp; DLQ)
              </NavLink>
            )}
          </nav>
        </div>

        <div className="user-info">
          <span>
            {user?.name} (<strong>{user?.role}</strong>)
          </span>
          <button onClick={logout} className="btn-secondary">
            Logout
          </button>
        </div>
      </header>

      <main className="main-content">
        <Outlet />
      </main>
    </div>
  );
}
