export default function CountdownRing({ secondsLeft, totalSeconds = 30 }) {
  const clamped = Math.max(0, Math.min(totalSeconds, secondsLeft));
  const radius = 36;
  const circumference = 2 * Math.PI * radius;
  const progress = totalSeconds > 0 ? clamped / totalSeconds : 0;
  const dashOffset = circumference * (1 - progress);

  const isCritical = clamped <= 5 && clamped > 0;
  const isWarning = clamped <= 15 && clamped > 5;

  const strokeColor = isCritical
    ? '#F43F5E'
    : isWarning
      ? '#F59E0B'
      : '#00E5FF';

  const textColor = isCritical
    ? 'text-rose-400'
    : isWarning
      ? 'text-amber-300'
      : 'text-cyan-300';

  const badgeLabel = isCritical
    ? 'CRITICAL'
    : isWarning
      ? 'HURRY'
      : 'ACTIVE';

  return (
    <div
      className={`flex items-center gap-3 rounded-2xl border px-3.5 py-2 transition-all ${
        isCritical
          ? 'animate-critical-timer border-rose-500/60 bg-rose-950/40'
          : isWarning
            ? 'border-amber-400/50 bg-amber-950/30'
            : 'border-cyan-400/30 bg-slate-900/70'
      }`}
    >
      <div className="relative flex h-16 w-16 items-center justify-center">
        <svg className="h-16 w-16 -rotate-90" viewBox="0 0 88 88">
          <circle
            cx="44"
            cy="44"
            r={radius}
            fill="none"
            stroke="rgba(148, 163, 184, 0.16)"
            strokeWidth="6"
          />
          <circle
            cx="44"
            cy="44"
            r={radius}
            fill="none"
            stroke={strokeColor}
            strokeWidth="6"
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
            style={{ transition: 'stroke-dashoffset 0.35s linear, stroke 0.25s ease' }}
          />
        </svg>
        <span className={`font-mono-code absolute text-xl font-bold ${textColor}`}>
          {clamped}s
        </span>
      </div>
      <div className="hidden sm:block">
        <div className="text-[10px] font-semibold tracking-widest text-slate-400 uppercase">
          Challenge Timer
        </div>
        <div className={`font-mono-code text-xs font-bold ${textColor}`}>{badgeLabel}</div>
        <div className="text-[11px] text-slate-400">Auto-advances at 0s</div>
      </div>
    </div>
  );
}
