import { Compass, LogOut, ShieldCheck, UserCheck } from 'lucide-react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { apiFetch } from '../api/client.js';

export default function Navbar({ participant, onAuthChange, hideNavLinks = false }) {
  const navigate = useNavigate();
  const location = useLocation();

  async function handleLogout() {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } catch {
      // ignore
    }
    await onAuthChange?.();
    navigate('/');
  }

  return (
    <header className="sticky top-0 z-40 border-b border-cyan-500/15 bg-[#060B19]/85 backdrop-blur-md">
      <div className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
        <Link to={participant ? '/briefing' : '/'} className="flex items-center gap-3 group">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-cyan-400 via-blue-600 to-purple-600 shadow-[0_0_20px_rgba(0,229,255,0.3)]">
            <Compass className="h-5 w-5 text-white transition-transform group-hover:rotate-12" />
          </div>
          <div>
            <div className="font-display text-sm font-bold tracking-wide text-white sm:text-base">
              AWS DIGITAL TREASURE HUNT
            </div>
            <div className="text-[11px] font-medium tracking-wider text-cyan-400">
              DECODE. DISCOVER. CONQUER.
            </div>
          </div>
        </Link>

        <div className="flex items-center gap-2 sm:gap-3">
          {participant ? (
            <>
              <div className="hidden items-center gap-2 rounded-xl border border-cyan-500/25 bg-slate-900/75 px-3 py-1.5 md:flex">
                <UserCheck className="h-4 w-4 text-cyan-400" />
                <span className="text-xs font-medium text-slate-200">{participant.fullName}</span>
                <span className="font-mono-code rounded bg-cyan-500/15 px-1.5 py-0.5 text-[11px] font-semibold text-cyan-300">
                  {participant.participantCode}
                </span>
              </div>
              {!hideNavLinks && (
                <button
                  type="button"
                  onClick={handleLogout}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900/80 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:border-cyan-400/40 hover:text-white"
                >
                  <LogOut className="h-3.5 w-3.5" />
                  <span>Sign Out</span>
                </button>
              )}
            </>
          ) : (
            location.pathname !== '/admin' &&
            location.pathname !== '/admin/login' && (
              <Link
                to="/admin/login"
                className="inline-flex items-center gap-1.5 rounded-xl border border-purple-500/30 bg-purple-500/10 px-3 py-1.5 text-xs font-medium text-purple-200 transition hover:border-purple-400/60 hover:bg-purple-500/20"
              >
                <ShieldCheck className="h-3.5 w-3.5 text-purple-300" />
                <span>Admin Portal</span>
              </Link>
            )
          )}
        </div>
      </div>
    </header>
  );
}
