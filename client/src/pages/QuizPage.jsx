import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  Lock,
  ShieldCheck,
  Sparkles,
  WifiOff,
  X,
} from 'lucide-react';
import { apiFetch } from '../api/client.js';
import CountdownRing from '../components/CountdownRing.jsx';
import TreasureMap from '../components/TreasureMap.jsx';
import WatermarkOverlay from '../components/WatermarkOverlay.jsx';
import { useExamSecurity } from '../hooks/useExamSecurity.js';

export default function QuizPage({ participant, onAuthChange }) {
  const navigate = useNavigate();
  const [quizState, setQuizState] = useState(null);
  const [selectedDisplayIdx, setSelectedDisplayIdx] = useState(null);
  const [answerLocked, setAnswerLocked] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState(30);
  const [submitting, setSubmitting] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [lastSolvedFeedback, setLastSolvedFeedback] = useState(null);
  const [offlineBanner, setOfflineBanner] = useState(false);

  const serverOffsetRef = useRef(0);
  const advancingRef = useRef(false);
  const submitLockRef = useRef(false);

  const fetchCurrentState = useCallback(async () => {
    try {
      const data = await apiFetch('/api/quiz/current', { includeTabId: true });
      setOfflineBanner(false);

      if (!data.hasAttempt) {
        navigate('/briefing', { replace: true });
        return;
      }
      if (data.finished) {
        await onAuthChange?.();
        navigate('/results', { replace: true });
        return;
      }

      serverOffsetRef.current = data.serverNowMs - Date.now();
      setQuizState((prev) => {
        if (!prev || prev.questionIndex !== data.questionIndex) {
          setSelectedDisplayIdx(null);
          setAnswerLocked(false);
          submitLockRef.current = false;
        }
        return data;
      });
      setError('');
    } catch (err) {
      if (err.status === 401) {
        navigate('/', { replace: true });
        return;
      }
      if (err.code === 'EXAM_NOT_STARTED' || err.code === 'LATE_ENTRY_BLOCKED' || err.code === 'EXAM_ENDED') {
        navigate('/briefing', { replace: true });
        return;
      }
      if (err.code === 'CONCURRENT_TAB_LOCKED' || err.code === 'CONCURRENT_SESSION_LOCKED') {
        setError(err.message);
      } else if (!navigator.onLine || err.name === 'TypeError') {
        setOfflineBanner(true);
      } else {
        setError(err.message);
      }
    } finally {
      setLoading(false);
    }
  }, [navigate, onAuthChange]);

  useEffect(() => {
    if (!participant) {
      navigate('/', { replace: true });
      return;
    }
    fetchCurrentState();
  }, [participant, fetchCurrentState, navigate]);

  const handleTerminated = useCallback(() => {
    navigate('/results', { replace: true });
    onAuthChange?.();
  }, [navigate, onAuthChange]);

  const handleViolationUpdate = useCallback((violationCount, maxViolations) => {
    setQuizState((prev) =>
      prev ? { ...prev, violationCount, maxViolations } : prev
    );
  }, []);

  const { warningToast, dismissWarning, concurrentTabBlocked } = useExamSecurity({
    active: Boolean(quizState && !quizState.finished && !error),
    onViolationUpdate: handleViolationUpdate,
    onTerminated: handleTerminated,
  });

  // Authoritative server-synced countdown timer
  useEffect(() => {
    if (!quizState || quizState.finished) return undefined;

    const updateTick = () => {
      const estimatedServerNow = Date.now() + serverOffsetRef.current;
      const remainingMs = quizState.questionDeadlineAtMs - estimatedServerNow;
      const remainingSec = Math.max(0, Math.ceil(remainingMs / 1000));
      setSecondsLeft(remainingSec);

      if (remainingMs <= 0 && !advancingRef.current) {
        advancingRef.current = true;
        fetchCurrentState().finally(() => {
          advancingRef.current = false;
        });
      }
    };

    updateTick();
    const interval = setInterval(updateTick, 250);
    return () => clearInterval(interval);
  }, [quizState, fetchCurrentState]);

  // Immediately re-sync with server when participant returns focus to the window
  useEffect(() => {
    if (!quizState || quizState.finished) return undefined;
    const onFocusSync = () => {
      fetchCurrentState();
    };
    window.addEventListener('focus', onFocusSync);
    return () => window.removeEventListener('focus', onFocusSync);
  }, [quizState, fetchCurrentState]);

  // Periodic heartbeat every 5s to keep tab lock & catch server termination/disconnect recovery
  useEffect(() => {
    if (!quizState || quizState.finished || error) return undefined;

    const hb = setInterval(async () => {
      try {
        const res = await apiFetch('/api/quiz/heartbeat', {
          method: 'POST',
          includeTabId: true,
        });
        setOfflineBanner(false);
        serverOffsetRef.current = res.serverNowMs - Date.now();
        if (res.finished) {
          await onAuthChange?.();
          navigate('/results', { replace: true });
        } else if (res.questionIndex !== quizState.questionIndex) {
          fetchCurrentState();
        }
      } catch (err) {
        if (err.status === 409) {
          fetchCurrentState();
        } else if (err.name === 'TypeError' || !navigator.onLine) {
          setOfflineBanner(true);
        }
      }
    }, 5000);

    return () => clearInterval(hb);
  }, [quizState, error, fetchCurrentState, navigate, onAuthChange]);

  // Listen for organizer End Exam SSE broadcast while quiz is active
  useEffect(() => {
    if (!quizState || quizState.finished || typeof EventSource === 'undefined') return undefined;
    const es = new EventSource('/api/quiz/events', { withCredentials: true });
    es.addEventListener('exam_ended', () => {
      fetchCurrentState();
    });
    return () => es.close();
  }, [quizState?.finished, fetchCurrentState]);

  async function handleSelectOption(displayIndex) {
    if (submitLockRef.current || answerLocked || submitting || !quizState) return;
    submitLockRef.current = true;
    setSelectedDisplayIdx(displayIndex);
    setAnswerLocked(true);
    setSubmitting(true);
    setError('');
    try {
      const res = await apiFetch('/api/quiz/answer', {
        method: 'POST',
        includeTabId: true,
        body: {
          questionIndex: quizState.questionIndex,
          selectedDisplayIndex: displayIndex,
        },
      });
      if (res.isCorrect === false || res.terminated || res.finished) {
        onAuthChange?.();
        navigate('/results', { replace: true });
        return;
      }
      setLastSolvedFeedback({
        questionNumber: quizState.questionNumber,
        pointsEarned: res.pointsEarned ?? 10,
        correctOptionText: res.correctOptionText,
        explanation: res.explanation,
      });
      await fetchCurrentState();
    } catch (err) {
      if (
        err.code === 'QUESTION_EXPIRED' ||
        err.code === 'ATTEMPT_CLOSED' ||
        err.code === 'EXAM_ENDED' ||
        err.code === 'ANSWER_ALREADY_LOCKED'
      ) {
        await fetchCurrentState();
      } else {
        setError(err.message);
        await fetchCurrentState();
      }
    } finally {
      setSubmitting(false);
    }
  }

  if (!participant) return null;

  if (concurrentTabBlocked) {
    return (
      <main className="mx-auto max-w-xl px-4 py-16">
        <div className="glass-card rounded-3xl border-rose-500/40 p-8 text-center">
          <Lock className="mx-auto mb-3 h-10 w-10 text-rose-400" />
          <h1 className="font-display text-xl font-bold text-white">Concurrent Quiz Tab Blocked</h1>
          <p className="mt-2 text-sm text-slate-300">
            An active AWS Digital Treasure Hunt tab is already open in this browser. Return to your
            original tab to continue.
          </p>
        </div>
      </main>
    );
  }

  if (loading) {
    return (
      <main className="mx-auto max-w-4xl px-4 py-16 text-center text-slate-300">
        Loading secured challenge from AWS Treasure Core...
      </main>
    );
  }

  if (error && !quizState) {
    return (
      <main className="mx-auto max-w-xl px-4 py-16">
        <div className="glass-card rounded-3xl border-rose-500/40 p-8 text-center">
          <AlertTriangle className="mx-auto mb-3 h-10 w-10 text-rose-400" />
          <h1 className="font-display text-xl font-bold text-white">Quiz Access Locked</h1>
          <p className="mt-2 text-sm text-slate-300">{error}</p>
          <button
            type="button"
            onClick={() => fetchCurrentState()}
            className="mt-5 rounded-xl bg-cyan-500 px-5 py-2.5 text-sm font-semibold text-slate-950"
          >
            Retry Connection
          </button>
        </div>
      </main>
    );
  }

  if (!quizState) return null;

  return (
    <div className="quiz-protected no-print-screen relative pb-12">
      <WatermarkOverlay
        participantCode={participant.participantCode}
        fullName={participant.fullName}
        questionNumber={quizState.questionNumber}
      />

      <main className="relative z-10 mx-auto max-w-5xl space-y-5 px-4 pt-6 sm:px-6">
        {/* Top Security & Identity Status Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-cyan-500/20 bg-slate-900/75 px-4 py-3">
          <div className="flex flex-wrap items-center gap-3">
            <span className="font-mono-code rounded-lg bg-cyan-500/15 px-2.5 py-1 text-xs font-bold text-cyan-300">
              Question {quizState.questionNumber} / {quizState.totalQuestions}
            </span>
            <div className="text-xs text-slate-300">
              Detective: <strong className="text-white">{participant.fullName}</strong>{' '}
              <span className="font-mono-code text-cyan-400">({participant.participantCode})</span>
            </div>
          </div>

          <div
            className={`inline-flex items-center gap-2 rounded-xl border px-3 py-1.5 text-xs font-semibold ${
              quizState.violationCount > 0
                ? 'border-amber-400/50 bg-amber-500/15 text-amber-200'
                : 'border-emerald-400/35 bg-emerald-500/10 text-emerald-300'
            }`}
          >
            <ShieldCheck className="h-4 w-4" />
            <span>
              Security Shield Active • Violations: {quizState.violationCount} / {quizState.maxViolations}
            </span>
          </div>
        </div>

        {offlineBanner && (
          <div className="flex items-center gap-2 rounded-2xl border border-amber-500/50 bg-amber-950/60 p-3 text-xs text-amber-200">
            <WifiOff className="h-4 w-4 shrink-0 text-amber-400" />
            <span>
              Connection interrupted. Reconnecting automatically — note that server deadlines remain active.
            </span>
          </div>
        )}

        {warningToast && (
          <div
            className={`flex items-start justify-between gap-3 rounded-2xl border p-4 text-xs shadow-lg ${
              warningToast.level === 'danger'
                ? 'border-rose-500/60 bg-rose-950/75 text-rose-100'
                : warningToast.level === 'warning'
                  ? 'border-amber-500/60 bg-amber-950/75 text-amber-100'
                  : 'border-cyan-500/40 bg-slate-900/90 text-cyan-100'
            }`}
          >
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
              <div>
                <div className="font-bold">{warningToast.title}</div>
                <div className="mt-0.5 opacity-90">{warningToast.message}</div>
              </div>
            </div>
            <button type="button" onClick={dismissWarning} className="text-slate-300 hover:text-white">
              <X className="h-4 w-4" />
            </button>
          </div>
        )}

        {/* Treasure Map Progress */}
        <TreasureMap steps={quizState.steps} currentIndex={quizState.questionIndex} />

        {lastSolvedFeedback && (
          <div className="rounded-2xl border border-emerald-500/40 bg-emerald-950/35 p-4 text-xs text-emerald-100">
            <div className="flex items-center justify-between gap-2">
              <span className="font-bold text-emerald-300">
                Question {lastSolvedFeedback.questionNumber} Correct (+{lastSolvedFeedback.pointsEarned} pts) • Next Question Unlocked
              </span>
              <button
                type="button"
                onClick={() => setLastSolvedFeedback(null)}
                className="text-emerald-300 hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            {lastSolvedFeedback.correctOptionText && (
              <div className="mt-1 text-emerald-100/90">
                <strong>Answer:</strong> {lastSolvedFeedback.correctOptionText}
              </div>
            )}
            {lastSolvedFeedback.explanation && (
              <div className="mt-0.5 text-emerald-100/80">
                <strong>Explanation:</strong> {lastSolvedFeedback.explanation}
              </div>
            )}
          </div>
        )}

        {/* Active Challenge Card */}
        <section
          key={quizState.questionIndex}
          className="animate-question-enter glass-card rounded-3xl p-5 sm:p-8"
        >
          <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800/80 pb-5">
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded-lg bg-purple-500/20 px-2.5 py-1 text-[11px] font-bold tracking-wider text-purple-300 uppercase">
                  Level {quizState.level.level}: {quizState.level.name}
                </span>
                <span className="rounded-lg border border-cyan-500/30 bg-cyan-500/10 px-2.5 py-1 text-[11px] font-semibold text-cyan-300">
                  {quizState.question.category}
                </span>
              </div>
              <h2 className="font-display text-lg font-bold text-white sm:text-xl">
                {quizState.question.missionTitle}
              </h2>
              <p className="flex items-center gap-1.5 text-xs text-cyan-200/80">
                <Sparkles className="h-3.5 w-3.5 text-cyan-400" />
                <span>{quizState.question.cluePrompt}</span>
              </p>
            </div>

            <CountdownRing
              secondsLeft={secondsLeft}
              totalSeconds={quizState.questionDurationSeconds || 30}
            />
          </div>

          <div className="mt-6">
            <p className="text-base font-medium leading-relaxed text-white sm:text-lg">
              {quizState.question.questionText}
            </p>

            <div className="mt-6 grid gap-3">
              {quizState.question.options.map((opt) => {
                const selected = selectedDisplayIdx === opt.displayIndex;
                const locked = answerLocked || submitting;
                return (
                  <button
                    key={opt.displayIndex}
                    type="button"
                    disabled={locked}
                    onClick={() => handleSelectOption(opt.displayIndex)}
                    className={`group flex w-full items-center gap-3.5 rounded-2xl border px-4 py-3.5 text-left transition-all ${
                      selected
                        ? 'border-cyan-400 bg-gradient-to-r from-cyan-500/20 via-blue-600/20 to-purple-600/20 shadow-[0_0_24px_rgba(0,229,255,0.2)]'
                        : locked
                          ? 'cursor-not-allowed border-slate-800 bg-slate-900/40 opacity-55'
                          : 'border-slate-700/80 bg-slate-900/60 hover:border-cyan-400/45 hover:bg-slate-800/80'
                    }`}
                  >
                    <span
                      className={`font-mono-code flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-xs font-bold transition ${
                        selected
                          ? 'bg-cyan-400 text-slate-950'
                          : 'bg-slate-800 text-slate-300 group-hover:bg-slate-700'
                      }`}
                    >
                      {selected ? <Check className="h-4 w-4" /> : opt.label}
                    </span>
                    <span className="text-sm leading-snug text-slate-100 sm:text-base">
                      {opt.text}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {error && (
            <div className="mt-4 rounded-xl border border-rose-500/40 bg-rose-950/40 p-3 text-xs text-rose-200">
              {error}
            </div>
          )}

          <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-slate-800/80 pt-5">
            <span className="text-xs text-slate-400">
              {answerLocked
                ? 'Selection locked and submitted. Verifying with server...'
                : 'One-time selection: choosing an option submits immediately. An incorrect answer terminates the exam.'}
            </span>
            <span className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900/80 px-3.5 py-2 text-xs font-semibold text-slate-300">
              <Lock className="h-3.5 w-3.5 text-cyan-400" />
              <span>{submitting ? 'Submitting Selection...' : 'Single Attempt Per Question'}</span>
            </span>
          </div>
        </section>
      </main>
    </div>
  );
}
