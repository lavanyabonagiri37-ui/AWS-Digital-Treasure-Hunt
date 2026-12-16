import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowRight,
  Clock,
  Compass,
  Eye,
  Lock,
  Play,
  Radio,
  ShieldAlert,
  Timer,
  Trophy,
} from 'lucide-react';
import { apiFetch } from '../api/client.js';

export default function InstructionsPage({ participant, attemptSummary, onAuthChange }) {
  const navigate = useNavigate();
  const [info, setInfo] = useState(null);
  const [error, setError] = useState('');
  const [starting, setStarting] = useState(false);
  const [liveConnected, setLiveConnected] = useState(false);
  const [lateEntryBlocked, setLateEntryBlocked] = useState(false);

  const enteringExamRef = useRef(false);

  const examSessionNumber = info?.settings?.examSessionNumber || 1;
  const maxAttempts = info?.settings?.maxAttempts ?? 1;
  const usedAttemptsInSession =
    attemptSummary && attemptSummary.examSessionNumber === examSessionNumber
      ? (attemptSummary.usedAttemptsInSession ?? 1)
      : 0;
  const isTerminatedOrDisqualified =
    attemptSummary &&
    attemptSummary.examSessionNumber === examSessionNumber &&
    ['TERMINATED', 'DISQUALIFIED'].includes(attemptSummary.status);
  const attemptsExhausted =
    isTerminatedOrDisqualified ||
    (attemptSummary?.status === 'COMPLETED' &&
      attemptSummary.examSessionNumber === examSessionNumber &&
      maxAttempts > 0 &&
      usedAttemptsInSession >= maxAttempts);
  const canStartAnotherAttempt =
    attemptSummary?.status === 'COMPLETED' &&
    !attemptsExhausted;
  const isCompleted = attemptsExhausted;
  const isInProgress = attemptSummary?.status === 'IN_PROGRESS';

  const enterActiveExam = useCallback(async () => {
    if (enteringExamRef.current || isCompleted) return;
    enteringExamRef.current = true;
    setError('');
    setStarting(true);
    try {
      await apiFetch('/api/quiz/start', {
        method: 'POST',
        includeTabId: true,
      });
      navigate('/quiz', { replace: true });
    } catch (err) {
      if (err.code === 'LATE_ENTRY_BLOCKED') {
        setLateEntryBlocked(true);
      }
      setError(err.message);
      enteringExamRef.current = false;
    } finally {
      setStarting(false);
    }
  }, [isCompleted, navigate]);

  const loadInstructions = useCallback(async () => {
    try {
      const data = await apiFetch('/api/quiz/instructions');
      setInfo(data);
      return data;
    } catch (err) {
      setError(err.message);
      return null;
    }
  }, []);

  useEffect(() => {
    if (!participant) {
      navigate('/', { replace: true });
      return;
    }
    (async () => {
      const data = await loadInstructions();
      await onAuthChange?.();
      if (
        data?.examStatus === 'RUNNING' &&
        !isCompleted &&
        data?.settings?.quizEnabled !== false &&
        data?.activeQuestionPoolCount > 0
      ) {
        enterActiveExam();
      }
    })();
  }, [participant?.id]);

  // Real-time Server-Sent Events (SSE) subscription for Waiting Room -> Question 1 auto-launch
  useEffect(() => {
    if (!participant || isCompleted) return undefined;

    let es = null;
    if (typeof EventSource !== 'undefined') {
      es = new EventSource('/api/quiz/events', { withCredentials: true });

      es.onopen = () => setLiveConnected(true);
      es.onerror = () => setLiveConnected(false);

      const handleStatePayload = (rawEvent) => {
        try {
          const payload = JSON.parse(rawEvent.data);
          setLiveConnected(true);
          setInfo((prev) =>
            prev
              ? {
                  ...prev,
                  examStatus: payload.examStatus,
                  examStartedAt: payload.examStartedAt ?? prev.examStartedAt,
                  examEndedAt: payload.examEndedAt ?? prev.examEndedAt,
                }
              : prev
          );
          if (payload.examStatus === 'RUNNING' && !lateEntryBlocked) {
            enterActiveExam();
          }
        } catch {
          // Ignore malformed SSE payload
        }
      };

      es.addEventListener('exam_state', handleStatePayload);
      es.addEventListener('exam_started', handleStatePayload);
      es.addEventListener('exam_ended', handleStatePayload);
    }

    // Lightweight fallback poll every 5s while waiting in case SSE is buffered by a proxy
    const fallbackPoll = setInterval(async () => {
      const data = await loadInstructions();
      if (data?.examStatus === 'RUNNING' && !lateEntryBlocked) {
        enterActiveExam();
      }
    }, 5000);

    return () => {
      clearInterval(fallbackPoll);
      es?.close();
      setLiveConnected(false);
    };
  }, [participant?.id, isCompleted, lateEntryBlocked, enterActiveExam, loadInstructions]);

  if (!participant) return null;

  const examStatus = info?.examStatus || info?.settings?.examStatus || 'WAITING';
  const eventTitle = info?.eventTitle || info?.settings?.eventTitle || 'AWS DIGITAL TREASURE HUNT';

  return (
    <main className="mx-auto max-w-5xl space-y-6 px-4 py-8 sm:px-6">
      <div className="glass-card rounded-3xl p-6 sm:p-8">
        {/* Waiting Room / Event Status Header */}
        <div className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-cyan-500/25 bg-slate-900/75 px-4 py-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="font-mono-code text-xs font-bold tracking-wider text-cyan-300 uppercase">
              {eventTitle}
            </span>
            <span className="rounded-lg border border-purple-400/35 bg-purple-500/15 px-2.5 py-0.5 text-[11px] font-bold text-purple-200">
              Session #{examSessionNumber}
            </span>
            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-bold uppercase ${
                examStatus === 'RUNNING'
                  ? 'border border-emerald-400/40 bg-emerald-500/15 text-emerald-300'
                  : examStatus === 'ENDED'
                    ? 'border border-rose-400/40 bg-rose-500/15 text-rose-300'
                    : 'border border-amber-400/40 bg-amber-500/15 text-amber-200'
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
              {examStatus === 'RUNNING'
                ? 'Exam Running'
                : examStatus === 'ENDED'
                  ? 'Exam Ended'
                  : 'Waiting For Exam'}
            </span>
          </div>

          {!isCompleted && (
            <div className="inline-flex items-center gap-1.5 text-[11px] text-slate-300">
              <Radio className={`h-3.5 w-3.5 ${liveConnected ? 'text-emerald-400' : 'text-amber-400'}`} />
              <span>{liveConnected ? 'Live Server Sync Connected' : 'Syncing with Exam Server...'}</span>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="inline-flex items-center gap-2 rounded-full border border-cyan-400/30 bg-cyan-500/10 px-3 py-1 text-xs font-semibold text-cyan-300">
              <Compass className="h-3.5 w-3.5" />
              <span>
                {examStatus === 'WAITING'
                  ? 'STUDENT WAITING ROOM • MISSION BRIEFING'
                  : 'MISSION BRIEFING • INDIVIDUAL EXPEDITION'}
              </span>
            </div>
            <h1 className="font-display mt-3 text-2xl font-bold text-white sm:text-3xl">
              Welcome, Cloud Detective {participant.fullName}
            </h1>
            <p className="mt-2 max-w-2xl text-sm leading-relaxed text-slate-300">
              {info?.storyline ||
                'You are a Cloud Detective. Solve 10 AWS challenges, decode cloud clues, and claim the hidden digital treasure.'}
            </p>
          </div>
          <div className="glass-panel rounded-2xl px-4 py-3 text-right">
            <div className="text-[11px] text-slate-400 uppercase">Verified Detective ID</div>
            <div className="font-mono-code text-base font-bold text-cyan-300">
              {participant.participantCode}
            </div>
            <div className="text-xs text-slate-400">{participant.collegeName}</div>
          </div>
        </div>

        {/* Organizer Waiting Notice */}
        {examStatus === 'WAITING' && !isCompleted && (
          <div className="mt-6 flex items-start gap-3 rounded-2xl border border-cyan-400/40 bg-gradient-to-r from-cyan-950/60 via-blue-950/50 to-purple-950/50 p-5 shadow-lg">
            <Clock className="mt-0.5 h-6 w-6 shrink-0 animate-pulse text-cyan-300" />
            <div>
              <div className="font-display text-base font-bold text-white">
                The organizer has not started the exam yet. Please wait.
              </div>
              <p className="mt-1 text-xs leading-relaxed text-cyan-100/85">
                Stay on this Waiting Room screen. When the organizer authorizes the official exam start,
                you will automatically enter Question 1 with the synchronized{' '}
                {info?.settings?.questionDurationSeconds || 30}-second server timer.
              </p>
            </div>
          </div>
        )}

        {examStatus === 'ENDED' && !isCompleted && (
          <div className="mt-6 flex items-start gap-3 rounded-2xl border border-rose-500/45 bg-rose-950/40 p-5">
            <Lock className="mt-0.5 h-5 w-5 shrink-0 text-rose-400" />
            <div>
              <div className="font-display text-sm font-bold text-white">
                This exam session has ended.
              </div>
              <p className="mt-1 text-xs text-rose-100/85">
                The organizer has closed the AWS Digital Treasure Hunt. New attempts cannot be started.
              </p>
            </div>
          </div>
        )}

        <div className="mt-6 grid gap-4 sm:grid-cols-3">
          <div className="glass-panel rounded-2xl p-4">
            <Timer className="mb-2 h-5 w-5 text-cyan-400" />
            <div className="font-display text-sm font-bold text-white">
              {info?.settings?.questionDurationSeconds || 30} Seconds Per Question
            </div>
            <p className="mt-1 text-xs text-slate-400">
              {info?.totalQuestions || 10} challenges total. Server deadlines continue even if you refresh.
            </p>
          </div>
          <div className="glass-panel rounded-2xl p-4">
            <Lock className="mb-2 h-5 w-5 text-blue-400" />
            <div className="font-display text-sm font-bold text-white">Correct Answer Unlocks Next Level</div>
            <p className="mt-1 text-xs text-slate-400">
              Question 2 opens only when Question 1 is answered correctly (and so on). No back navigation.
            </p>
          </div>
          <div className="glass-panel rounded-2xl p-4">
            <Eye className="mb-2 h-5 w-5 text-purple-400" />
            <div className="font-display text-sm font-bold text-white">
              Max {info?.settings?.maxViolations || 3} Security Violations
            </div>
            <p className="mt-1 text-xs text-slate-400">
              Tab switches immediately terminate your attempt. Google Scan overlays, window blur, and concurrent sessions are logged and terminate at limit.
            </p>
          </div>
        </div>

        {info?.securityDisclosure && (
          <div className="mt-5 flex items-start gap-3 rounded-2xl border border-amber-400/30 bg-amber-950/25 p-4 text-xs leading-relaxed text-amber-100">
            <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
            <div>
              <div className="font-semibold text-amber-300">Integrity & Security Notice</div>
              <p className="mt-0.5 text-amber-100/90">{info.securityDisclosure}</p>
            </div>
          </div>
        )}

        {error && (
          <div className="mt-4 flex items-center gap-2 rounded-xl border border-rose-500/40 bg-rose-950/40 p-3 text-sm text-rose-200">
            <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
            <span>{error}</span>
          </div>
        )}

        <div className="mt-6 flex flex-wrap items-center justify-between gap-4 border-t border-slate-800 pt-6">
          <div className="text-xs text-slate-400">
            {info?.activeQuestionPoolCount === 0
              ? 'No active questions have been published by the administrator yet.'
              : isCompleted
                ? `Attempt status: ${attemptSummary.status} (${usedAttemptsInSession}/${maxAttempts === 0 ? '∞' : maxAttempts} used).`
                : examStatus === 'WAITING'
                  ? 'Questions and timers remain locked until the organizer starts the exam.'
                  : examStatus === 'ENDED'
                    ? 'Exam closed by organizer.'
                    : isInProgress
                      ? `Active attempt in progress at Question ${(attemptSummary.currentQuestionIndex || 0) + 1} of ${info?.totalQuestions || 10}.`
                      : canStartAnotherAttempt
                        ? `Completed ${usedAttemptsInSession} of ${maxAttempts === 0 ? 'unlimited' : maxAttempts} permitted attempts. Ready for next attempt.`
                        : 'Exam is running. Entering Question 1...'}
          </div>

          {isCompleted ? (
            <button
              type="button"
              onClick={() => navigate('/results')}
              className="inline-flex items-center gap-2 rounded-2xl bg-gradient-to-r from-cyan-500 to-purple-600 px-6 py-3 text-sm font-semibold text-white shadow-lg transition hover:brightness-110"
            >
              <Trophy className="h-4 w-4" />
              <span>View Treasure Results</span>
              <ArrowRight className="h-4 w-4" />
            </button>
          ) : examStatus === 'WAITING' ? (
            <div className="inline-flex items-center gap-2 rounded-2xl border border-slate-700 bg-slate-900/80 px-5 py-3 text-xs font-semibold text-slate-300">
              <Lock className="h-4 w-4 text-amber-400" />
              <span>Waiting for Organizer Authorization...</span>
            </div>
          ) : examStatus === 'ENDED' ? (
            <div className="inline-flex items-center gap-2 rounded-2xl border border-rose-500/40 bg-rose-950/40 px-5 py-3 text-xs font-semibold text-rose-200">
              <Lock className="h-4 w-4 text-rose-400" />
              <span>Exam Closed</span>
            </div>
          ) : (
            <button
              type="button"
              disabled={starting || lateEntryBlocked || info?.settings?.quizEnabled === false || info?.activeQuestionPoolCount === 0}
              onClick={enterActiveExam}
              className="inline-flex items-center gap-2 rounded-2xl bg-gradient-to-r from-cyan-500 via-blue-600 to-purple-600 px-7 py-3.5 text-sm font-semibold text-white shadow-[0_0_25px_rgba(0,229,255,0.3)] transition hover:brightness-110 disabled:opacity-50"
            >
              <Play className="h-4 w-4 fill-current" />
              <span>
                {starting
                  ? 'Launching Question 1...'
                  : isInProgress
                    ? 'Resume Active Treasure Hunt'
                    : canStartAnotherAttempt
                      ? `Start Attempt #${usedAttemptsInSession + 1}`
                      : 'Enter Question 1'}
              </span>
            </button>
          )}
        </div>
      </div>

      {/* 10 Cloud Levels Preview */}
      {info?.levels && (
        <section className="glass-panel rounded-3xl p-6">
          <h2 className="font-display mb-4 text-sm font-bold tracking-wider text-cyan-300 uppercase">
            10 Cloud Expedition Levels & Categories
          </h2>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
            {info.levels.map((lvl, idx) => (
              <div key={lvl.level} className="rounded-xl border border-slate-800 bg-slate-900/60 p-3">
                <div className="font-mono-code text-[11px] font-bold text-cyan-400">
                  LEVEL {lvl.level}
                </div>
                <div className="mt-0.5 text-xs font-semibold text-white">{lvl.name}</div>
                <div className="mt-1 text-[11px] text-slate-400">
                  {info.categories?.[idx] || lvl.subtitle}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </main>
  );
}
