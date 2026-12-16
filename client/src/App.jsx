import { useCallback, useEffect, useState } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { apiFetch } from './api/client.js';
import Navbar from './components/Navbar.jsx';
import AdminDashboardPage from './pages/AdminDashboardPage.jsx';
import AdminLoginPage from './pages/AdminLoginPage.jsx';
import AdminPracticePage from './pages/AdminPracticePage.jsx';
import InstructionsPage from './pages/InstructionsPage.jsx';
import LandingAuthPage from './pages/LandingAuthPage.jsx';
import QuizPage from './pages/QuizPage.jsx';
import ResultsPage from './pages/ResultsPage.jsx';

function AppShell() {
  const location = useLocation();
  const [authState, setAuthState] = useState({
    loading: true,
    participant: null,
    attemptSummary: null,
    settings: null,
  });

  const refreshAuth = useCallback(async () => {
    try {
      const data = await apiFetch('/api/auth/me');
      setAuthState({
        loading: false,
        participant: data.authenticated ? data.participant : null,
        attemptSummary: data.attemptSummary || null,
        settings: data.settings || null,
      });
    } catch {
      setAuthState((prev) => ({ ...prev, loading: false }));
    }
  }, []);

  useEffect(() => {
    refreshAuth();
  }, [refreshAuth]);

  const isQuizRoute = location.pathname === '/quiz';
  const isAdminRoute = location.pathname.startsWith('/admin');

  if (authState.loading) {
    return (
      <div className="flex min-h-screen items-center justify-center text-sm text-cyan-300">
        Initializing AWS Digital Treasure Hunt...
      </div>
    );
  }

  return (
    <div className="min-h-screen">
      {!isAdminRoute && (
        <Navbar
          participant={authState.participant}
          onAuthChange={refreshAuth}
          hideNavLinks={isQuizRoute}
        />
      )}

      <Routes>
        <Route
          path="/"
          element={
            <LandingAuthPage
              participant={authState.participant}
              settings={authState.settings}
              onAuthChange={refreshAuth}
            />
          }
        />
        <Route
          path="/verify-email"
          element={
            <LandingAuthPage
              participant={authState.participant}
              settings={authState.settings}
              onAuthChange={refreshAuth}
            />
          }
        />
        <Route
          path="/briefing"
          element={
            <InstructionsPage
              participant={authState.participant}
              attemptSummary={authState.attemptSummary}
              onAuthChange={refreshAuth}
            />
          }
        />
        <Route
          path="/waiting-room"
          element={
            <InstructionsPage
              participant={authState.participant}
              attemptSummary={authState.attemptSummary}
              onAuthChange={refreshAuth}
            />
          }
        />
        <Route
          path="/quiz"
          element={
            <QuizPage
              participant={authState.participant}
              onAuthChange={refreshAuth}
            />
          }
        />
        <Route path="/quiz/*" element={<Navigate to="/quiz" replace />} />
        <Route
          path="/results"
          element={<ResultsPage participant={authState.participant} />}
        />
        <Route path="/admin/login" element={<AdminLoginPage />} />
        <Route path="/admin" element={<AdminDashboardPage />} />
        <Route path="/admin/practice" element={<AdminPracticePage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </div>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <AppShell />
    </BrowserRouter>
  );
}
