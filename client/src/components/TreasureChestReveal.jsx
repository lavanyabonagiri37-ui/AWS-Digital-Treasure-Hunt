import { useEffect, useState } from 'react';
import { Award, Sparkles } from 'lucide-react';

export default function TreasureChestReveal({ score, achievementLevel, participantName }) {
  const [opened, setOpened] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setOpened(true), 450);
    return () => clearTimeout(timer);
  }, []);

  const badgeStyles = {
    'Cloud Master': 'from-cyan-400 via-sky-300 to-purple-400 text-slate-950',
    'Cloud Explorer': 'from-blue-400 to-cyan-400 text-slate-950',
    'Cloud Adventurer': 'from-purple-500 to-indigo-400 text-white',
    'Cloud Beginner': 'from-slate-600 to-slate-500 text-white',
  };

  const personalizedMsg =
    score >= 90
      ? `Outstanding work, Detective ${participantName}! You decoded almost every AWS relic and conquered the Cloud Citadel.`
      : score >= 70
        ? `Great expedition, Detective ${participantName}! You navigated the AWS cloud architecture and unlocked the vault.`
        : score >= 50
          ? `Solid run, Detective ${participantName}! You uncovered core cloud clues and reached the Treasure Core.`
          : `Expedition logged, Detective ${participantName}! Keep exploring AWS services to sharpen your cloud mastery.`;

  return (
    <div className="relative overflow-hidden rounded-3xl border border-cyan-400/25 bg-gradient-to-b from-slate-900/90 via-[#0A132D]/95 to-slate-950/95 p-6 text-center sm:p-8">
      {/* Ambient radial burst */}
      <div
        className={`pointer-events-none absolute inset-0 transition-opacity duration-1000 ${
          opened ? 'opacity-100' : 'opacity-0'
        }`}
        style={{
          background:
            'radial-gradient(circle at 50% 35%, rgba(0, 229, 255, 0.24), rgba(108, 59, 255, 0.14) 45%, transparent 70%)',
        }}
      />

      {/* Animated SVG Treasure Chest */}
      <div className="relative mx-auto mb-4 flex h-36 w-44 items-center justify-center">
        <svg viewBox="0 0 180 140" className="h-36 w-44 drop-shadow-[0_12px_28px_rgba(0,229,255,0.28)]">
          {/* Glowing Cloud Gem inside chest */}
          <g
            style={{
              opacity: opened ? 1 : 0,
              transform: opened ? 'translateY(-14px) scale(1)' : 'translateY(10px) scale(0.6)',
              transformOrigin: '90px 70px',
              transition: 'all 0.8s cubic-bezier(0.16, 1, 0.3, 1)',
            }}
          >
            <polygon
              points="90,20 112,42 90,64 68,42"
              fill="url(#gemGrad)"
              stroke="#A5F3FC"
              strokeWidth="2"
            />
            <circle cx="62" cy="30" r="2.5" fill="#00E5FF" />
            <circle cx="118" cy="28" r="3" fill="#A855F7" />
            <circle cx="90" cy="10" r="2" fill="#E0F2FE" />
          </g>

          {/* Chest Base */}
          <rect
            x="34"
            y="68"
            width="112"
            height="54"
            rx="10"
            fill="#1E293B"
            stroke="#00E5FF"
            strokeWidth="2.5"
          />
          <rect x="44" y="76" width="92" height="38" rx="6" fill="#0F172A" />
          <rect x="82" y="68" width="16" height="54" fill="#38BDF8" opacity="0.3" />

          {/* Chest Lid (rotates open) */}
          <g
            style={{
              transform: opened ? 'translateY(-16px) rotate(-18deg)' : 'translateY(0px) rotate(0deg)',
              transformOrigin: '40px 68px',
              transition: 'transform 0.75s cubic-bezier(0.16, 1, 0.3, 1)',
            }}
          >
            <path
              d="M32 68 C32 42, 148 42, 148 68 Z"
              fill="#312E81"
              stroke="#38BDF8"
              strokeWidth="2.5"
            />
            <rect x="82" y="48" width="16" height="20" rx="3" fill="#00E5FF" />
          </g>

          {/* Lock clasp */}
          <circle cx="90" cy="86" r="7" fill="#00E5FF" />
          <circle cx="90" cy="86" r="3" fill="#060B19" />

          <defs>
            <linearGradient id="gemGrad" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="#00E5FF" />
              <stop offset="55%" stopColor="#3B82F6" />
              <stop offset="100%" stopColor="#A855F7" />
            </linearGradient>
          </defs>
        </svg>
      </div>

      <div className="relative z-10 flex flex-col items-center gap-3">
        <div
          className={`inline-flex items-center gap-2 rounded-full bg-gradient-to-r px-4 py-1.5 text-sm font-bold shadow-lg ${
            badgeStyles[achievementLevel] || badgeStyles['Cloud Beginner']
          }`}
        >
          <Award className="h-4 w-4" />
          <span>{achievementLevel}</span>
        </div>

        <div className="flex items-baseline justify-center gap-1.5">
          <span className="font-display bg-gradient-to-r from-cyan-300 via-white to-purple-300 bg-clip-text text-5xl font-bold text-transparent sm:text-6xl">
            {score}
          </span>
          <span className="font-mono-code text-xl text-slate-400">/ 100</span>
        </div>

        <p className="max-w-xl text-sm leading-relaxed text-slate-300 sm:text-base">
          <Sparkles className="mr-1.5 inline h-4 w-4 text-cyan-400" />
          {personalizedMsg}
        </p>
      </div>
    </div>
  );
}
