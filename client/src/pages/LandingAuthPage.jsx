import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  AlertCircle,
  CheckCircle2,
  Compass,
  KeyRound,
  Lock,
  Mail,
  Phone,
  Shield,
  Sparkles,
  Timer,
  UserPlus,
} from 'lucide-react';
import { apiFetch } from '../api/client.js';

export default function LandingAuthPage({ participant, settings, onAuthChange }) {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const initialTab = searchParams.get('token') ? 'verify' : 'login';

  const [tab, setTab] = useState(initialTab);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');

  const [loginForm, setLoginForm] = useState({ email: '', password: '' });
  const [regForm, setRegForm] = useState({
    fullName: '',
    email: '',
    mobileNumber: '',
    collegeName: '',
    department: '',
    academicYear: '1st Year',
    collegeRollNumber: '',
    participantCode: '',
    password: '',
  });
  const [verifyForm, setVerifyForm] = useState({
    email: '',
    mobileNumber: '',
    emailCode: '',
    mobileCode: '',
    token: searchParams.get('token') || '',
    emailVerified: false,
    mobileVerified: false,
  });

  useEffect(() => {
    if (participant) {
      navigate('/briefing', { replace: true });
    }
  }, [participant, navigate]);

  // Auto-verify email if ?token=... is present in URL
  useEffect(() => {
    const token = searchParams.get('token');
    if (!token) return;
    setTab('verify');
    setVerifyForm((prev) => ({ ...prev, token }));
    (async () => {
      setLoading(true);
      setError('');
      try {
        const res = await apiFetch('/api/auth/verify-email', {
          method: 'POST',
          body: { token },
        });
        setVerifyForm((prev) => ({
          ...prev,
          email: res.email || prev.email,
          emailVerified: true,
          mobileVerified: Boolean(res.mobileVerified),
          token: '',
        }));
        setSuccessMsg(res.message || 'Email verified! Complete Mobile OTP verification if pending.');
        if (res.fullyVerified) {
          setTab('login');
        }
      } catch (err) {
        setError(err.message);
      } finally {
        setLoading(false);
      }
    })();
  }, [searchParams]);

  async function handleLogin(e) {
    e.preventDefault();
    setError('');
    setSuccessMsg('');
    setLoading(true);
    try {
      await apiFetch('/api/auth/login', {
        method: 'POST',
        body: loginForm,
      });
      await onAuthChange();
      navigate('/briefing');
    } catch (err) {
      if (err.code === 'EMAIL_NOT_VERIFIED' || err.code === 'MOBILE_NOT_VERIFIED') {
        setVerifyForm((prev) => ({
          ...prev,
          email: err.data?.email || loginForm.email,
          emailVerified: Boolean(err.data?.emailVerified),
          mobileVerified: Boolean(err.data?.mobileVerified),
        }));
        setTab('verify');
      }
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  async function handleRegister(e) {
    e.preventDefault();
    setError('');
    setSuccessMsg('');
    setLoading(true);
    try {
      const payload = {
        ...regForm,
        participantCode: regForm.participantCode.trim() || undefined,
      };
      const res = await apiFetch('/api/auth/register', {
        method: 'POST',
        body: payload,
      });
      setSuccessMsg(res.message);
      setVerifyForm({
        email: regForm.email.trim().toLowerCase(),
        mobileNumber: regForm.mobileNumber.trim(),
        emailCode: '',
        mobileCode: '',
        token: '',
        emailVerified: Boolean(res.participant?.emailVerified),
        mobileVerified: Boolean(res.participant?.mobileVerified),
      });
      setTab('verify');
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  async function handleVerifyEmail(e) {
    e.preventDefault();
    setError('');
    setSuccessMsg('');
    setLoading(true);
    try {
      const body = verifyForm.token
        ? { token: verifyForm.token }
        : { email: verifyForm.email, code: verifyForm.emailCode };
      const res = await apiFetch('/api/auth/verify-email', {
        method: 'POST',
        body,
      });
      setVerifyForm((prev) => ({
        ...prev,
        email: res.email || prev.email,
        emailVerified: true,
        mobileVerified: Boolean(res.mobileVerified),
        emailCode: '',
        token: '',
      }));
      setSuccessMsg(res.message);
      if (res.fullyVerified) {
        setLoginForm((prev) => ({ ...prev, email: res.email || verifyForm.email }));
        setTab('login');
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  async function handleVerifyMobile(e) {
    e.preventDefault();
    setError('');
    setSuccessMsg('');
    setLoading(true);
    try {
      const body = verifyForm.email
        ? { email: verifyForm.email, code: verifyForm.mobileCode }
        : { mobileNumber: verifyForm.mobileNumber, code: verifyForm.mobileCode };
      const res = await apiFetch('/api/auth/verify-mobile', {
        method: 'POST',
        body,
      });
      setVerifyForm((prev) => ({
        ...prev,
        email: res.email || prev.email,
        mobileVerified: true,
        emailVerified: Boolean(res.emailVerified),
        mobileCode: '',
      }));
      setSuccessMsg(res.message);
      if (res.fullyVerified) {
        setLoginForm((prev) => ({ ...prev, email: res.email || verifyForm.email }));
        setTab('login');
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  async function handleResendEmailOtp() {
    if (!verifyForm.email) {
      setError('Enter your registered college email address to resend the Email OTP.');
      return;
    }
    setError('');
    setLoading(true);
    try {
      const res = await apiFetch('/api/auth/resend-verification', {
        method: 'POST',
        body: { email: verifyForm.email },
      });
      setSuccessMsg(res.message);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  async function handleResendMobileOtp() {
    if (!verifyForm.email && !verifyForm.mobileNumber) {
      setError('Enter your registered email or mobile number to resend the Mobile OTP.');
      return;
    }
    setError('');
    setLoading(true);
    try {
      const res = await apiFetch('/api/auth/resend-mobile-otp', {
        method: 'POST',
        body: verifyForm.email
          ? { email: verifyForm.email }
          : { mobileNumber: verifyForm.mobileNumber },
      });
      setSuccessMsg(res.message);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="mx-auto grid max-w-6xl gap-8 px-4 py-8 sm:px-6 lg:grid-cols-12 lg:items-start lg:py-12">
      {/* Left Hero & Storyline */}
      <section className="space-y-6 lg:col-span-7">
        <div className="inline-flex items-center gap-2 rounded-full border border-cyan-400/30 bg-cyan-500/10 px-3.5 py-1.5 text-xs font-semibold tracking-wide text-cyan-300">
          <Sparkles className="h-3.5 w-3.5" />
          <span>AWS STUDENT CLUB • ONE-PERSON-ONE-REGISTRATION</span>
        </div>

        <h1 className="font-display text-3xl font-bold tracking-tight text-white sm:text-5xl">
          Decode the Cloud.{' '}
          <span className="bg-gradient-to-r from-cyan-300 via-blue-400 to-purple-400 bg-clip-text text-transparent">
            Claim the Digital Treasure.
          </span>
        </h1>

        <p className="max-w-2xl text-base leading-relaxed text-slate-300">
          You are a <strong className="text-cyan-300">Cloud Detective</strong>. A mysterious digital
          treasure is hidden inside the AWS cloud. Register once with verified email OTP, verified mobile
          OTP, and your college roll number before entering the arena.
        </p>

        <div className="grid gap-4 sm:grid-cols-3">
          <div className="glass-panel rounded-2xl p-4">
            <Compass className="mb-2 h-5 w-5 text-cyan-400" />
            <div className="font-display text-sm font-bold text-white">10 Cloud Levels</div>
            <p className="mt-1 text-xs text-slate-400">
              Strict sequence across EC2, S3, Lambda, IAM, VPC, RDS, CloudFront & Security.
            </p>
          </div>
          <div className="glass-panel rounded-2xl p-4">
            <Timer className="mb-2 h-5 w-5 text-blue-400" />
            <div className="font-display text-sm font-bold text-white">30s / Question</div>
            <p className="mt-1 text-xs text-slate-400">
              Server-enforced 30-second countdown timer. One answer selection per question.
            </p>
          </div>
          <div className="glass-panel rounded-2xl p-4">
            <Shield className="mb-2 h-5 w-5 text-purple-400" />
            <div className="font-display text-sm font-bold text-white">Verified Identity</div>
            <p className="mt-1 text-xs text-slate-400">
              Dual Email & Mobile OTP plus unique College + Roll Number verification.
            </p>
          </div>
        </div>

        <div className="glass-panel rounded-2xl p-5">
          <h2 className="font-display mb-3 text-sm font-bold tracking-wider text-cyan-300 uppercase">
            Cloud Detective Achievement Tiers
          </h2>
          <div className="grid grid-cols-2 gap-2.5 text-xs sm:grid-cols-4">
            <div className="rounded-xl border border-cyan-400/30 bg-cyan-500/10 p-2.5">
              <div className="font-mono-code font-bold text-cyan-300">90–100</div>
              <div className="mt-0.5 font-semibold text-white">Cloud Master</div>
            </div>
            <div className="rounded-xl border border-blue-400/30 bg-blue-500/10 p-2.5">
              <div className="font-mono-code font-bold text-blue-300">70–89</div>
              <div className="mt-0.5 font-semibold text-white">Cloud Explorer</div>
            </div>
            <div className="rounded-xl border border-purple-400/30 bg-purple-500/10 p-2.5">
              <div className="font-mono-code font-bold text-purple-300">50–69</div>
              <div className="mt-0.5 font-semibold text-white">Cloud Adventurer</div>
            </div>
            <div className="rounded-xl border border-slate-600/50 bg-slate-800/40 p-2.5">
              <div className="font-mono-code font-bold text-slate-300">&lt; 50</div>
              <div className="mt-0.5 font-semibold text-white">Cloud Beginner</div>
            </div>
          </div>
        </div>
      </section>

      {/* Right Authentication Card */}
      <section className="glass-card rounded-3xl p-6 sm:p-7 lg:col-span-5">
        <div className="mb-5 grid grid-cols-3 gap-1.5 rounded-2xl bg-slate-950/70 p-1">
          {[
            { id: 'login', label: 'Login', icon: KeyRound },
            { id: 'register', label: 'Register', icon: UserPlus },
            { id: 'verify', label: 'Verify OTP', icon: Mail },
          ].map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setTab(item.id);
                  setError('');
                }}
                className={`flex items-center justify-center gap-1.5 rounded-xl py-2 text-xs font-semibold transition ${
                  active
                    ? 'bg-gradient-to-r from-cyan-500 to-blue-600 text-white shadow-md'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>

        {error && (
          <div className="mb-4 flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-950/40 p-3 text-xs text-rose-200">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
            <span>{error}</span>
          </div>
        )}

        {successMsg && (
          <div className="mb-4 flex items-start gap-2 rounded-xl border border-emerald-500/40 bg-emerald-950/40 p-3 text-xs text-emerald-200">
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
            <span>{successMsg}</span>
          </div>
        )}

        {tab === 'login' && (
          <form onSubmit={handleLogin} className="space-y-4">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-300">College Email Address</label>
              <input
                type="email"
                required
                value={loginForm.email}
                onChange={(e) => setLoginForm({ ...loginForm, email: e.target.value })}
                placeholder="detective@college.edu"
                className="w-full rounded-xl border border-slate-700 bg-slate-900/80 px-3.5 py-2.5 text-sm text-white placeholder-slate-500 focus:border-cyan-400 focus:outline-none"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-300">Password</label>
              <input
                type="password"
                required
                value={loginForm.password}
                onChange={(e) => setLoginForm({ ...loginForm, password: e.target.value })}
                placeholder="Enter your password"
                className="w-full rounded-xl border border-slate-700 bg-slate-900/80 px-3.5 py-2.5 text-sm text-white placeholder-slate-500 focus:border-cyan-400 focus:outline-none"
              />
            </div>
            <button
              type="submit"
              disabled={loading}
              className="w-full rounded-xl bg-gradient-to-r from-cyan-500 via-blue-600 to-purple-600 py-3 text-sm font-semibold text-white shadow-lg transition hover:brightness-110 disabled:opacity-50"
            >
              {loading ? 'Authenticating...' : 'Sign In as Cloud Detective'}
            </button>
          </form>
        )}

        {tab === 'register' && (
          <form onSubmit={handleRegister} className="space-y-3">
            {settings && !settings.registrationOpen && (
              <div className="flex items-center gap-2 rounded-xl border border-amber-500/40 bg-amber-950/30 p-3 text-xs text-amber-200">
                <Lock className="h-4 w-4 shrink-0 text-amber-400" />
                <span>Registration is currently closed by the administrator.</span>
              </div>
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-300">Full Name</label>
                <input
                  type="text"
                  required
                  value={regForm.fullName}
                  onChange={(e) => setRegForm({ ...regForm, fullName: e.target.value })}
                  placeholder="Priya Nair"
                  className="w-full rounded-xl border border-slate-700 bg-slate-900/80 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-cyan-400 focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-300">Mobile Number (OTP)</label>
                <input
                  type="tel"
                  required
                  value={regForm.mobileNumber}
                  onChange={(e) => setRegForm({ ...regForm, mobileNumber: e.target.value })}
                  placeholder="+91 9876543210"
                  className="w-full rounded-xl border border-slate-700 bg-slate-900/80 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-cyan-400 focus:outline-none"
                />
              </div>
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-300">College Email Address (OTP)</label>
              <input
                type="email"
                required
                value={regForm.email}
                onChange={(e) => setRegForm({ ...regForm, email: e.target.value })}
                placeholder="priya@college.edu"
                className="w-full rounded-xl border border-slate-700 bg-slate-900/80 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-cyan-400 focus:outline-none"
              />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-300">College Name</label>
                <input
                  type="text"
                  required
                  value={regForm.collegeName}
                  onChange={(e) => setRegForm({ ...regForm, collegeName: e.target.value })}
                  placeholder="Institute of Cloud"
                  className="w-full rounded-xl border border-slate-700 bg-slate-900/80 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-cyan-400 focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-300">Department</label>
                <input
                  type="text"
                  required
                  value={regForm.department}
                  onChange={(e) => setRegForm({ ...regForm, department: e.target.value })}
                  placeholder="CSE / IT"
                  className="w-full rounded-xl border border-slate-700 bg-slate-900/80 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-cyan-400 focus:outline-none"
                />
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-3">
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-300">Year</label>
                <select
                  value={regForm.academicYear}
                  onChange={(e) => setRegForm({ ...regForm, academicYear: e.target.value })}
                  className="w-full rounded-xl border border-slate-700 bg-slate-900/80 px-2.5 py-2 text-sm text-white focus:border-cyan-400 focus:outline-none"
                >
                  <option value="1st Year">1st Year</option>
                  <option value="2nd Year">2nd Year</option>
                  <option value="3rd Year">3rd Year</option>
                  <option value="4th Year">4th Year</option>
                  <option value="PG / Other">PG / Other</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-300">College Roll No.</label>
                <input
                  type="text"
                  required
                  value={regForm.collegeRollNumber}
                  onChange={(e) => setRegForm({ ...regForm, collegeRollNumber: e.target.value })}
                  placeholder="22CSE042"
                  className="font-mono-code w-full rounded-xl border border-slate-700 bg-slate-900/80 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-cyan-400 focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-300">Participant ID (Opt.)</label>
                <input
                  type="text"
                  value={regForm.participantCode}
                  onChange={(e) => setRegForm({ ...regForm, participantCode: e.target.value })}
                  placeholder="AWS-2026-042"
                  className="font-mono-code w-full rounded-xl border border-slate-700 bg-slate-900/80 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-cyan-400 focus:outline-none"
                />
              </div>
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-300">Password (min 8 characters)</label>
              <input
                type="password"
                required
                minLength={8}
                value={regForm.password}
                onChange={(e) => setRegForm({ ...regForm, password: e.target.value })}
                placeholder="Create a strong password"
                className="w-full rounded-xl border border-slate-700 bg-slate-900/80 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-cyan-400 focus:outline-none"
              />
            </div>
            <button
              type="submit"
              disabled={loading || (settings && !settings.registrationOpen)}
              className="w-full rounded-xl bg-gradient-to-r from-cyan-500 via-blue-600 to-purple-600 py-3 text-sm font-semibold text-white shadow-lg transition hover:brightness-110 disabled:opacity-50"
            >
              {loading ? 'Registering & Issuing OTPs...' : 'Register Individual Account'}
            </button>
          </form>
        )}

        {tab === 'verify' && (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-2 rounded-xl border border-slate-800 bg-slate-950/60 p-2.5 text-xs">
              <div className="flex items-center gap-1.5">
                <Mail className="h-3.5 w-3.5 text-cyan-400" />
                <span className="text-slate-300">Email OTP:</span>
                <span
                  className={`font-bold ${
                    verifyForm.emailVerified ? 'text-emerald-300' : 'text-amber-300'
                  }`}
                >
                  {verifyForm.emailVerified ? 'Verified' : 'Pending'}
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <Phone className="h-3.5 w-3.5 text-purple-400" />
                <span className="text-slate-300">Mobile OTP:</span>
                <span
                  className={`font-bold ${
                    verifyForm.mobileVerified ? 'text-emerald-300' : 'text-amber-300'
                  }`}
                >
                  {verifyForm.mobileVerified ? 'Verified' : 'Pending'}
                </span>
              </div>
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-300">Registered College Email</label>
              <input
                type="email"
                value={verifyForm.email}
                onChange={(e) => setVerifyForm({ ...verifyForm, email: e.target.value, token: '' })}
                placeholder="priya@college.edu"
                className="w-full rounded-xl border border-slate-700 bg-slate-900/80 px-3.5 py-2 text-sm text-white placeholder-slate-500 focus:border-cyan-400 focus:outline-none"
              />
            </div>

            <form onSubmit={handleVerifyEmail} className="space-y-2.5 rounded-2xl border border-slate-800 bg-slate-900/40 p-3.5">
              <div className="flex items-center justify-between text-xs font-semibold text-cyan-300">
                <span>1. Email OTP Verification</span>
                <button
                  type="button"
                  onClick={handleResendEmailOtp}
                  disabled={loading || verifyForm.emailVerified}
                  className="text-[11px] text-slate-400 underline hover:text-white disabled:opacity-40"
                >
                  Resend Email OTP
                </button>
              </div>
              <div className="flex gap-2">
                <input
                  type="text"
                  maxLength={6}
                  disabled={verifyForm.emailVerified}
                  value={verifyForm.emailCode}
                  onChange={(e) => setVerifyForm({ ...verifyForm, emailCode: e.target.value, token: '' })}
                  placeholder="6-digit Email OTP"
                  className="font-mono-code w-full rounded-xl border border-slate-700 bg-slate-950/80 px-3 py-2 text-center text-sm tracking-[0.25em] text-cyan-300 placeholder-slate-600 focus:border-cyan-400 focus:outline-none disabled:opacity-50"
                />
                <button
                  type="submit"
                  disabled={loading || verifyForm.emailVerified}
                  className="shrink-0 rounded-xl bg-cyan-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-cyan-500 disabled:opacity-50"
                >
                  {verifyForm.emailVerified ? 'Done' : 'Verify'}
                </button>
              </div>
            </form>

            <form onSubmit={handleVerifyMobile} className="space-y-2.5 rounded-2xl border border-slate-800 bg-slate-900/40 p-3.5">
              <div className="flex items-center justify-between text-xs font-semibold text-purple-300">
                <span>2. Mobile OTP Verification</span>
                <button
                  type="button"
                  onClick={handleResendMobileOtp}
                  disabled={loading || verifyForm.mobileVerified}
                  className="text-[11px] text-slate-400 underline hover:text-white disabled:opacity-40"
                >
                  Resend Mobile OTP
                </button>
              </div>
              <div className="flex gap-2">
                <input
                  type="text"
                  maxLength={6}
                  disabled={verifyForm.mobileVerified}
                  value={verifyForm.mobileCode}
                  onChange={(e) => setVerifyForm({ ...verifyForm, mobileCode: e.target.value })}
                  placeholder="6-digit Mobile OTP"
                  className="font-mono-code w-full rounded-xl border border-slate-700 bg-slate-950/80 px-3 py-2 text-center text-sm tracking-[0.25em] text-purple-300 placeholder-slate-600 focus:border-purple-400 focus:outline-none disabled:opacity-50"
                />
                <button
                  type="submit"
                  disabled={loading || verifyForm.mobileVerified}
                  className="shrink-0 rounded-xl bg-purple-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-purple-500 disabled:opacity-50"
                >
                  {verifyForm.mobileVerified ? 'Done' : 'Verify'}
                </button>
              </div>
            </form>
          </div>
        )}
      </section>
    </main>
  );
}
