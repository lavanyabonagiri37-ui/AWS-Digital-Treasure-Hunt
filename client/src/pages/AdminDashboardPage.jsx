import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Activity,
  Archive,
  ArchiveRestore,
  Ban,
  BarChart3,
  Download,
  Edit3,
  FlaskConical,
  LogOut,
  Play,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  Save,
  Settings,
  ShieldAlert,
  Square,
  Trash2,
  Users,
} from 'lucide-react';
import { apiFetch } from '../api/client.js';

function toDatetimeLocalValue(epochMs) {
  if (!epochMs) return '';
  const d = new Date(epochMs);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fromDatetimeLocalValue(str) {
  if (!str) return null;
  const ms = new Date(str).getTime();
  return Number.isFinite(ms) ? ms : null;
}

const EMPTY_QUESTION = {
  category: 'AWS Cloud Fundamentals',
  difficulty: 'beginner',
  missionTitle: '',
  clueText: '',
  questionText: '',
  optionA: '',
  optionB: '',
  optionC: '',
  optionD: '',
  correctOption: 'A',
  explanation: '',
  isActive: true,
};

export default function AdminDashboardPage() {
  const navigate = useNavigate();
  const [admin, setAdmin] = useState(null);
  const [activeTab, setActiveTab] = useState('overview');
  const [loading, setLoading] = useState(true);
  const [banner, setBanner] = useState(null);

  const [overview, setOverview] = useState(null);
  const [participants, setParticipants] = useState([]);
  const [attempts, setAttempts] = useState([]);
  const [attemptFilter, setAttemptFilter] = useState('ALL');
  const [participantFilter, setParticipantFilter] = useState('ALL');
  const [securityFilter, setSecurityFilter] = useState('ALL');
  const [showStartConfirmModal, setShowStartConfirmModal] = useState(false);
  const [showEndConfirmModal, setShowEndConfirmModal] = useState(false);
  const [examActionLoading, setExamActionLoading] = useState(false);
  const [liveConnectedCount, setLiveConnectedCount] = useState(null);
  const [securityEvents, setSecurityEvents] = useState([]);
  const [duplicateDetections, setDuplicateDetections] = useState({
    blockedAttempts: [],
    suspiciousClusters: [],
    summary: {
      totalBlockedAttempts: 0,
      byConflictType: { email: 0, mobile: 0, collegeRoll: 0, participantCode: 0 },
      suspiciousClusterCount: 0,
      unverifiedPendingCount: 0,
    },
  });
  const [auditLogs, setAuditLogs] = useState([]);
  const [questions, setQuestions] = useState([]);
  const [categories, setCategories] = useState([]);
  const [settingsForm, setSettingsForm] = useState(null);

  const [editingQuestionId, setEditingQuestionId] = useState(null);
  const [questionForm, setQuestionForm] = useState(EMPTY_QUESTION);
  const [showQuestionModal, setShowQuestionModal] = useState(false);

  const loadAll = useCallback(async () => {
    try {
      const meRes = await apiFetch('/api/admin/me');
      setAdmin(meRes.admin);

      const [ov, part, att, sec, aud, qs, st, dup] = await Promise.all([
        apiFetch('/api/admin/overview'),
        apiFetch('/api/admin/participants'),
        apiFetch('/api/admin/attempts'),
        apiFetch('/api/admin/security-events'),
        apiFetch('/api/admin/audit-logs'),
        apiFetch('/api/admin/questions'),
        apiFetch('/api/admin/settings'),
        apiFetch('/api/admin/duplicate-detections'),
      ]);

      setOverview(ov);
      setParticipants(part.participants);
      setAttempts(att.attempts);
      setSecurityEvents(sec.events);
      setDuplicateDetections(dup);
      setAuditLogs(aud.logs);
      setQuestions(qs.questions);
      setCategories(qs.categories);
      setSettingsForm({
        ...st.settings,
        quizStartAtLocal: toDatetimeLocalValue(st.settings.quizStartAt),
        quizEndAtLocal: toDatetimeLocalValue(st.settings.quizEndAt),
      });
    } catch (err) {
      if (err.status === 401) {
        navigate('/admin/login', { replace: true });
        return;
      }
      if (err.name === 'TypeError') {
        setBanner({
          type: 'error',
          text: 'Unable to reach the backend API server. Verify the server is running and check /api/health.',
        });
      } else {
        setBanner({ type: 'error', text: err.message });
      }
    } finally {
      setLoading(false);
    }
  }, [navigate]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  // Live SSE updates for waiting-room presence and exam status
  useEffect(() => {
    if (!admin || typeof EventSource === 'undefined') return undefined;
    const es = new EventSource('/api/admin/events', { withCredentials: true });
    const onPresence = (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (typeof data.connectedWaitingCount === 'number') {
          setLiveConnectedCount(data.connectedWaitingCount);
        }
      } catch {
        // ignore
      }
    };
    const onExamChange = () => {
      loadAll();
    };
    es.addEventListener('exam_state', onPresence);
    es.addEventListener('presence_update', onPresence);
    es.addEventListener('exam_started', onExamChange);
    es.addEventListener('exam_ended', onExamChange);
    return () => es.close();
  }, [admin?.id, loadAll]);

  async function handleConfirmStartExam() {
    setExamActionLoading(true);
    try {
      const res = await apiFetch('/api/admin/exam/start', { method: 'POST' });
      setShowStartConfirmModal(false);
      setBanner({
        type: 'success',
        text: `Exam started! Official start signal sent to all participants (${res.provisionedCount} waiting room session(s) launched into Question 1).`,
      });
      await loadAll();
    } catch (err) {
      setBanner({ type: 'error', text: err.message });
    } finally {
      setExamActionLoading(false);
    }
  }

  async function handleConfirmEndExam() {
    setExamActionLoading(true);
    try {
      const res = await apiFetch('/api/admin/exam/end', {
        method: 'POST',
        body: { reason: 'Organizer ended the exam from Admin Dashboard' },
      });
      setShowEndConfirmModal(false);
      setBanner({
        type: 'success',
        text: `Exam ended. ${res.finalizedActiveCount} active attempt(s) finalized.`,
      });
      await loadAll();
    } catch (err) {
      setBanner({ type: 'error', text: err.message });
    } finally {
      setExamActionLoading(false);
    }
  }

  async function handlePrepareNewSession() {
    setExamActionLoading(true);
    try {
      const res = await apiFetch('/api/admin/exam/new-session', {
        method: 'POST',
        body: { reason: 'Organizer prepared new exam session from Admin Dashboard' },
      });
      setBanner({
        type: 'success',
        text: `Exam Session #${res.examSessionNumber} prepared and waiting for start.`,
      });
      await loadAll();
    } catch (err) {
      setBanner({ type: 'error', text: err.message });
    } finally {
      setExamActionLoading(false);
    }
  }

  async function handleAdminLogout() {
    await apiFetch('/api/admin/logout', { method: 'POST' });
    navigate('/admin/login', { replace: true });
  }

  async function handleAttemptAction(attemptId, action) {
    const label = action === 'disqualify' ? 'disqualification' : 'reset';
    const reason = window.prompt(`Enter audit reason for ${label} of Attempt #${attemptId}:`);
    if (!reason || reason.trim().length < 3) return;
    try {
      await apiFetch(`/api/admin/attempts/${attemptId}/${action}`, {
        method: 'POST',
        body: { reason: reason.trim() },
      });
      setBanner({ type: 'success', text: `Attempt #${attemptId} ${action}ed with audit record.` });
      await loadAll();
    } catch (err) {
      setBanner({ type: 'error', text: err.message });
    }
  }

  async function handleSaveSettings(e) {
    e.preventDefault();
    try {
      await apiFetch('/api/admin/settings', {
        method: 'PUT',
        body: {
          eventTitle: settingsForm.eventTitle,
          registrationOpen: Boolean(settingsForm.registrationOpen),
          quizEnabled: Boolean(settingsForm.quizEnabled),
          lateEntryPolicy: settingsForm.lateEntryPolicy || 'ALLOW',
          maxAttempts: Number(settingsForm.maxAttempts ?? 1),
          maxExamSessions: Number(settingsForm.maxExamSessions ?? 0),
          quizStartAt: fromDatetimeLocalValue(settingsForm.quizStartAtLocal),
          quizEndAt: fromDatetimeLocalValue(settingsForm.quizEndAtLocal),
          maxViolations: Number(settingsForm.maxViolations),
          questionDurationSeconds: Number(settingsForm.questionDurationSeconds),
          allowAnswerReview: Boolean(settingsForm.allowAnswerReview),
          requireEmailVerification: Boolean(settingsForm.requireEmailVerification),
        },
      });
      setBanner({ type: 'success', text: 'Quiz configuration saved.' });
      await loadAll();
    } catch (err) {
      setBanner({ type: 'error', text: err.message });
    }
  }

  function openNewQuestion() {
    setEditingQuestionId(null);
    setQuestionForm(EMPTY_QUESTION);
    setShowQuestionModal(true);
  }

  function openEditQuestion(q) {
    setEditingQuestionId(q.id);
    setQuestionForm({
      category: q.category,
      difficulty: q.difficulty,
      missionTitle: q.mission_title,
      clueText: q.clue_text,
      questionText: q.question_text,
      optionA: q.option_a,
      optionB: q.option_b,
      optionC: q.option_c,
      optionD: q.option_d,
      correctOption: q.correct_option,
      explanation: q.explanation,
      isActive: Boolean(q.is_active),
    });
    setShowQuestionModal(true);
  }

  async function handleSaveQuestion(e) {
    e.preventDefault();
    try {
      if (editingQuestionId) {
        await apiFetch(`/api/admin/questions/${editingQuestionId}`, {
          method: 'PUT',
          body: questionForm,
        });
        setBanner({ type: 'success', text: `Question #${editingQuestionId} updated.` });
      } else {
        await apiFetch('/api/admin/questions', {
          method: 'POST',
          body: questionForm,
        });
        setBanner({ type: 'success', text: 'New question added to pool.' });
      }
      setShowQuestionModal(false);
      await loadAll();
    } catch (err) {
      setBanner({ type: 'error', text: err.message });
    }
  }

  async function handleArchiveToggleQuestion(q) {
    const nextActive = !q.is_active;
    const msg = nextActive
      ? `Restore Question #${q.id} to the active quiz pool?`
      : `Archive Question #${q.id}? It will be hidden from new quizzes while keeping history.`;
    if (!window.confirm(msg)) return;
    try {
      await apiFetch(`/api/admin/questions/${q.id}/archive`, {
        method: 'POST',
        body: { isActive: nextActive },
      });
      setBanner({
        type: 'success',
        text: nextActive ? `Question #${q.id} restored to active pool.` : `Question #${q.id} archived.`,
      });
      await loadAll();
    } catch (err) {
      setBanner({ type: 'error', text: err.message });
    }
  }

  async function handleDeleteQuestion(id) {
    if (!window.confirm(`Permanently delete Question #${id}? This cannot be undone.`)) return;
    try {
      await apiFetch(`/api/admin/questions/${id}`, { method: 'DELETE' });
      setBanner({ type: 'success', text: `Question #${id} permanently deleted.` });
      await loadAll();
    } catch (err) {
      setBanner({ type: 'error', text: err.message });
    }
  }

  async function handleArchiveAllQuestions() {
    if (!window.confirm('Archive all active questions? They will be hidden from new quizzes while preserving attempt history.')) {
      return;
    }
    try {
      const res = await apiFetch('/api/admin/questions/archive-all', { method: 'POST' });
      setBanner({
        type: 'success',
        text: `Archived ${res.archivedCount} active question(s).`,
      });
      await loadAll();
    } catch (err) {
      setBanner({ type: 'error', text: err.message });
    }
  }

  async function handleDeleteAllQuestions() {
    if (!window.confirm('Permanently delete all unused questions? Questions referenced by existing attempts will not be deleted.')) {
      return;
    }
    try {
      const res = await apiFetch('/api/admin/questions', { method: 'DELETE' });
      setBanner({
        type: 'success',
        text:
          res.skippedUsedCount > 0
            ? `Deleted ${res.deletedCount} unused question(s). ${res.skippedUsedCount} question(s) used in existing attempts were kept (use Archive All to hide them).`
            : `Permanently deleted ${res.deletedCount} question(s).`,
      });
      await loadAll();
    } catch (err) {
      setBanner({ type: 'error', text: err.message });
    }
  }

  if (loading) {
    return (
      <main className="mx-auto max-w-6xl px-4 py-14 text-center text-slate-300">
        Loading AWS Digital Treasure Hunt Command Center...
      </main>
    );
  }

  const filteredAttempts = attempts.filter((a) => {
    if (attemptFilter === 'ALL') return true;
    if (attemptFilter === 'FLAGGED') return Boolean(a.is_flagged) || a.violation_count > 0;
    return a.status === attemptFilter;
  });

  const filteredSecurityEvents = securityEvents.filter((ev) => {
    if (securityFilter === 'ALL') return true;
    if (securityFilter === 'SCREENSHOT') {
      return ev.event_type === 'SCREENSHOT_ATTEMPT';
    }
    if (securityFilter === 'PRINT') {
      return (
        ev.event_type === 'PRINT_ATTEMPT' ||
        (ev.event_type === 'SCREENSHOT_ATTEMPT' && ev.details_json?.includes('PRINT_SHORTCUT'))
      );
    }
    if (securityFilter === 'GOOGLE_SCAN') {
      return ev.event_type === 'GOOGLE_SCAN_ATTEMPT' || ev.event_type === 'GOOGLE_SCANNER_BOT';
    }
    if (securityFilter === 'FOCUS') {
      return ['TAB_SWITCH', 'WINDOW_BLUR', 'CONCURRENT_TAB', 'CONCURRENT_SESSION'].includes(ev.event_type);
    }
    if (securityFilter === 'INCORRECT') {
      return ev.event_type === 'INCORRECT_ANSWER';
    }
    if (securityFilter === 'SHORTCUTS') {
      return [
        'COPY_ATTEMPT',
        'CUT_ATTEMPT',
        'PASTE_ATTEMPT',
        'CONTEXT_MENU',
        'SCREENSHOT_ATTEMPT',
        'PRINT_ATTEMPT',
        'DEVTOOLS_SHORTCUT',
      ].includes(ev.event_type);
    }
    return true;
  });

  function formatEventDetails(detailsJson) {
    if (!detailsJson) return null;
    try {
      const parsed = JSON.parse(detailsJson);
      if (!parsed || typeof parsed !== 'object') return null;
      const parts = [];
      if (parsed.signal) parts.push(`Signal: ${parsed.signal}`);
      if (parsed.scannerSignature) parts.push(`Scanner: ${parsed.scannerSignature}`);
      if (parsed.matchedPattern) parts.push(`Match: ${parsed.matchedPattern}`);
      if (parsed.innerWidthShrink) parts.push(`Viewport shrink: -${parsed.innerWidthShrink}px`);
      if (parsed.panelGapPx) parts.push(`Side panel gap: ${parsed.panelGapPx}px`);
      if (parsed.upgradedFrom) parts.push(`Upgraded from ${parsed.upgradedFrom}`);
      if (parsed.shortcut) parts.push(`Shortcut: ${parsed.shortcut}`);
      if (parsed.key) parts.push(`Key: ${parsed.key}`);
      if (parsed.questionNumber) parts.push(`Question #${parsed.questionNumber}`);
      if (parsed.examSessionNumber) parts.push(`Session #${parsed.examSessionNumber}`);
      if (parsed.terminatedAt) parts.push(`Closed: ${new Date(parsed.terminatedAt).toLocaleString()}`);
      if (parts.length === 0) return JSON.stringify(parsed);
      return parts.join(' • ');
    } catch {
      return null;
    }
  }

  const stats = overview?.stats || {};
  const examCounts = overview?.examCounts || {};
  const examStatus = overview?.settings?.examStatus || settingsForm?.examStatus || 'WAITING';
  const examSessionNumber = overview?.settings?.examSessionNumber || settingsForm?.examSessionNumber || 1;
  const maxExamSessions = overview?.settings?.maxExamSessions ?? settingsForm?.maxExamSessions ?? 0;
  const maxAttempts = overview?.settings?.maxAttempts ?? settingsForm?.maxAttempts ?? 1;
  const canStartAnotherSession = maxExamSessions === 0 || examSessionNumber < maxExamSessions;
  const liveWaitingCount = liveConnectedCount ?? examCounts.liveWaitingConnectedCount ?? 0;

  const filteredParticipants = participants.filter((p) => {
    if (participantFilter === 'ALL') return true;
    return p.exam_stage === participantFilter;
  });

  return (
    <main className="mx-auto max-w-7xl space-y-6 px-4 py-6 sm:px-6">
      {/* Top Bar */}
      <div className="glass-card flex flex-wrap items-center justify-between gap-4 rounded-3xl px-6 py-4">
        <div>
          <div className="text-xs font-semibold tracking-wider text-purple-300 uppercase">
            Administrator Command Center
          </div>
          <h1 className="font-display text-xl font-bold text-white">
            AWS Digital Treasure Hunt • Live Control
          </h1>
          <div className="text-xs text-slate-400">
            Signed in as <strong className="text-slate-200">{admin?.fullName}</strong> ({admin?.username})
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={() => navigate('/admin/practice')}
            className="inline-flex items-center gap-1.5 rounded-xl border border-purple-400/50 bg-purple-500/20 px-3.5 py-2 text-xs font-semibold text-purple-200 hover:bg-purple-500/30"
          >
            <FlaskConical className="h-3.5 w-3.5" />
            <span>Practice Exam</span>
          </button>
          <button
            type="button"
            onClick={loadAll}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900/80 px-3.5 py-2 text-xs font-medium text-slate-200 hover:border-cyan-400/50"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span>Refresh</span>
          </button>
          <a
            href="/api/admin/export/csv"
            className="inline-flex items-center gap-1.5 rounded-xl bg-gradient-to-r from-cyan-500 to-blue-600 px-3.5 py-2 text-xs font-semibold text-white shadow"
          >
            <Download className="h-3.5 w-3.5" />
            <span>Export CSV</span>
          </a>
          <button
            type="button"
            onClick={handleAdminLogout}
            className="inline-flex items-center gap-1.5 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2 text-xs font-medium text-rose-200 hover:bg-rose-500/20"
          >
            <LogOut className="h-3.5 w-3.5" />
            <span>Sign Out</span>
          </button>
        </div>
      </div>

      {banner && (
        <div
          className={`flex items-center justify-between rounded-2xl border px-4 py-3 text-xs ${
            banner.type === 'error'
              ? 'border-rose-500/50 bg-rose-950/50 text-rose-200'
              : 'border-emerald-500/50 bg-emerald-950/50 text-emerald-200'
          }`}
        >
          <span>{banner.text}</span>
          <button type="button" onClick={() => setBanner(null)} className="underline">
            Dismiss
          </button>
        </div>
      )}

      {/* Organizer Live Exam Control Bar */}
      <section className="glass-card rounded-3xl border-cyan-500/30 p-5 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="text-xs font-bold tracking-wider text-slate-300 uppercase">
                Live Exam Status:
              </span>
              <span className="rounded-lg border border-purple-400/35 bg-purple-500/15 px-2.5 py-0.5 text-xs font-bold text-purple-200">
                Session #{examSessionNumber}{maxExamSessions > 0 ? ` / ${maxExamSessions}` : ''}
              </span>
              <span className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-0.5 text-xs text-slate-300">
                Attempts: {maxAttempts === 0 ? 'Unlimited' : maxAttempts}
              </span>
              <span
                className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-bold uppercase ${
                  examStatus === 'RUNNING'
                    ? 'border border-emerald-400/45 bg-emerald-500/15 text-emerald-300'
                    : examStatus === 'ENDED'
                      ? 'border border-rose-400/45 bg-rose-500/15 text-rose-300'
                      : 'border border-amber-400/45 bg-amber-500/15 text-amber-200'
                }`}
              >
                <span
                  className={`h-2 w-2 rounded-full ${
                    examStatus === 'RUNNING'
                      ? 'animate-pulse bg-emerald-400'
                      : examStatus === 'ENDED'
                        ? 'bg-rose-400'
                        : 'animate-pulse bg-amber-400'
                  }`}
                />
                {examStatus}
              </span>
              {overview?.settings?.examStartedAt && (
                <span className="font-mono-code text-xs text-slate-400">
                  Started: {new Date(overview.settings.examStartedAt).toLocaleTimeString()}
                </span>
              )}
              {overview?.settings?.examEndedAt && (
                <span className="font-mono-code text-xs text-slate-400">
                  Ended: {new Date(overview.settings.examEndedAt).toLocaleTimeString()}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-4 text-xs text-slate-300">
              <span>
                Registered: <strong className="text-white">{examCounts.registeredCount ?? participants.length}</strong>
              </span>
              <span>
                Eligible: <strong className="text-cyan-300">{examCounts.eligibleCount ?? 0}</strong>
              </span>
              <span className="inline-flex items-center gap-1">
                <Radio className="h-3.5 w-3.5 text-emerald-400" />
                Waiting: <strong className="text-amber-300">{examCounts.waitingCount ?? 0}</strong> ({liveWaitingCount} live in room)
              </span>
              <span>
                Active: <strong className="text-emerald-300">{examCounts.activeCount ?? 0}</strong>
              </span>
              <span>
                Completed: <strong className="text-purple-300">{examCounts.completedCount ?? 0}</strong>
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {examStatus === 'WAITING' && (
              <button
                type="button"
                onClick={() => setShowStartConfirmModal(true)}
                className="inline-flex items-center gap-2 rounded-2xl bg-gradient-to-r from-emerald-500 to-cyan-600 px-6 py-3 text-sm font-bold text-slate-950 shadow-[0_0_24px_rgba(16,185,129,0.35)] transition hover:brightness-110"
              >
                <Play className="h-4 w-4 fill-current" />
                <span>Start Exam</span>
              </button>
            )}
            {examStatus === 'RUNNING' && (
              <button
                type="button"
                onClick={() => setShowEndConfirmModal(true)}
                className="inline-flex items-center gap-2 rounded-2xl bg-gradient-to-r from-rose-500 to-amber-600 px-5 py-3 text-sm font-bold text-white shadow-lg transition hover:brightness-110"
              >
                <Square className="h-4 w-4 fill-current" />
                <span>End Exam</span>
              </button>
            )}
            {examStatus === 'ENDED' && (
              canStartAnotherSession ? (
                <button
                  type="button"
                  disabled={examActionLoading}
                  onClick={handlePrepareNewSession}
                  className="inline-flex items-center gap-2 rounded-2xl border border-cyan-400/50 bg-cyan-500/15 px-5 py-3 text-xs font-bold text-cyan-200 hover:bg-cyan-500/25 disabled:opacity-50"
                >
                  <RotateCcw className="h-4 w-4" />
                  <span>Prepare Session #{examSessionNumber + 1}</span>
                </button>
              ) : (
                <span className="rounded-2xl border border-slate-700 bg-slate-900 px-4 py-2.5 text-xs font-semibold text-slate-400">
                  All {maxExamSessions} Session(s) Concluded
                </span>
              )
            )}
          </div>
        </div>
      </section>

      {/* Navigation Tabs */}
      <div className="flex flex-wrap gap-2">
        {[
          { id: 'overview', label: 'Overview & Stats', icon: BarChart3 },
          { id: 'attempts', label: `Attempts (${attempts.length})`, icon: Activity },
          { id: 'participants', label: `Participants (${participants.length})`, icon: Users },
          {
            id: 'duplicates',
            label: `Duplicate Detection (${duplicateDetections.summary?.totalBlockedAttempts || 0})`,
            icon: Ban,
          },
          { id: 'security', label: `Security Logs (${securityEvents.length})`, icon: ShieldAlert },
          { id: 'questions', label: `Question Bank (${questions.length})`, icon: Edit3 },
          { id: 'settings', label: 'Event Settings', icon: Settings },
        ].map((t) => {
          const Icon = t.icon;
          const active = activeTab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => setActiveTab(t.id)}
              className={`inline-flex items-center gap-2 rounded-2xl px-4 py-2.5 text-xs font-semibold transition ${
                active
                  ? 'bg-gradient-to-r from-cyan-500 to-purple-600 text-white shadow'
                  : 'glass-panel text-slate-300 hover:text-white'
              }`}
            >
              <Icon className="h-4 w-4" />
              <span>{t.label}</span>
            </button>
          );
        })}
      </div>

      {/* TAB: OVERVIEW */}
      {activeTab === 'overview' && (
        <div className="space-y-6">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {[
              { label: 'Registered / Verified', value: `${stats.total_participants || 0} / ${stats.verified_participants || 0}`, sub: 'Individual participants' },
              { label: 'Active Attempts Now', value: stats.active_attempts || 0, sub: `${stats.completed_attempts || 0} completed • ${stats.total_valid_attempts || 0} valid` },
              { label: 'Average Score', value: stats.avg_score !== null && stats.avg_score !== undefined ? `${stats.avg_score} / 100` : '—', sub: stats.avg_time_ms ? `Avg time ${(stats.avg_time_ms / 1000).toFixed(1)}s` : 'No completed runs yet' },
              { label: 'Security Flags / Events', value: `${stats.flagged_attempts || 0} flagged`, sub: `${stats.terminated_attempts || 0} terminated • ${stats.google_scan_events || 0} Google scans • ${stats.total_security_events || 0} events` },
            ].map((card) => (
              <div key={card.label} className="glass-panel rounded-2xl p-5">
                <div className="text-xs text-slate-400">{card.label}</div>
                <div className="font-display mt-1 text-2xl font-bold text-cyan-300">{card.value}</div>
                <div className="mt-1 text-xs text-slate-400">{card.sub}</div>
              </div>
            ))}
          </div>

          <div className="glass-card rounded-3xl p-6">
            <h2 className="font-display mb-4 text-sm font-bold tracking-wider text-cyan-300 uppercase">
              Category Performance Breakdown
            </h2>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
              {(overview?.categoryBreakdown || []).map((cat) => {
                const total = cat.total_answered || 0;
                const correct = cat.correct_count || 0;
                const pct = total > 0 ? Math.round((correct / total) * 100) : 0;
                return (
                  <div key={cat.category} className="rounded-2xl border border-slate-800 bg-slate-900/60 p-3.5">
                    <div className="text-xs font-semibold text-white">{cat.category}</div>
                    <div className="font-mono-code mt-1.5 text-lg font-bold text-cyan-300">{pct}%</div>
                    <div className="text-[11px] text-slate-400">
                      {correct} / {total} correct
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* TAB: ATTEMPTS */}
      {activeTab === 'attempts' && (
        <section className="glass-card rounded-3xl p-5 sm:p-6">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <h2 className="font-display text-base font-bold text-white">Quiz Attempts Monitor</h2>
            <div className="flex flex-wrap gap-1.5">
              {['ALL', 'IN_PROGRESS', 'COMPLETED', 'TERMINATED', 'DISQUALIFIED', 'FLAGGED'].map((f) => (
                <button
                  key={f}
                  type="button"
                  onClick={() => setAttemptFilter(f)}
                  className={`rounded-xl px-3 py-1 text-xs font-semibold ${
                    attemptFilter === f
                      ? 'bg-cyan-500 text-slate-950'
                      : 'border border-slate-700 bg-slate-900 text-slate-300'
                  }`}
                >
                  {f}
                </button>
              ))}
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full min-w-[780px] text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400 uppercase">
                  <th className="py-2.5 pr-3">Detective</th>
                  <th className="py-2.5 pr-3">Status</th>
                  <th className="py-2.5 pr-3">Progress</th>
                  <th className="py-2.5 pr-3">Score</th>
                  <th className="py-2.5 pr-3">Time</th>
                  <th className="py-2.5 pr-3">Violations</th>
                  <th className="py-2.5">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {filteredAttempts.map((a) => (
                  <tr key={a.id} className="hover:bg-slate-900/50">
                    <td className="py-3 pr-3">
                      <div className="font-semibold text-white">{a.full_name}</div>
                      <div className="font-mono-code text-[11px] text-cyan-400">
                        {a.participant_code} • Session #{a.exam_session_number || 1} • {a.email}
                      </div>
                    </td>
                    <td className="py-3 pr-3">
                      <span
                        className={`rounded-lg px-2 py-0.5 font-bold ${
                          a.status === 'COMPLETED'
                            ? 'bg-emerald-500/20 text-emerald-300'
                            : a.status === 'IN_PROGRESS'
                              ? 'bg-cyan-500/20 text-cyan-300'
                              : 'bg-rose-500/20 text-rose-300'
                        }`}
                      >
                        {a.status}
                      </span>
                      {!a.is_valid_slot && (
                        <span className="ml-1.5 rounded bg-slate-700 px-1.5 py-0.5 text-[10px] text-slate-300">
                          ARCHIVED
                        </span>
                      )}
                      {a.termination_reason && (
                        <div className="mt-1 text-[11px] text-rose-200/85">
                          Reason: {a.termination_reason} (Q{Math.min((a.current_question_index || 0) + 1, 10)})
                        </div>
                      )}
                    </td>
                    <td className="font-mono-code py-3 pr-3 text-slate-300">
                      {a.current_question_index}/10
                    </td>
                    <td className="font-mono-code py-3 pr-3 font-bold text-white">{a.score}/100</td>
                    <td className="font-mono-code py-3 pr-3 text-slate-300">
                      <div>{a.total_time_ms ? `${(a.total_time_ms / 1000).toFixed(1)}s` : 'Live'}</div>
                      {a.completed_at && (
                        <div className="text-[10px] text-slate-400">
                          {new Date(a.completed_at).toLocaleString()}
                        </div>
                      )}
                    </td>
                    <td className="py-3 pr-3">
                      <span
                        className={`font-mono-code font-bold ${
                          a.violation_count > 0 || a.is_flagged ? 'text-amber-300' : 'text-emerald-400'
                        }`}
                      >
                        {a.violation_count} {a.is_flagged ? '(FLAGGED)' : ''}
                      </span>
                    </td>
                    <td className="py-3">
                      <div className="flex items-center gap-2">
                        {a.status !== 'DISQUALIFIED' && (
                          <button
                            type="button"
                            onClick={() => handleAttemptAction(a.id, 'disqualify')}
                            className="inline-flex items-center gap-1 rounded-lg border border-rose-500/40 bg-rose-500/10 px-2.5 py-1 text-[11px] font-semibold text-rose-300 hover:bg-rose-500/20"
                          >
                            <Ban className="h-3 w-3" /> Disqualify
                          </button>
                        )}
                        {Boolean(a.is_valid_slot) && (
                          <button
                            type="button"
                            onClick={() => handleAttemptAction(a.id, 'reset')}
                            className="inline-flex items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-[11px] font-semibold text-amber-200 hover:bg-amber-500/20"
                          >
                            <RotateCcw className="h-3 w-3" /> Reset
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
                {filteredAttempts.length === 0 && (
                  <tr>
                    <td colSpan={7} className="py-6 text-center text-slate-400">
                      No attempts match the selected filter.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* TAB: PARTICIPANTS */}
      {activeTab === 'participants' && (
        <section className="glass-card rounded-3xl p-5 sm:p-6">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <h2 className="font-display text-base font-bold text-white">Participants & Live Exam Stages</h2>
            <div className="flex flex-wrap gap-1.5">
              {[
                { id: 'ALL', label: `All (${participants.length})` },
                { id: 'WAITING', label: `Waiting (${participants.filter((p) => p.exam_stage === 'WAITING').length})` },
                { id: 'ACTIVE', label: `Active (${participants.filter((p) => p.exam_stage === 'ACTIVE').length})` },
                { id: 'COMPLETED', label: `Completed (${participants.filter((p) => p.exam_stage === 'COMPLETED').length})` },
              ].map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setParticipantFilter(f.id)}
                  className={`rounded-xl px-3 py-1 text-xs font-semibold ${
                    participantFilter === f.id
                      ? 'bg-cyan-500 text-slate-950'
                      : 'border border-slate-700 bg-slate-900 text-slate-300'
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[920px] text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400 uppercase">
                  <th className="py-2.5 pr-3">ID</th>
                  <th className="py-2.5 pr-3">Name, Email & Mobile</th>
                  <th className="py-2.5 pr-3">College / Dept / Year / Roll No.</th>
                  <th className="py-2.5 pr-3">OTP Verification</th>
                  <th className="py-2.5 pr-3">Exam Stage / Attempt</th>
                  <th className="py-2.5">Score / Violations</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {filteredParticipants.map((p) => (
                  <tr key={p.id}>
                    <td className="font-mono-code py-3 pr-3 font-bold text-cyan-300">
                      {p.participant_code}
                    </td>
                    <td className="py-3 pr-3">
                      <div className="font-semibold text-white">{p.full_name}</div>
                      <div className="text-slate-400">{p.email}</div>
                      {p.masked_mobile && (
                        <div className="font-mono-code text-[11px] text-purple-300">
                          {p.masked_mobile}
                        </div>
                      )}
                    </td>
                    <td className="py-3 pr-3 text-slate-300">
                      <div className="font-medium text-white">{p.college_name}</div>
                      {(p.department || p.academic_year || p.college_roll_number) && (
                        <div className="text-[11px] text-slate-400">
                          {p.department || '—'} • {p.academic_year || '—'} • Roll:{' '}
                          <span className="font-mono-code text-cyan-300">
                            {p.college_roll_number || '—'}
                          </span>
                        </div>
                      )}
                    </td>
                    <td className="py-3 pr-3">
                      <div className="flex flex-wrap gap-1">
                        <span
                          className={`rounded px-2 py-0.5 text-[10px] font-semibold ${
                            p.email_verified
                              ? 'bg-emerald-500/20 text-emerald-300'
                              : 'bg-amber-500/20 text-amber-300'
                          }`}
                        >
                          Email: {p.email_verified ? 'Verified' : 'Pending'}
                        </span>
                        <span
                          className={`rounded px-2 py-0.5 text-[10px] font-semibold ${
                            p.mobile_verified
                              ? 'bg-emerald-500/20 text-emerald-300'
                              : 'bg-amber-500/20 text-amber-300'
                          }`}
                        >
                          Mobile: {p.mobile_verified ? 'Verified' : 'Pending'}
                        </span>
                      </div>
                    </td>
                    <td className="py-3 pr-3">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-slate-200">{p.attempt_status || p.exam_stage || 'WAITING'}</span>
                        {p.is_live_waiting && (
                          <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-bold text-emerald-300">
                            LIVE IN ROOM
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="font-mono-code py-3 text-slate-200">
                      {p.score !== null && p.score !== undefined ? `${p.score}/100` : '—'} •{' '}
                      {p.violation_count ?? 0} violations
                    </td>
                  </tr>
                ))}
                {filteredParticipants.length === 0 && (
                  <tr>
                    <td colSpan={6} className="py-6 text-center text-slate-400">
                      No participants in this stage.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* TAB: DUPLICATE REGISTRATION DETECTION */}
      {activeTab === 'duplicates' && (
        <div className="space-y-6">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
            {[
              {
                label: 'Blocked Duplicates',
                value: duplicateDetections.summary?.totalBlockedAttempts ?? 0,
                tone: 'text-rose-300',
              },
              {
                label: 'Duplicate Mobile Blocks',
                value: duplicateDetections.summary?.byConflictType?.mobile ?? 0,
                tone: 'text-amber-300',
              },
              {
                label: 'Duplicate Roll No. Blocks',
                value: duplicateDetections.summary?.byConflictType?.collegeRoll ?? 0,
                tone: 'text-purple-300',
              },
              {
                label: 'Suspicious Clusters',
                value: duplicateDetections.summary?.suspiciousClusterCount ?? 0,
                tone: 'text-cyan-300',
              },
              {
                label: 'Unverified Pending',
                value: duplicateDetections.summary?.unverifiedPendingCount ?? 0,
                tone: 'text-slate-200',
              },
            ].map((card) => (
              <div key={card.label} className="glass-panel rounded-2xl p-4">
                <div className="text-[11px] text-slate-400">{card.label}</div>
                <div className={`font-display mt-1 text-2xl font-bold ${card.tone}`}>
                  {card.value}
                </div>
              </div>
            ))}
          </div>

          {(duplicateDetections.suspiciousClusters || []).length > 0 && (
            <section className="glass-card rounded-3xl border-amber-500/35 p-5 sm:p-6">
              <h2 className="font-display mb-3 text-base font-bold text-amber-200">
                Suspicious Registration Clusters
              </h2>
              <div className="space-y-3 text-xs">
                {duplicateDetections.suspiciousClusters.map((cluster, idx) => (
                  <div
                    key={`${cluster.reason}-${idx}`}
                    className="rounded-2xl border border-amber-500/30 bg-amber-950/25 p-3.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-bold text-amber-200">{cluster.label}</span>
                      <span className="rounded bg-amber-500/20 px-2 py-0.5 text-[10px] font-bold text-amber-300">
                        {cluster.reason} • {cluster.count} accounts
                      </span>
                    </div>
                    <div className="mt-2 grid gap-2 sm:grid-cols-2">
                      {cluster.accounts.map((acc) => (
                        <div
                          key={acc.id}
                          className="rounded-xl border border-slate-800 bg-slate-900/70 p-2.5 text-[11px]"
                        >
                          <div className="font-semibold text-white">
                            {acc.fullName} ({acc.participantCode})
                          </div>
                          <div className="text-slate-400">
                            {acc.email} • {acc.maskedMobile || 'Legacy'}
                          </div>
                          <div className="text-slate-400">
                            {acc.collegeName} • Roll: {acc.collegeRollNumber || '—'}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          <section className="glass-card rounded-3xl p-5 sm:p-6">
            <h2 className="font-display mb-4 text-base font-bold text-white">
              Blocked Duplicate Registration Attempts
            </h2>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[860px] text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-800 text-slate-400 uppercase">
                    <th className="py-2.5 pr-3">Conflict Type</th>
                    <th className="py-2.5 pr-3">Attempted Identity</th>
                    <th className="py-2.5 pr-3">Attempted College & Roll</th>
                    <th className="py-2.5 pr-3">Matched Existing Account</th>
                    <th className="py-2.5">Timestamp / IP</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {(duplicateDetections.blockedAttempts || []).map((item) => (
                    <tr key={item.id}>
                      <td className="py-3 pr-3">
                        <span className="rounded-lg bg-rose-500/20 px-2 py-0.5 font-mono-code text-[11px] font-bold text-rose-300">
                          {item.conflictType}
                        </span>
                      </td>
                      <td className="py-3 pr-3">
                        <div className="font-semibold text-white">{item.attemptedFullName}</div>
                        <div className="text-slate-400">{item.attemptedEmail}</div>
                        {item.attemptedMaskedMobile && (
                          <div className="font-mono-code text-[11px] text-amber-300">
                            {item.attemptedMaskedMobile}
                          </div>
                        )}
                      </td>
                      <td className="py-3 pr-3 text-slate-300">
                        <div>{item.attemptedCollegeName}</div>
                        <div className="text-[11px] text-slate-400">
                          {item.attemptedDepartment || '—'} • {item.attemptedAcademicYear || '—'} • Roll:{' '}
                          <span className="font-mono-code text-cyan-300">
                            {item.attemptedRollNumber || '—'}
                          </span>
                        </div>
                      </td>
                      <td className="py-3 pr-3">
                        {item.matchedParticipantCode ? (
                          <div>
                            <div className="font-semibold text-cyan-300">
                              {item.matchedFullName} ({item.matchedParticipantCode})
                            </div>
                            <div className="text-[11px] text-slate-400">
                              {item.matchedEmail} • {item.matchedMaskedMobile || 'Legacy'}
                            </div>
                            {item.matchedRollNumber && (
                              <div className="text-[11px] text-slate-400">
                                {item.matchedCollegeName} • Roll: {item.matchedRollNumber}
                              </div>
                            )}
                          </div>
                        ) : (
                          <span className="text-slate-500">Constraint Violation</span>
                        )}
                      </td>
                      <td className="py-3 text-[11px] text-slate-400">
                        <div>{new Date(item.createdAt).toLocaleString()}</div>
                        <div className="font-mono-code text-slate-500">{item.ipAddress || '—'}</div>
                      </td>
                    </tr>
                  ))}
                  {(duplicateDetections.blockedAttempts || []).length === 0 && (
                    <tr>
                      <td colSpan={5} className="py-6 text-center text-slate-400">
                        No duplicate registration attempts detected.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}

      {/* TAB: SECURITY LOGS */}
      {activeTab === 'security' && (
        <div className="space-y-6">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {[
              {
                label: 'Screenshot Attempts',
                value: stats.screenshot_events ?? securityEvents.filter((e) => e.event_type === 'SCREENSHOT_ATTEMPT').length,
                tone: 'text-rose-300',
              },
              {
                label: 'Print Attempts',
                value: stats.print_events ?? securityEvents.filter((e) => e.event_type === 'PRINT_ATTEMPT' || (e.event_type === 'SCREENSHOT_ATTEMPT' && e.details_json?.includes('PRINT_SHORTCUT'))).length,
                tone: 'text-amber-300',
              },
              {
                label: 'Tab-Switch Violations',
                value: stats.tab_switch_events ?? securityEvents.filter((e) => e.event_type === 'TAB_SWITCH').length,
                tone: 'text-orange-300',
              },
              {
                label: 'Total Security Violations',
                value: stats.total_violations ?? securityEvents.filter((e) => e.counts_as_violation).length,
                tone: 'text-cyan-300',
              },
            ].map((m) => (
              <div key={m.label} className="glass-panel rounded-2xl p-4">
                <div className="text-xs text-slate-400">{m.label}</div>
                <div className={`font-display mt-1 text-2xl font-bold ${m.tone}`}>{m.value}</div>
              </div>
            ))}
          </div>

          <div className="grid gap-6 lg:grid-cols-2">
            <section className="glass-card rounded-3xl p-5 sm:p-6">
              <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-display text-base font-bold text-white">
                  Security & Anti-Cheat Event Log
                </h2>
                <div className="flex flex-wrap gap-1.5">
                  {[
                    { id: 'ALL', label: 'All' },
                    {
                      id: 'SCREENSHOT',
                      label: `Screenshot Attempts (${securityEvents.filter((e) => e.event_type === 'SCREENSHOT_ATTEMPT').length})`,
                    },
                    {
                      id: 'PRINT',
                      label: `Print (${securityEvents.filter((e) => e.event_type === 'PRINT_ATTEMPT' || (e.event_type === 'SCREENSHOT_ATTEMPT' && e.details_json?.includes('PRINT_SHORTCUT'))).length})`,
                    },
                    {
                      id: 'GOOGLE_SCAN',
                      label: `Google Scans (${securityEvents.filter((e) => e.event_type === 'GOOGLE_SCAN_ATTEMPT' || e.event_type === 'GOOGLE_SCANNER_BOT').length})`,
                    },
                    { id: 'FOCUS', label: 'Tab / Focus' },
                    { id: 'INCORRECT', label: 'Incorrect Answers' },
                  ].map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => setSecurityFilter(f.id)}
                      className={`rounded-xl px-2.5 py-1 text-[11px] font-semibold ${
                        securityFilter === f.id
                          ? 'bg-cyan-500 text-slate-950'
                          : 'border border-slate-700 bg-slate-900 text-slate-300'
                      }`}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="max-h-[480px] space-y-2.5 overflow-y-auto pr-1 text-xs">
                {filteredSecurityEvents.map((ev) => {
                  const isHighRisk =
                    ev.event_type === 'GOOGLE_SCAN_ATTEMPT' ||
                    ev.event_type === 'GOOGLE_SCANNER_BOT' ||
                    ev.event_type === 'SCREENSHOT_ATTEMPT' ||
                    ev.event_type === 'TAB_SWITCH';
                  const detailSummary = formatEventDetails(ev.details_json);
                  return (
                    <div
                      key={ev.id}
                      className={`rounded-xl border p-3 ${
                        isHighRisk
                          ? 'border-rose-500/45 bg-rose-950/25'
                          : 'border-slate-800 bg-slate-900/65'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`font-mono-code font-bold ${
                              isHighRisk ? 'text-rose-300' : 'text-amber-300'
                            }`}
                          >
                            {ev.event_type}
                          </span>
                          <span className="rounded bg-purple-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-purple-200">
                            Session #{ev.exam_session_number || 1}
                          </span>
                          {(ev.event_type === 'GOOGLE_SCAN_ATTEMPT' || ev.event_type === 'GOOGLE_SCANNER_BOT') && (
                            <span className="rounded bg-rose-500/25 px-1.5 py-0.5 text-[10px] font-bold text-rose-200">
                              SCAN DETECTED
                            </span>
                          )}
                          {ev.event_type === 'SCREENSHOT_ATTEMPT' && (
                            <span className="rounded bg-rose-500/25 px-1.5 py-0.5 text-[10px] font-bold text-rose-200">
                              SCREENSHOT
                            </span>
                          )}
                        </div>
                        <span className="text-[11px] text-slate-400">
                          {new Date(ev.created_at).toLocaleString()}
                        </span>
                      </div>
                      <div className="mt-1 text-slate-300">
                        {ev.full_name || 'Unknown'} ({ev.participant_code || 'N/A'}) • Severity:{' '}
                        <strong>{ev.severity}</strong>{' '}
                        {ev.counts_as_violation ? '• +1 Violation' : '• Audit Logged'}
                      </div>
                      {ev.termination_reason && (
                        <div className="mt-1 text-[11px] text-rose-200/90">
                          Termination Reason: <strong>{ev.termination_reason}</strong>
                        </div>
                      )}
                      {detailSummary && (
                        <div className="font-mono-code mt-1 text-[11px] text-cyan-300/90">
                          {detailSummary}
                        </div>
                      )}
                    </div>
                  );
                })}
                {filteredSecurityEvents.length === 0 && (
                  <p className="text-slate-400">No security events match this filter.</p>
                )}
              </div>
            </section>

            <section className="glass-card rounded-3xl p-5 sm:p-6">
              <h2 className="font-display mb-4 text-base font-bold text-white">
                Administrator Audit Trail
              </h2>
              <div className="max-h-[480px] space-y-2.5 overflow-y-auto pr-1 text-xs">
                {auditLogs.map((al) => (
                  <div
                    key={al.id}
                    className="rounded-xl border border-slate-800 bg-slate-900/65 p-3"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono-code font-bold text-purple-300">{al.action}</span>
                      <span className="text-[11px] text-slate-400">
                        {new Date(al.created_at).toLocaleString()}
                      </span>
                    </div>
                    <div className="mt-1 text-slate-300">
                      By {al.admin_username} • Target: {al.target_type} #{al.target_id || '—'}
                    </div>
                    {al.reason && <div className="mt-0.5 text-slate-400">Reason: {al.reason}</div>}
                  </div>
                ))}
              </div>
            </section>
          </div>
        </div>
      )}

      {/* TAB: QUESTION BANK */}
      {activeTab === 'questions' && (
        <section className="glass-card rounded-3xl p-5 sm:p-6">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-display text-base font-bold text-white">
                Dynamic AWS Question Bank
              </h2>
              <p className="text-xs text-slate-400">
                Add, edit, activate, or archive questions without modifying source code.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleArchiveAllQuestions}
                className="inline-flex items-center gap-1.5 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3.5 py-2 text-xs font-semibold text-amber-200 hover:bg-amber-500/20"
              >
                <Archive className="h-3.5 w-3.5" /> Archive All
              </button>
              <button
                type="button"
                onClick={handleDeleteAllQuestions}
                className="inline-flex items-center gap-1.5 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2 text-xs font-semibold text-rose-200 hover:bg-rose-500/20"
              >
                <Trash2 className="h-3.5 w-3.5" /> Delete All
              </button>
              <button
                type="button"
                onClick={openNewQuestion}
                className="inline-flex items-center gap-1.5 rounded-xl bg-gradient-to-r from-cyan-500 to-blue-600 px-4 py-2 text-xs font-semibold text-white"
              >
                <Plus className="h-4 w-4" /> Create Question
              </button>
            </div>
          </div>

          <div className="space-y-3">
            {questions.map((q) => (
              <div
                key={q.id}
                className="flex flex-wrap items-start justify-between gap-4 rounded-2xl border border-slate-800 bg-slate-900/65 p-4"
              >
                <div className="max-w-3xl space-y-1">
                  <div className="flex flex-wrap items-center gap-2 text-[11px]">
                    <span className="font-mono-code rounded bg-cyan-500/15 px-2 py-0.5 font-bold text-cyan-300">
                      #{q.id} • {q.category}
                    </span>
                    <span className="rounded bg-purple-500/20 px-2 py-0.5 text-purple-200">
                      {q.difficulty}
                    </span>
                    <span
                      className={`rounded px-2 py-0.5 font-semibold ${
                        q.is_active ? 'bg-emerald-500/20 text-emerald-300' : 'bg-slate-700 text-slate-300'
                      }`}
                    >
                      {q.is_active ? 'ACTIVE' : 'ARCHIVED'}
                    </span>
                  </div>
                  <div className="text-sm font-semibold text-white">{q.question_text}</div>
                  <div className="text-xs text-slate-400">
                    Correct Option: <strong className="text-emerald-300">{q.correct_option}</strong> •
                    Mission: {q.mission_title}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => openEditQuestion(q)}
                    className="inline-flex items-center gap-1 rounded-xl border border-slate-700 px-3 py-1.5 text-xs text-slate-200 hover:border-cyan-400"
                  >
                    <Edit3 className="h-3.5 w-3.5" /> Edit
                  </button>
                  <button
                    type="button"
                    onClick={() => handleArchiveToggleQuestion(q)}
                    className="inline-flex items-center gap-1 rounded-xl border border-amber-500/40 px-3 py-1.5 text-xs text-amber-200 hover:bg-amber-500/15"
                  >
                    {q.is_active ? (
                      <>
                        <Archive className="h-3.5 w-3.5" /> Archive
                      </>
                    ) : (
                      <>
                        <ArchiveRestore className="h-3.5 w-3.5" /> Restore
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDeleteQuestion(q.id)}
                    className="inline-flex items-center gap-1 rounded-xl border border-rose-500/40 px-3 py-1.5 text-xs text-rose-300 hover:bg-rose-500/15"
                  >
                    <Trash2 className="h-3.5 w-3.5" /> Delete
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* TAB: SETTINGS */}
      {activeTab === 'settings' && settingsForm && (
        <form onSubmit={handleSaveSettings} className="glass-card max-w-3xl space-y-5 rounded-3xl p-6">
          <h2 className="font-display text-base font-bold text-white">Event & Security Configuration</h2>

          <div className="grid gap-4 sm:grid-cols-2">
            <label className="flex items-center justify-between rounded-2xl border border-slate-800 bg-slate-900/60 p-4 text-xs">
              <span className="font-semibold text-white">Participant Registration Open</span>
              <input
                type="checkbox"
                checked={settingsForm.registrationOpen}
                onChange={(e) => setSettingsForm({ ...settingsForm, registrationOpen: e.target.checked })}
                className="h-4 w-4 accent-cyan-400"
              />
            </label>
            <label className="flex items-center justify-between rounded-2xl border border-slate-800 bg-slate-900/60 p-4 text-xs">
              <span className="font-semibold text-white">Quiz Arena Enabled</span>
              <input
                type="checkbox"
                checked={settingsForm.quizEnabled}
                onChange={(e) => setSettingsForm({ ...settingsForm, quizEnabled: e.target.checked })}
                className="h-4 w-4 accent-cyan-400"
              />
            </label>
            <label className="flex items-center justify-between rounded-2xl border border-slate-800 bg-slate-900/60 p-4 text-xs">
              <span className="font-semibold text-white">Allow Answer Review After Finish</span>
              <input
                type="checkbox"
                checked={settingsForm.allowAnswerReview}
                onChange={(e) => setSettingsForm({ ...settingsForm, allowAnswerReview: e.target.checked })}
                className="h-4 w-4 accent-cyan-400"
              />
            </label>
            <label className="flex items-center justify-between rounded-2xl border border-slate-800 bg-slate-900/60 p-4 text-xs">
              <span className="font-semibold text-white">Require Email Verification</span>
              <input
                type="checkbox"
                checked={settingsForm.requireEmailVerification}
                onChange={(e) =>
                  setSettingsForm({ ...settingsForm, requireEmailVerification: e.target.checked })
                }
                className="h-4 w-4 accent-cyan-400"
              />
            </label>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs text-slate-300">Late-Entry Policy (After Start Exam)</label>
              <select
                value={settingsForm.lateEntryPolicy || 'ALLOW'}
                onChange={(e) => setSettingsForm({ ...settingsForm, lateEntryPolicy: e.target.value })}
                className="w-full rounded-xl border border-slate-700 bg-slate-900/80 px-3 py-2 text-sm text-white"
              >
                <option value="ALLOW">Allow eligible latecomers to start</option>
                <option value="BLOCK">Block participants who joined after start</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-300">
                Max Attempts Per Participant (0 = Unlimited)
              </label>
              <input
                type="number"
                min={0}
                max={50}
                value={settingsForm.maxAttempts ?? 1}
                onChange={(e) => setSettingsForm({ ...settingsForm, maxAttempts: e.target.value })}
                className="w-full rounded-xl border border-slate-700 bg-slate-900/80 px-3 py-2 text-sm text-white"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-300">
                Max Exam Sessions Permitted (0 = Unlimited)
              </label>
              <input
                type="number"
                min={0}
                max={50}
                value={settingsForm.maxExamSessions ?? 0}
                onChange={(e) => setSettingsForm({ ...settingsForm, maxExamSessions: e.target.value })}
                className="w-full rounded-xl border border-slate-700 bg-slate-900/80 px-3 py-2 text-sm text-white"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-300">Max Violations Before Termination</label>
              <input
                type="number"
                min={1}
                max={20}
                value={settingsForm.maxViolations}
                onChange={(e) => setSettingsForm({ ...settingsForm, maxViolations: e.target.value })}
                className="w-full rounded-xl border border-slate-700 bg-slate-900/80 px-3 py-2 text-sm text-white"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-300">Seconds Per Question (Default 30s)</label>
              <input
                type="number"
                min={10}
                max={120}
                value={settingsForm.questionDurationSeconds}
                onChange={(e) =>
                  setSettingsForm({ ...settingsForm, questionDurationSeconds: e.target.value })
                }
                className="w-full rounded-xl border border-slate-700 bg-slate-900/80 px-3 py-2 text-sm text-white"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-300">Quiz Start Window (Optional)</label>
              <input
                type="datetime-local"
                value={settingsForm.quizStartAtLocal}
                onChange={(e) => setSettingsForm({ ...settingsForm, quizStartAtLocal: e.target.value })}
                className="w-full rounded-xl border border-slate-700 bg-slate-900/80 px-3 py-2 text-sm text-white"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-300">Quiz End Window (Optional)</label>
              <input
                type="datetime-local"
                value={settingsForm.quizEndAtLocal}
                onChange={(e) => setSettingsForm({ ...settingsForm, quizEndAtLocal: e.target.value })}
                className="w-full rounded-xl border border-slate-700 bg-slate-900/80 px-3 py-2 text-sm text-white"
              />
            </div>
          </div>

          <button
            type="submit"
            className="inline-flex items-center gap-2 rounded-xl bg-gradient-to-r from-cyan-500 to-blue-600 px-5 py-2.5 text-sm font-semibold text-white"
          >
            <Save className="h-4 w-4" /> Save Configuration
          </button>
        </form>
      )}

      {/* Start Exam Confirmation Modal */}
      {showStartConfirmModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="glass-card w-full max-w-md space-y-4 rounded-3xl border-emerald-500/40 p-6">
            <h3 className="font-display text-lg font-bold text-white">Confirm Official Exam Start</h3>
            <p className="text-sm leading-relaxed text-slate-200">
              Are you sure you want to start the AWS Digital Treasure Hunt for all eligible participants?
            </p>
            <div className="grid grid-cols-2 gap-3 rounded-2xl border border-slate-800 bg-slate-900/70 p-4 text-xs">
              <div>
                <div className="text-slate-400">Registered Participants</div>
                <div className="font-display mt-0.5 text-xl font-bold text-white">
                  {examCounts.registeredCount ?? participants.length}
                </div>
              </div>
              <div>
                <div className="text-slate-400">Eligible Participants</div>
                <div className="font-display mt-0.5 text-xl font-bold text-cyan-300">
                  {examCounts.eligibleCount ?? 0}
                </div>
              </div>
            </div>
            <div className="text-xs text-slate-400">
              Live in Waiting Room right now: <strong className="text-emerald-300">{liveWaitingCount}</strong>.
              Clicking OK immediately launches Question 1 and starts the synchronized 30-second server timer.
            </div>
            <div className="flex justify-end gap-2.5 pt-2">
              <button
                type="button"
                disabled={examActionLoading}
                onClick={() => setShowStartConfirmModal(false)}
                className="rounded-xl border border-slate-700 px-4 py-2 text-xs font-semibold text-slate-300 hover:text-white"
              >
                CANCEL
              </button>
              <button
                type="button"
                disabled={examActionLoading}
                onClick={handleConfirmStartExam}
                className="rounded-xl bg-gradient-to-r from-emerald-500 to-cyan-600 px-5 py-2 text-xs font-bold text-slate-950 hover:brightness-110 disabled:opacity-50"
              >
                {examActionLoading ? 'STARTING...' : 'OK, START EXAM'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* End Exam Confirmation Modal */}
      {showEndConfirmModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="glass-card w-full max-w-md space-y-4 rounded-3xl border-rose-500/40 p-6">
            <h3 className="font-display text-lg font-bold text-white">End Active Exam?</h3>
            <p className="text-sm leading-relaxed text-slate-200">
              Are you sure you want to end the exam now? All currently active attempts ({examCounts.activeCount ?? 0})
              will be finalized immediately and no further answers will be accepted.
            </p>
            <div className="flex justify-end gap-2.5 pt-2">
              <button
                type="button"
                disabled={examActionLoading}
                onClick={() => setShowEndConfirmModal(false)}
                className="rounded-xl border border-slate-700 px-4 py-2 text-xs font-semibold text-slate-300 hover:text-white"
              >
                CANCEL
              </button>
              <button
                type="button"
                disabled={examActionLoading}
                onClick={handleConfirmEndExam}
                className="rounded-xl bg-gradient-to-r from-rose-500 to-amber-600 px-5 py-2 text-xs font-bold text-white hover:brightness-110 disabled:opacity-50"
              >
                {examActionLoading ? 'ENDING...' : 'OK, END EXAM'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Question Add/Edit Modal */}
      {showQuestionModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <form
            onSubmit={handleSaveQuestion}
            className="glass-card max-h-[90vh] w-full max-w-2xl space-y-3 overflow-y-auto rounded-3xl p-6"
          >
            <h3 className="font-display text-lg font-bold text-white">
              {editingQuestionId ? `Edit Question #${editingQuestionId}` : 'Add New Question'}
            </h3>

            <div className="grid gap-3 sm:grid-cols-3">
              <div>
                <label className="mb-1 block text-xs text-slate-300">AWS Category</label>
                <select
                  value={questionForm.category}
                  onChange={(e) => setQuestionForm({ ...questionForm, category: e.target.value })}
                  className="w-full rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white"
                >
                  {categories.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-300">Difficulty</label>
                <select
                  value={questionForm.difficulty}
                  onChange={(e) => setQuestionForm({ ...questionForm, difficulty: e.target.value })}
                  className="w-full rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white"
                >
                  <option value="beginner">Beginner</option>
                  <option value="intermediate">Intermediate</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-300">Correct Option</label>
                <select
                  value={questionForm.correctOption}
                  onChange={(e) => setQuestionForm({ ...questionForm, correctOption: e.target.value })}
                  className="w-full rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white"
                >
                  <option value="A">Option A</option>
                  <option value="B">Option B</option>
                  <option value="C">Option C</option>
                  <option value="D">Option D</option>
                </select>
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <input
                required
                placeholder="Mission Title (e.g. Object Vault Seal)"
                value={questionForm.missionTitle}
                onChange={(e) => setQuestionForm({ ...questionForm, missionTitle: e.target.value })}
                className="rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white"
              />
              <input
                required
                placeholder="Clue Prompt (without giving away answer)"
                value={questionForm.clueText}
                onChange={(e) => setQuestionForm({ ...questionForm, clueText: e.target.value })}
                className="rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white"
              />
            </div>

            <textarea
              required
              rows={2}
              placeholder="Question text..."
              value={questionForm.questionText}
              onChange={(e) => setQuestionForm({ ...questionForm, questionText: e.target.value })}
              className="w-full rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white"
            />

            <div className="grid gap-2.5 sm:grid-cols-2">
              {['A', 'B', 'C', 'D'].map((opt) => (
                <input
                  key={opt}
                  required
                  placeholder={`Option ${opt}`}
                  value={questionForm[`option${opt}`]}
                  onChange={(e) =>
                    setQuestionForm({ ...questionForm, [`option${opt}`]: e.target.value })
                  }
                  className="rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white"
                />
              ))}
            </div>

            <textarea
              required
              rows={2}
              placeholder="Educational explanation (shown only after completion if review enabled)..."
              value={questionForm.explanation}
              onChange={(e) => setQuestionForm({ ...questionForm, explanation: e.target.value })}
              className="w-full rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white"
            />

            <label className="flex items-center gap-2 text-xs text-slate-300">
              <input
                type="checkbox"
                checked={questionForm.isActive}
                onChange={(e) => setQuestionForm({ ...questionForm, isActive: e.target.checked })}
                className="h-4 w-4 accent-cyan-400"
              />
              <span>Active in question pool</span>
            </label>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowQuestionModal(false)}
                className="rounded-xl border border-slate-700 px-4 py-2 text-xs text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="rounded-xl bg-gradient-to-r from-cyan-500 to-blue-600 px-5 py-2 text-xs font-semibold text-white"
              >
                Save Question
              </button>
            </div>
          </form>
        </div>
      )}
    </main>
  );
}
