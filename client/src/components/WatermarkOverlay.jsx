import { useEffect, useState } from 'react';

export default function WatermarkOverlay({ participantCode, fullName, questionNumber }) {
  const formatStamp = () =>
    new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const [stamp, setStamp] = useState(formatStamp);

  useEffect(() => {
    setStamp(formatStamp());
    const timer = setInterval(() => {
      setStamp(formatStamp());
    }, 15_000);
    return () => clearInterval(timer);
  }, [questionNumber]);

  const qTag = questionNumber ? ` • Q${questionNumber}` : '';
  const label = `${participantCode || 'DETECTIVE'} • ${fullName || 'PARTICIPANT'}${qTag} • ${stamp}`;
  const cells = Array.from({ length: 12 }, (_, idx) => idx);

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-30 overflow-hidden select-none opacity-[0.065]"
    >
      <div className="grid h-full w-full -rotate-18 scale-125 grid-cols-2 gap-12 sm:grid-cols-3">
        {cells.map((cell) => (
          <div
            key={cell}
            className="flex items-center justify-center text-center font-mono-code text-xs font-semibold tracking-widest text-cyan-200 sm:text-sm"
          >
            {label}
          </div>
        ))}
      </div>
    </div>
  );
}
