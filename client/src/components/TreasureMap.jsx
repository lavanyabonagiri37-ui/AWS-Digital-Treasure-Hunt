import { CheckCircle2, Clock, Compass, Lock, Sparkles } from 'lucide-react';

export default function TreasureMap({ steps = [], currentIndex = 0 }) {
  const completedCount = steps.filter((s) => s.status === 'ANSWERED' || s.status === 'TIMEOUT').length;
  const pct = Math.round(((currentIndex + 1) / Math.max(steps.length || 10, 1)) * 100);

  return (
    <div className="glass-panel rounded-2xl p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Compass className="h-4 w-4 text-cyan-400" />
          <span className="font-display text-xs font-semibold tracking-wider text-cyan-300 uppercase">
            Cloud Treasure Map • Mission Progress
          </span>
        </div>
        <span className="font-mono-code text-xs text-slate-300">
          Stage {Math.min(currentIndex + 1, Math.max(steps.length, 1))} / {Math.max(steps.length, 1)} ({completedCount} Unlocked)
        </span>
      </div>

      {/* Linear glowing bar */}
      <div className="mb-4 h-2 w-full overflow-hidden rounded-full bg-slate-800/90">
        <div
          className="h-full rounded-full bg-gradient-to-r from-cyan-400 via-blue-500 to-purple-500 transition-all duration-500"
          style={{ width: `${pct}%` }}
        />
      </div>

      {/* 10 Level Nodes */}
      <div className="grid grid-cols-5 gap-2 sm:grid-cols-10">
        {steps.map((step) => {
          const isCurrent = step.index === currentIndex;
          const isAnswered = step.status === 'ANSWERED';
          const isTimeout = step.status === 'TIMEOUT';

          return (
            <div
              key={step.index}
              title={`Level ${step.level.level}: ${step.level.name}`}
              className={`group relative flex flex-col items-center rounded-xl border px-1.5 py-2 text-center transition-all ${
                isCurrent
                  ? 'border-cyan-400 bg-cyan-500/15 shadow-[0_0_20px_rgba(0,229,255,0.25)]'
                  : isAnswered
                    ? 'border-emerald-400/40 bg-emerald-500/10'
                    : isTimeout
                      ? 'border-amber-400/40 bg-amber-500/10'
                      : 'border-slate-700/60 bg-slate-900/50 opacity-65'
              }`}
            >
              <div className="mb-1">
                {isCurrent ? (
                  <Sparkles className="h-4 w-4 animate-pulse text-cyan-300" />
                ) : isAnswered ? (
                  <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                ) : isTimeout ? (
                  <Clock className="h-4 w-4 text-amber-400" />
                ) : (
                  <Lock className="h-3.5 w-3.5 text-slate-500" />
                )}
              </div>
              <span
                className={`font-mono-code text-[11px] font-bold ${
                  isCurrent ? 'text-cyan-200' : 'text-slate-300'
                }`}
              >
                L{step.index + 1}
              </span>
              <span className="mt-0.5 hidden truncate text-[9px] text-slate-400 lg:block max-w-full">
                {step.level.name.replace('The ', '')}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
