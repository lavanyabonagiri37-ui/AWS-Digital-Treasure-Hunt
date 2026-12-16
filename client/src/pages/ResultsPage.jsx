import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  HelpCircle,
  Lock,
  ShieldAlert,
  XCircle,
} from 'lucide-react';
import { apiFetch } from '../api/client.js';
import TreasureChestReveal from '../components/TreasureChestReveal.jsx';

export default function ResultsPage({ participant }) {
  const navigate = useNavigate();
  const [results, setResults] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!participant) {
      navigate('/', { replace: true });
      return;
    }
    (async () => {
      try {
        const data = await apiFetch('/api/quiz/results');
        setResults(data);
      } catch (err) {
        if (err.code === 'ATTEMPT_IN_PROGRESS') {
          navigate('/quiz', { replace: true });
          return;
        }
        setError(err.message);
      } finally {
        setLoading(false);
      }
    })();
  }, [participant, navigate]);

  if (!participant) return null;

  if (loading) {
    return (
      <main className="mx-auto max-w-4xl px-4 py-16 text-center text-slate-300">
        Unlocking final treasure vault results...
      </main>
    );
  }

  if (error || !results) {
    return (
      <main className="mx-auto max-w-xl px-4 py-16">
        <div className="glass-card rounded-3xl p-8 text-center">
          <AlertTriangle className="mx-auto mb-3 h-8 w-8 text-amber-400" />
          <p className="text-sm text-slate-200">{error || 'Unable to load results.'}</p>
          <button
            type="button"
            onClick={() => navigate('/briefing')}
            className="mt-4 rounded-xl bg-cyan-500 px-5 py-2 text-xs font-semibold text-slate-950"
          >
            Back to Briefing
          </button>
        </div>
      </main>
    );
  }

  const { attempt, allowAnswerReview, answerReview } = results;
  const totalSec = attempt.totalTimeMs ? (attempt.totalTimeMs / 1000).toFixed(1) : '0.0';

  return (
    <main className="mx-auto max-w-5xl space-y-6 px-4 py-8 sm:px-6">
      {(attempt.status === 'TERMINATED' || attempt.status === 'DISQUALIFIED' || attempt.terminationReason) && (
        <div className={`flex items-start gap-3 rounded-2xl border p-4 text-sm ${
          attempt.status === 'COMPLETED'
            ? 'border-amber-500/50 bg-amber-950/40 text-amber-100'
            : 'border-rose-500/50 bg-rose-950/45 text-rose-100'
        }`}>
          <ShieldAlert className={`mt-0.5 h-5 w-5 shrink-0 ${attempt.status === 'COMPLETED' ? 'text-amber-400' : 'text-rose-400'}`} />
          <div>
            <div className="font-bold">
              {attempt.status === 'COMPLETED'
                ? 'Gate Timeout Summary'
                : attempt.terminationReason === 'INCORRECT_ANSWER'
                  ? 'EXAM TERMINATED – Your selected answer is incorrect. Your exam has been permanently closed.'
                  : attempt.terminationReason === 'QUESTION_TIMEOUT'
                    ? 'EXAM TERMINATED – Time expired. You failed to answer the question within 30 seconds. Your exam has been permanently closed.'
                    : `Attempt ${attempt.status}`}
            </div>
            <p className="mt-0.5 text-xs opacity-90">
              {attempt.terminationReason === 'INCORRECT_ANSWER'
                ? 'Recorded reason: INCORRECT_ANSWER. Only one selection per question is permitted.'
                : attempt.terminationReason === 'QUESTION_TIMEOUT'
                  ? 'Recorded reason: QUESTION_TIMEOUT. Each question must be answered within 30 seconds.'
                  : attempt.terminationReason || 'This attempt was terminated due to policy violations.'}
            </p>
          </div>
        </div>
      )}

      <TreasureChestReveal
        score={attempt.score}
        achievementLevel={attempt.achievementLevel}
        participantName={results.participant.fullName}
      />

      {/* Participant & Score Metrics */}
      <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="glass-panel rounded-2xl p-4">
          <div className="text-xs text-slate-400">Cloud Detective</div>
          <div className="mt-1 font-display text-base font-bold text-white">
            {results.participant.fullName}
          </div>
          <div className="font-mono-code text-xs text-cyan-400">
            ID: {results.participant.participantCode}
          </div>
        </div>

        <div className="glass-panel rounded-2xl p-4">
          <div className="text-xs text-slate-400">Answer Breakdown</div>
          <div className="mt-2 flex items-center gap-3 text-xs font-semibold">
            <span className="flex items-center gap-1 text-emerald-400">
              <CheckCircle2 className="h-4 w-4" /> {attempt.correctCount} Correct
            </span>
            <span className="flex items-center gap-1 text-rose-400">
              <XCircle className="h-4 w-4" /> {attempt.incorrectCount} Wrong
            </span>
            <span className="flex items-center gap-1 text-amber-300">
              <HelpCircle className="h-4 w-4" /> {attempt.unansweredCount} Timed Out
            </span>
          </div>
        </div>

        <div className="glass-panel rounded-2xl p-4">
          <div className="text-xs text-slate-400">Total Time Taken</div>
          <div className="mt-1 flex items-center gap-2 font-mono-code text-xl font-bold text-white">
            <Clock className="h-5 w-5 text-blue-400" />
            <span>{totalSec}s</span>
          </div>
          <div className="text-[11px] text-slate-400">Status: {attempt.status}</div>
        </div>

        <div className="glass-panel rounded-2xl p-4">
          <div className="text-xs text-slate-400">Security Violations</div>
          <div
            className={`mt-1 font-mono-code text-xl font-bold ${
              attempt.violationCount > 0 ? 'text-amber-300' : 'text-emerald-400'
            }`}
          >
            {attempt.violationCount} / {attempt.maxViolations}
          </div>
          <div className="text-[11px] text-slate-400">
            {attempt.isFlagged ? 'Flagged for admin review' : 'Clean integrity check'}
          </div>
        </div>
      </section>

      {/* Answer Review (only when admin permits) */}
      <section className="glass-card rounded-3xl p-6">
        <div className="flex items-center justify-between gap-3">
          <h2 className="font-display text-lg font-bold text-white">Challenge Answer Review</h2>
          {!allowAnswerReview && (
            <span className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900/70 px-3 py-1 text-xs text-slate-400">
              <Lock className="h-3.5 w-3.5" /> Hidden until administrator enables answer review
            </span>
          )}
        </div>

        {allowAnswerReview && answerReview ? (
          <div className="mt-4 space-y-3">
            {answerReview.map((item) => (
              <div
                key={item.questionNumber}
                className="rounded-2xl border border-slate-800 bg-slate-900/65 p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono-code text-xs font-bold text-cyan-300">
                    Q{item.questionNumber} • {item.category}
                  </span>
                  <span
                    className={`rounded-lg px-2 py-0.5 text-[11px] font-bold ${
                      item.isCorrect
                        ? 'bg-emerald-500/20 text-emerald-300'
                        : item.status === 'TIMEOUT'
                          ? 'bg-amber-500/20 text-amber-300'
                          : 'bg-rose-500/20 text-rose-300'
                    }`}
                  >
                    {item.isCorrect ? 'CORRECT (+10)' : item.status === 'TIMEOUT' ? 'TIMED OUT' : 'INCORRECT'}
                  </span>
                </div>
                <p className="mt-2 text-sm font-medium text-white">{item.questionText}</p>
                <div className="mt-2 grid gap-1 text-xs">
                  <div className="text-slate-300">
                    Your Answer:{' '}
                    <span className={item.isCorrect ? 'text-emerald-300' : 'text-rose-300'}>
                      {item.selectedOptionText || 'Unanswered (Timer Expired)'}
                    </span>
                  </div>
                  <div className="text-emerald-300">
                    Correct Answer: <strong>{item.correctOptionText}</strong>
                  </div>
                  <p className="mt-1 text-slate-400">{item.explanation}</p>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <p className="mt-2 text-xs text-slate-400">
            Correct answers remain locked during the live event to protect integrity. Once the event
            administrator enables Answer Review, refresh this page to study explanations.
          </p>
        )}
      </section>
    </main>
  );
}
