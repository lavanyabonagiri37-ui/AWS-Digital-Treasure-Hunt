import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Clock,
  FlaskConical,
  HelpCircle,
  Lock,
  RotateCcw,
  Sparkles,
  X,
  XCircle,
} from 'lucide-react';
import { apiFetch } from '../api/client.js';
import CountdownRing from '../components/CountdownRing.jsx';
import TreasureChestReveal from '../components/TreasureChestReveal.jsx';
import TreasureMap from '../components/TreasureMap.jsx';

export default function AdminPracticePage() {
  const navigate = useNavigate();
  const [admin, setAdmin] = useState(null);
  const [practiceState, setPracticeState] = useState(null);
  const [results, setResults] = useState(null);
  const [history, setHistory] = useState([]);
  const [selectedDisplayIdx, setSelectedDisplayIdx] = useState(null);
  const [answerLocked, setAnswerLocked] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState(30);
  const [submitting, setSubmitting] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [lastSolvedFeedback, setLastSolvedFeedback] = useState(null);

  const serverOffsetRef = useRef(0);
  const advancingRef = useRef(false);
  const submitLockRef = useRef(false);

  const loadHistory = useCallback(async () => {
    try {
      const res = await apiFetch('/api/admin/practice/history');
      setHistory(res.history || []);
    } catch {
      // ignore non-fatal history load errors
    }
  }, []);

  const loadResults = useCallback(async (attemptId = null) => {
    const query = attemptId ? `?attemptId=${attemptId}` : '';
    const res = await apiFetch(`/api/admin/practice/results${query}`);
    setResults(res);
    setPracticeState(null);
    await loadHistory();
  }, [loadHistory]);

  const startOrRestartPractice = useCallback(async ({ restart = false } = {}) => {
    setLoading(true);
    setError('');
    setSelectedDisplayIdx(null);
    setAnswerLocked(false);
    submitLockRef.current = false;
    if (restart) {
      setLastSolvedFeedback(null);
      setResults(null);
    }
    try {
      const res = await apiFetch('/api/admin/practice/start', {
        method: 'POST',
        body: { restart },
      });
      const state = res.state;
      if (!state || state.finished) {
        await loadResults(state?.practiceAttemptId);
        return;
      }
      serverOffsetRef.current = state.serverNowMs - Date.now();
      setPracticeState(state);
      setResults(null);
    } catch (err) {
      if (err.status === 401) {
        navigate('/admin/login', { replace: true });
        return;
      }
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [loadResults, navigate]);

  const fetchCurrentPractice = useCallback(async () => {
    try {
      const state = await apiFetch('/api/admin/practice/current');
      if (state.finished && state.practiceAttemptId) {
        await loadResults(state.practiceAttemptId);
        return;
      }
      if (!state.hasActivePractice) {
        await startOrRestartPractice({ restart: false });
        return;
      }
      serverOffsetRef.current = state.serverNowMs - Date.now();
      setPracticeState((prev) => {
        if (!prev || prev.questionIndex !== state.questionIndex) {
          setSelectedDisplayIdx(null);
          setAnswerLocked(false);
          submitLockRef.current = false;
        }
        return state;
      });
      setError('');
    } catch (err) {
      if (err.status === 401) {
        navigate('/admin/login', { replace: true });
        return;
      }
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [loadResults, navigate, startOrRestartPractice]);

  useEffect(() => {
    (async () => {
      try {
        const me = await apiFetch('/api/admin/me');
        setAdmin(me.admin);
        await loadHistory();
        await fetchCurrentPractice();
      } catch (err) {
        if (err.status === 401) {
          navigate('/admin/login', { replace: true });
          return;
        }
        setError(err.message);
        setLoading(false);
      }
    })();
  }, [fetchCurrentPractice, loadHistory, navigate]);

  // Synchronized 30s server countdown timer
  useEffect(() => {
    if (!practiceState || practiceState.finished) return undefined;

    const updateTick = () => {
      const estimatedServerNow = Date.now() + serverOffsetRef.current;
      const remainingMs = practiceState.questionDeadlineAtMs - estimatedServerNow;
      const remainingSec = Math.max(0, Math.ceil(remainingMs / 1000));
      setSecondsLeft(remainingSec);

      if (remainingMs <= 0 && !advancingRef.current) {
        advancingRef.current = true;
        fetchCurrentPractice().finally(() => {
          advancingRef.current = false;
        });
      }
    };

    updateTick();
    const interval = setInterval(updateTick, 250);
    return () => clearInterval(interval);
  }, [practiceState, fetchCurrentPractice]);

  async function handleSelectOption(displayIndex) {
    if (submitLockRef.current || answerLocked || submitting || !practiceState) return;
    submitLockRef.current = true;
    setSelectedDisplayIdx(displayIndex);
    setAnswerLocked(true);
    setSubmitting(true);
    setError('');
    try {
      const res = await apiFetch('/api/admin/practice/answer', {
        method: 'POST',
        body: {
          practiceAttemptId: practiceState.practiceAttemptId,
          questionIndex: practiceState.questionIndex,
          selectedDisplayIndex: displayIndex,
        },
      });

      if (res.isCorrect === false || res.terminated || res.finished) {
        if (res.isCorrect) {
          setLastSolvedFeedback({
            questionNumber: practiceState.questionNumber,
            pointsEarned: res.pointsEarned ?? 10,
            correctOptionText: res.correctOptionText,
            explanation: res.explanation,
          });
        }
        await loadResults(res.practiceAttemptId || practiceState.practiceAttemptId);
        return;
      }

      setLastSolvedFeedback({
        questionNumber: practiceState.questionNumber,
        pointsEarned: res.pointsEarned ?? 10,
        correctOptionText: res.correctOptionText,
        explanation: res.explanation,
      });

      await fetchCurrentPractice();
    } catch (err) {
      if (err.code === 'QUESTION_EXPIRED' || err.code === 'PRACTICE_CLOSED') {
        await loadResults(err.data?.practiceAttemptId || practiceState.practiceAttemptId);
      } else if (err.code === 'ANSWER_ALREADY_LOCKED') {
        await fetchCurrentPractice();
      } else {
        setError(err.message);
        await fetchCurrentPractice();
      }
    } finally {
      setSubmitting(false);
    }
  }

  if (loading) {
    return (
      <main className="mx-auto max-w-4xl px-4 py-16 text-center text-slate-300">
        Loading Admin Practice Sandbox...
      </main>
    );
  }

  return (
    <div className="relative pb-12">
      <main className="mx-auto max-w-5xl space-y-5 px-4 pt-6 sm:px-6">
        {/* Isolated Admin Practice Header */}
        <div className="glass-card flex flex-wrap items-center justify-between gap-3 rounded-2xl border-purple-500/35 px-4 py-3.5">
          <div className="flex flex-wrap items-center gap-3">
            <span className="inline-flex items-center gap-1.5 rounded-lg bg-purple-500/20 px-3 py-1 text-xs font-bold tracking-wider text-purple-200 uppercase">
              <FlaskConical className="h-3.5 w-3.5 text-purple-300" />
              Admin Practice Mode
            </span>
            <div className="text-xs text-slate-300">
              Tester: <strong className="text-white">{admin?.fullName || admin?.username}</strong> •{' '}
              <span className="text-cyan-300">Isolated Sandbox (official scores unaffected)</span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => startOrRestartPractice({ restart: true })}
              className="inline-flex items-center gap-1.5 rounded-xl border border-amber-400/50 bg-amber-500/15 px-3.5 py-2 text-xs font-semibold text-amber-200 hover:bg-amber-500/25"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>Restart Practice</span>
            </button>
            <button
              type="button"
              onClick={() => navigate('/admin')}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900/80 px-3.5 py-2 text-xs font-medium text-slate-200 hover:border-cyan-400/50"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>Back to Admin Dashboard</span>
            </button>
          </div>
        </div>

        {error && !practiceState && !results && (
          <div className="glass-card rounded-3xl border-rose-500/40 p-8 text-center">
            <AlertTriangle className="mx-auto mb-3 h-8 w-8 text-rose-400" />
            <p className="text-sm text-rose-200">{error}</p>
            <button
              type="button"
              onClick={() => startOrRestartPractice({ restart: true })}
              className="mt-4 rounded-xl bg-cyan-500 px-5 py-2 text-xs font-semibold text-slate-950"
            >
              Try Starting Practice
            </button>
          </div>
        )}

        {/* Active Practice Question Interface */}
        {practiceState && !results && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-slate-400">
              <span className="font-mono-code font-semibold text-cyan-300">
                Practice Run #{practiceState.attemptNumber} • Question {practiceState.questionNumber} /{' '}
                {practiceState.totalQuestions}
              </span>
              <span>Unlimited attempts • Active even when official exam is WAITING or ENDED</span>
            </div>

            {lastSolvedFeedback && (
              <div className="rounded-2xl border border-emerald-500/40 bg-emerald-950/35 p-4 text-xs text-emerald-100">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold text-emerald-300">
                    Question {lastSolvedFeedback.questionNumber} Correct (+{lastSolvedFeedback.pointsEarned} pts)
                  </span>
                  <button
                    type="button"
                    onClick={() => setLastSolvedFeedback(null)}
                    className="text-emerald-300 hover:text-white"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
                <div className="mt-1 text-emerald-100/90">
                  <strong>Answer:</strong> {lastSolvedFeedback.correctOptionText}
                </div>
                <div className="mt-0.5 text-emerald-100/80">
                  <strong>Explanation:</strong> {lastSolvedFeedback.explanation}
                </div>
              </div>
            )}

            <TreasureMap steps={practiceState.steps} currentIndex={practiceState.questionIndex} />

            <section
              key={`${practiceState.practiceAttemptId}-${practiceState.questionIndex}`}
              className="animate-question-enter glass-card rounded-3xl p-5 sm:p-8"
            >
              <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800/80 pb-5">
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded-lg bg-purple-500/20 px-2.5 py-1 text-[11px] font-bold tracking-wider text-purple-300 uppercase">
                      Level {practiceState.level.level}: {practiceState.level.name}
                    </span>
                    <span className="rounded-lg border border-cyan-500/30 bg-cyan-500/10 px-2.5 py-1 text-[11px] font-semibold text-cyan-300">
                      {practiceState.question.category}
                    </span>
                  </div>
                  <h2 className="font-display text-lg font-bold text-white sm:text-xl">
                    {practiceState.question.missionTitle}
                  </h2>
                  <p className="flex items-center gap-1.5 text-xs text-cyan-200/80">
                    <Sparkles className="h-3.5 w-3.5 text-cyan-400" />
                    <span>{practiceState.question.cluePrompt}</span>
                  </p>
                </div>

                <CountdownRing
                  secondsLeft={secondsLeft}
                  totalSeconds={practiceState.questionDurationSeconds || 30}
                />
              </div>

              <div className="mt-6">
                <p className="text-base font-medium leading-relaxed text-white sm:text-lg">
                  {practiceState.question.questionText}
                </p>

                <div className="mt-6 grid gap-3">
                  {practiceState.question.options.map((opt) => {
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
                    : 'One-time selection: choosing an option submits immediately. An incorrect answer terminates the practice run.'}
                </span>
                <span className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900/80 px-3.5 py-2 text-xs font-semibold text-slate-300">
                  <Lock className="h-3.5 w-3.5 text-cyan-400" />
                  <span>{submitting ? 'Submitting...' : 'Single Attempt Per Question'}</span>
                </span>
              </div>
            </section>
          </>
        )}

        {/* Practice Results & Explanations */}
        {results && (
          <div className="space-y-6">
            {results.attempt.status === 'TERMINATED' && (
              <div className="flex items-start gap-3 rounded-2xl border border-rose-500/50 bg-rose-950/45 p-4 text-sm text-rose-100">
                <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-rose-400" />
                <div>
                  <div className="font-bold">
                    {results.attempt.terminationReason === 'INCORRECT_ANSWER'
                      ? 'EXAM TERMINATED – Your selected answer is incorrect. Your exam has been permanently closed.'
                      : results.attempt.terminationReason === 'QUESTION_TIMEOUT'
                        ? 'EXAM TERMINATED – Time expired. You failed to answer the question within 30 seconds. Your exam has been permanently closed.'
                        : `Practice Attempt ${results.attempt.status}`}
                  </div>
                  <div className="mt-0.5 text-xs opacity-90">
                    Reason: {results.attempt.terminationReason || 'INCORRECT_ANSWER'} • You can start a fresh practice run anytime.
                  </div>
                </div>
              </div>
            )}

            <TreasureChestReveal
              score={results.attempt.score}
              achievementLevel={results.attempt.achievementLevel}
              participantName={`${admin?.fullName || 'Admin'} (Practice Run #${results.attempt.attemptNumber})`}
            />

            <section className="grid gap-4 sm:grid-cols-3">
              <div className="glass-panel rounded-2xl p-4">
                <div className="text-xs text-slate-400">Practice Score</div>
                <div className="font-display mt-1 text-2xl font-bold text-cyan-300">
                  {results.attempt.score} / 100
                </div>
                <div className="text-xs text-slate-400">{results.attempt.achievementLevel}</div>
              </div>
              <div className="glass-panel rounded-2xl p-4">
                <div className="text-xs text-slate-400">Answer Breakdown</div>
                <div className="mt-2 flex flex-wrap items-center gap-3 text-xs font-semibold">
                  <span className="flex items-center gap-1 text-emerald-400">
                    <CheckCircle2 className="h-4 w-4" /> {results.attempt.correctCount} Correct
                  </span>
                  <span className="flex items-center gap-1 text-rose-400">
                    <XCircle className="h-4 w-4" /> {results.attempt.incorrectCount} Wrong
                  </span>
                  <span className="flex items-center gap-1 text-amber-300">
                    <HelpCircle className="h-4 w-4" /> {results.attempt.unansweredCount} Timeout
                  </span>
                </div>
              </div>
              <div className="glass-panel rounded-2xl p-4">
                <div className="text-xs text-slate-400">Time Taken</div>
                <div className="font-mono-code mt-1 flex items-center gap-1.5 text-xl font-bold text-white">
                  <Clock className="h-4 w-4 text-cyan-400" />
                  <span>
                    {results.attempt.totalTimeMs ? `${(results.attempt.totalTimeMs / 1000).toFixed(1)}s` : '0.0s'}
                  </span>
                </div>
                <div className="text-[11px] text-slate-400">Isolated from official leaderboard</div>
              </div>
            </section>

            <section className="glass-card rounded-3xl p-6">
              <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                <h2 className="font-display text-lg font-bold text-white">
                  Practice Question Review & Explanations
                </h2>
                <button
                  type="button"
                  onClick={() => startOrRestartPractice({ restart: true })}
                  className="inline-flex items-center gap-2 rounded-xl bg-gradient-to-r from-cyan-500 to-purple-600 px-4 py-2 text-xs font-semibold text-white"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>Practice Again</span>
                </button>
              </div>

              <div className="space-y-3">
                {results.answerReview.map((item) => (
                  <div
                    key={item.questionNumber}
                    className="rounded-2xl border border-slate-800 bg-slate-900/65 p-4"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-mono-code text-xs font-bold text-cyan-300">
                        Q{item.questionNumber} • {item.category} • {item.missionTitle}
                      </span>
                      <span
                        className={`rounded-lg px-2 py-0.5 text-[11px] font-bold ${
                          item.isCorrect
                            ? 'bg-emerald-500/20 text-emerald-300'
                            : 'bg-rose-500/20 text-rose-300'
                        }`}
                      >
                        {item.isCorrect ? `Correct (+${item.pointsEarned} pts)` : item.status}
                      </span>
                    </div>
                    <p className="mt-2 text-sm font-medium text-white">{item.questionText}</p>
                    <div className="mt-2 space-y-1 text-xs">
                      <div className="text-slate-300">
                        Your Answer:{' '}
                        <strong className={item.isCorrect ? 'text-emerald-300' : 'text-rose-300'}>
                          {item.selectedOptionText || 'No answer (Timed out)'}
                        </strong>
                      </div>
                      <div className="text-emerald-300">
                        Correct Answer: <strong>{item.correctOptionText}</strong>
                      </div>
                      <div className="mt-1 rounded-xl border border-slate-800 bg-slate-950/60 p-2.5 text-slate-300">
                        <strong className="text-cyan-300">Explanation:</strong> {item.explanation}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </section>

            {history.length > 0 && (
              <section className="glass-panel rounded-3xl p-6">
                <h3 className="font-display mb-3 text-sm font-bold tracking-wider text-purple-300 uppercase">
                  Recent Admin Practice Runs (Separate Storage)
                </h3>
                <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                  {history.slice(0, 8).map((h) => (
                    <div key={h.id} className="rounded-xl border border-slate-800 bg-slate-900/60 p-3 text-xs">
                      <div className="flex items-center justify-between">
                        <span className="font-mono-code font-bold text-cyan-300">Run #{h.attempt_number}</span>
                        <span className="text-[11px] text-slate-400">{h.status}</span>
                      </div>
                      <div className="mt-1 font-bold text-white">{h.score} / 100</div>
                      <div className="text-[11px] text-slate-400">{h.achievement_level || '—'}</div>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        )}
      </main>
    </div>
  );
}
