import React, { useEffect, useRef, useState } from 'react';
import { Gift, Snowflake, PartyPopper, RefreshCw, X } from 'lucide-react';
import {
  PineBranchCorner,
  SantaTrainIllustration,
  SnowdriftWave,
} from './FestiveArt';
import {
  NEW_YEAR_THEME_CONFIG,
  isNewYearThemeActive,
  isNewYearEffectsMuted,
  setNewYearEffectsMuted,
  isNewYearBannerDismissed,
  setNewYearBannerDismissed,
  getDailyFestiveQuote,
  getCountdownToNewYear,
  triggerNewYearConfetti,
  consumeLoginCelebrationPending,
} from '../../constants/seasonalTheme';

const PARTICLES = [
  { id: 1, left: '3%', delay: '0s', duration: '13s', size: 7, kind: 'snow', opacity: 0.6 },
  { id: 2, left: '8%', delay: '2.8s', duration: '15s', size: 6, kind: 'gold', opacity: 0.75 },
  { id: 3, left: '14%', delay: '1.2s', duration: '12s', size: 6, kind: 'red', opacity: 0.6 },
  { id: 4, left: '20%', delay: '5.5s', duration: '14s', size: 8, kind: 'snow', opacity: 0.55 },
  { id: 5, left: '26%', delay: '2.1s', duration: '16s', size: 6, kind: 'emerald', opacity: 0.65 },
  { id: 6, left: '32%', delay: '6.8s', duration: '12s', size: 6, kind: 'snow', opacity: 0.5 },
  { id: 7, left: '38%', delay: '0.7s', duration: '14s', size: 7, kind: 'gold', opacity: 0.7 },
  { id: 8, left: '44%', delay: '4.3s', duration: '13s', size: 6, kind: 'snow', opacity: 0.55 },
  { id: 9, left: '50%', delay: '7.6s', duration: '15s', size: 6, kind: 'red', opacity: 0.6 },
  { id: 10, left: '56%', delay: '1.7s', duration: '12s', size: 8, kind: 'snow', opacity: 0.6 },
  { id: 11, left: '62%', delay: '5.0s', duration: '15s', size: 6, kind: 'gold', opacity: 0.75 },
  { id: 12, left: '68%', delay: '3.2s', duration: '14s', size: 6, kind: 'emerald', opacity: 0.6 },
  { id: 13, left: '74%', delay: '8.4s', duration: '11s', size: 7, kind: 'snow', opacity: 0.55 },
  { id: 14, left: '80%', delay: '2.0s', duration: '16s', size: 6, kind: 'gold', opacity: 0.7 },
  { id: 15, left: '86%', delay: '6.1s', duration: '13s', size: 6, kind: 'red', opacity: 0.6 },
  { id: 16, left: '92%', delay: '3.9s', duration: '15s', size: 7, kind: 'snow', opacity: 0.6 },
  { id: 17, left: '96%', delay: '7.2s', duration: '12s', size: 6, kind: 'emerald', opacity: 0.65 },
];

const FAIRY_BULBS = [
  { x: 40, y: 15, color: '#EF4444', glow: 'rgba(239,68,68,0.85)', delay: '0s' },
  { x: 115, y: 22, color: '#FACC15', glow: 'rgba(250,204,21,0.9)', delay: '0.4s' },
  { x: 190, y: 17, color: '#10B981', glow: 'rgba(16,185,129,0.85)', delay: '0.8s' },
  { x: 265, y: 12, color: '#F472B6', glow: 'rgba(244,114,182,0.85)', delay: '1.2s' },
  { x: 340, y: 20, color: '#38BDF8', glow: 'rgba(56,189,248,0.85)', delay: '0.2s' },
  { x: 415, y: 23, color: '#EF4444', glow: 'rgba(239,68,68,0.85)', delay: '0.9s' },
  { x: 490, y: 15, color: '#FACC15', glow: 'rgba(250,204,21,0.9)', delay: '1.5s' },
  { x: 565, y: 12, color: '#10B981', glow: 'rgba(16,185,129,0.85)', delay: '0.5s' },
  { x: 640, y: 21, color: '#F472B6', glow: 'rgba(244,114,182,0.85)', delay: '1.1s' },
  { x: 715, y: 22, color: '#38BDF8', glow: 'rgba(56,189,248,0.85)', delay: '0.3s' },
  { x: 790, y: 14, color: '#EF4444', glow: 'rgba(239,68,68,0.85)', delay: '1.4s' },
  { x: 865, y: 13, color: '#FACC15', glow: 'rgba(250,204,21,0.9)', delay: '0.7s' },
  { x: 940, y: 22, color: '#10B981', glow: 'rgba(16,185,129,0.85)', delay: '1.0s' },
  { x: 1015, y: 20, color: '#F472B6', glow: 'rgba(244,114,182,0.85)', delay: '0.1s' },
  { x: 1090, y: 13, color: '#38BDF8', glow: 'rgba(56,189,248,0.85)', delay: '1.3s' },
  { x: 1165, y: 18, color: '#EF4444', glow: 'rgba(239,68,68,0.85)', delay: '0.6s' },
  { x: 1240, y: 22, color: '#FACC15', glow: 'rgba(250,204,21,0.9)', delay: '1.6s' },
  { x: 1315, y: 15, color: '#10B981', glow: 'rgba(16,185,129,0.85)', delay: '0.2s' },
  { x: 1390, y: 16, color: '#F472B6', glow: 'rgba(244,114,182,0.85)', delay: '0.9s' },
];

const CONFETTI_COLORS = ['#EF4444', '#FACC15', '#10B981', '#F472B6', '#38BDF8', '#FB923C', '#FFFFFF'];

export function useNewYearTheme() {
  const [state, setState] = useState(() => ({
    active: isNewYearThemeActive(),
    muted: isNewYearEffectsMuted(),
    bannerDismissed: isNewYearBannerDismissed(),
  }));

  useEffect(() => {
    const sync = () => {
      setState({
        active: isNewYearThemeActive(),
        muted: isNewYearEffectsMuted(),
        bannerDismissed: isNewYearBannerDismissed(),
      });
    };

    window.addEventListener('elwazeer:seasonal-theme-change', sync);
    const interval = setInterval(sync, 60_000);
    return () => {
      window.removeEventListener('elwazeer:seasonal-theme-change', sync);
      clearInterval(interval);
    };
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    if (state.active) {
      root.classList.add('new-year-theme');
    } else {
      root.classList.remove('new-year-theme');
    }
    return () => {
      root.classList.remove('new-year-theme');
    };
  }, [state.active]);

  return state;
}

export function SantaHatIcon({ className = 'w-6 h-6' }) {
  return (
    <svg
      viewBox="0 0 40 32"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={`pointer-events-none select-none drop-shadow-md ${className}`}
      aria-hidden="true"
    >
      {/* Red cap body */}
      <path
        d="M5 23C6.5 11 15 4 25 5C30.5 5.6 34 9.5 35 14C31.5 11.8 28 11.5 24.5 13C21 14.5 19.5 19 20 23H5Z"
        fill="#DC2626"
        stroke="#991B1B"
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
      {/* Subtle highlight */}
      <path
        d="M10 18C11.5 12 16 8.5 22.5 8"
        stroke="#FCA5A5"
        strokeWidth="1.6"
        strokeLinecap="round"
        opacity="0.6"
      />
      {/* White fluffy brim */}
      <rect x="3" y="21" width="20" height="6.5" rx="3.25" fill="#FFFFFF" stroke="#E5E7EB" strokeWidth="1" />
      {/* White pom-pom */}
      <circle cx="34.5" cy="14.5" r="3.8" fill="#FFFFFF" stroke="#E5E7EB" strokeWidth="1" />
    </svg>
  );
}

export function FairyLightsString() {
  const { active, muted } = useNewYearTheme();
  if (!active || muted) return null;

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed top-0 inset-x-0 z-[95] h-9 overflow-hidden no-print print:hidden new-year-lights-layer"
    >
      <svg
        viewBox="0 0 1440 36"
        preserveAspectRatio="none"
        className="w-full h-9"
        xmlns="http://www.w3.org/2000/svg"
      >
        {/* Scalloped dark wire */}
        <path
          d="M0 6 Q 115 26, 265 10 T 565 10 T 865 11 T 1165 16 T 1440 8"
          fill="none"
          stroke="rgba(30, 30, 30, 0.55)"
          strokeWidth="2"
        />
        {FAIRY_BULBS.map((bulb, i) => (
          <g key={i} className="new-year-bulb" style={{ animationDelay: bulb.delay }}>
            {/* Socket */}
            <rect x={bulb.x - 2.5} y={bulb.y - 4} width="5" height="4" rx="1" fill="#27272A" />
            {/* Soft glow halo */}
            <circle cx={bulb.x} cy={bulb.y + 4} r="8.5" fill={bulb.glow} opacity="0.28" />
            {/* Bulb glass */}
            <ellipse cx={bulb.x} cy={bulb.y + 4} rx="4.2" ry="5.6" fill={bulb.color} />
            {/* Specular dot */}
            <circle cx={bulb.x - 1.3} cy={bulb.y + 2.4} r="1.1" fill="#FFFFFF" opacity="0.8" />
          </g>
        ))}
      </svg>
    </div>
  );
}

export function NewYearConfettiHost({ checkLoginCelebration = false }) {
  const { active } = useNewYearTheme();
  const canvasRef = useRef(null);

  useEffect(() => {
    if (!active) return undefined;

    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;

    let pieces = [];
    let rafId = null;

    const resize = () => {
      canvas.width = window.innerWidth;
      canvas.height = window.innerHeight;
    };
    resize();
    window.addEventListener('resize', resize);

    const spawnBurst = () => {
      if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        return;
      }
      const w = canvas.width;
      const count = 90;
      for (let i = 0; i < count; i += 1) {
        const fromLeft = i % 2 === 0;
        pieces.push({
          x: fromLeft ? w * 0.12 : w * 0.88,
          y: 28,
          vx: (fromLeft ? 1 : -1) * (2.5 + Math.random() * 8.5) + (Math.random() - 0.5) * 4,
          vy: -(3 + Math.random() * 7),
          gravity: 0.22 + Math.random() * 0.1,
          size: 5 + Math.random() * 6,
          color: CONFETTI_COLORS[Math.floor(Math.random() * CONFETTI_COLORS.length)],
          rotation: Math.random() * Math.PI * 2,
          vRot: (Math.random() - 0.5) * 0.25,
          life: 1,
          decay: 0.006 + Math.random() * 0.005,
          shape: i % 3 === 0 ? 'circle' : 'rect',
        });
      }
      if (!rafId) {
        rafId = requestAnimationFrame(tick);
      }
    };

    const tick = () => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      pieces = pieces.filter((p) => p.life > 0 && p.y < canvas.height + 30);

      for (const p of pieces) {
        p.x += p.vx;
        p.y += p.vy;
        p.vy += p.gravity;
        p.vx *= 0.99;
        p.rotation += p.vRot;
        p.life -= p.decay;

        ctx.save();
        ctx.globalAlpha = Math.max(0, p.life);
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rotation);
        ctx.fillStyle = p.color;
        if (p.shape === 'circle') {
          ctx.beginPath();
          ctx.arc(0, 0, p.size * 0.45, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.fillRect(-p.size / 2, -p.size / 3, p.size, p.size * 0.65);
        }
        ctx.restore();
      }

      if (pieces.length > 0) {
        rafId = requestAnimationFrame(tick);
      } else {
        rafId = null;
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
    };

    window.addEventListener('elwazeer:new-year-confetti', spawnBurst);

    if (checkLoginCelebration && consumeLoginCelebrationPending()) {
      setTimeout(spawnBurst, 280);
    }

    return () => {
      window.removeEventListener('elwazeer:new-year-confetti', spawnBurst);
      window.removeEventListener('resize', resize);
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [active, checkLoginCelebration]);

  if (!active) return null;

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-[120] no-print print:hidden"
    />
  );
}

export function NewYearCountdownPill({ compact = false }) {
  const [countdown, setCountdown] = useState(() => getCountdownToNewYear());

  useEffect(() => {
    const timer = setInterval(() => {
      setCountdown(getCountdownToNewYear());
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  if (countdown.isNewYearReached) {
    return (
      <span className="inline-flex items-center gap-2 px-4 py-1.5 rounded-full bg-gradient-to-r from-[#854D0E] via-[#D4AF37] to-[#854D0E] border border-[#FEF08A]/70 text-[#18120B] text-xs sm:text-sm font-black shadow-lg">
        <span>🎉</span>
        <span>أهلاً {NEW_YEAR_THEME_CONFIG.targetYear}! كل عام وأنتم بخير</span>
      </span>
    );
  }

  const pad = (n) => String(n).padStart(2, '0');
  const units = [
    { value: pad(countdown.days), label: 'DAYS' },
    { value: pad(countdown.hours), label: 'HRS' },
    { value: pad(countdown.minutes), label: 'MIN' },
    { value: pad(countdown.seconds), label: 'SEC', highlight: true },
  ];

  if (compact) {
    return (
      <div
        dir="ltr"
        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-gradient-to-b from-[#1D1914] to-[#0D0B09] border border-[#D4AF37]/55 shadow-[inset_0_1px_0_rgba(254,240,138,0.2),0_3px_10px_rgba(0,0,0,0.35)]"
        title={`العد التنازلي لعام ${NEW_YEAR_THEME_CONFIG.targetYear}`}
      >
        <span className="px-1.5 py-0.5 rounded-md bg-gradient-to-b from-[#FDE047] to-[#B45309] text-[#18120B] font-black text-[10px] tracking-wider shadow-sm">
          {NEW_YEAR_THEME_CONFIG.targetYear}
        </span>
        <div className="flex items-center gap-1">
          {units.map((u, idx) => (
            <React.Fragment key={u.label}>
              <div className="flex flex-col items-center px-1.5 py-0.5 rounded-md bg-white/[0.04] border border-[#D4AF37]/25 min-w-[30px]">
                <span
                  className={`font-mono font-black text-xs leading-none tabular-nums ${
                    u.highlight ? 'text-[#FDE047]' : 'text-[#FFFBEB]'
                  }`}
                >
                  {u.value}
                </span>
                <span className="text-[7px] font-bold tracking-widest text-[#D4AF37]/85 mt-0.5">
                  {u.label}
                </span>
              </div>
              {idx < units.length - 1 && (
                <span className="text-[#D4AF37]/60 font-bold text-xs leading-none">:</span>
              )}
            </React.Fragment>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div
      dir="ltr"
      className="inline-flex items-center gap-2.5 px-3.5 py-2 rounded-2xl bg-gradient-to-b from-[#1F1B15] via-[#13100D] to-[#0A0907] border border-[#D4AF37]/65 shadow-[inset_0_1px_0_rgba(254,240,138,0.28),0_10px_28px_rgba(0,0,0,0.5)]"
      title={`العد التنازلي لعام ${NEW_YEAR_THEME_CONFIG.targetYear}`}
    >
      <div className="flex flex-col items-center justify-center px-2.5 py-1.5 rounded-xl bg-gradient-to-b from-[#FEF08A] via-[#D4AF37] to-[#92400E] text-[#18120B] shadow-md border border-[#FEF9C3]/60">
        <span className="text-[8px] font-extrabold tracking-[0.2em] uppercase leading-none opacity-80">
          NEW YEAR
        </span>
        <span className="text-sm sm:text-base font-black tracking-wider leading-tight">
          {NEW_YEAR_THEME_CONFIG.targetYear}
        </span>
      </div>

      <div className="flex items-center gap-1.5 sm:gap-2">
        {units.map((u, idx) => (
          <React.Fragment key={u.label}>
            <div className="flex flex-col items-center justify-center px-2.5 sm:px-3 py-1.5 rounded-xl bg-gradient-to-b from-[#29231B] to-[#14110D] border border-[#D4AF37]/40 shadow-[inset_0_1px_0_rgba(255,255,255,0.08)] min-w-[46px] sm:min-w-[54px]">
              <span
                className={`font-mono font-black text-lg sm:text-xl leading-none tabular-nums tracking-tight drop-shadow-[0_1px_6px_rgba(212,175,55,0.35)] ${
                  u.highlight ? 'text-[#FDE047]' : 'text-[#FFFDF5]'
                }`}
              >
                {u.value}
              </span>
              <span className="text-[8px] sm:text-[9px] font-extrabold tracking-[0.18em] text-[#D4AF37] mt-1">
                {u.label}
              </span>
            </div>
            {idx < units.length - 1 && (
              <span className="text-[#D4AF37]/75 font-black text-base sm:text-lg leading-none -mx-0.5">
                :
              </span>
            )}
          </React.Fragment>
        ))}
      </div>
    </div>
  );
}

export function NewYearSnowfall({ variant = 'light' }) {
  const { active, muted } = useNewYearTheme();
  if (!active || muted) return null;

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-[90] overflow-hidden no-print print:hidden new-year-snow-layer"
    >
      {PARTICLES.map((p) => {
        let kindClass = variant === 'dark' ? 'new-year-particle--snow-dark' : 'new-year-particle--snow-light';
        if (p.kind === 'gold') kindClass = 'new-year-particle--gold';
        else if (p.kind === 'red') kindClass = 'new-year-particle--red';
        else if (p.kind === 'emerald') kindClass = 'new-year-particle--emerald';

        return (
          <span
            key={p.id}
            className={`new-year-particle ${kindClass}`}
            style={{
              left: p.left,
              width: `${p.size}px`,
              height: `${p.size}px`,
              opacity: p.opacity,
              animationDelay: p.delay,
              animationDuration: p.duration,
            }}
          />
        );
      })}
    </div>
  );
}

export function NewYearBanner() {
  const { active, muted, bannerDismissed } = useNewYearTheme();
  const [quoteOffset, setQuoteOffset] = useState(0);

  if (!active || bannerDismissed) return null;

  const quote = getDailyFestiveQuote(new Date(), quoteOffset);

  return (
    <div className="no-print print:hidden px-4 sm:px-6 lg:px-8 pt-4 max-w-[1600px] w-full mx-auto">
      <div className="relative overflow-hidden rounded-2xl border border-[#FCA5A5]/40 festive-red-snowflake-bg text-white shadow-lg">
        {/* Hanging pine branch & baubles in top corners */}
        <PineBranchCorner className="hidden lg:block absolute -top-2 -left-2 w-32 opacity-90" />
        <PineBranchCorner flip className="hidden lg:block absolute -top-2 -right-2 w-32 opacity-90" />

        {/* Main banner content */}
        <div className="relative z-10 px-4 sm:px-6 pt-3 pb-7 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0 flex-1">
            <span className="inline-flex items-center justify-center w-9 h-9 rounded-xl bg-white/15 border border-[#FACC15]/60 text-[#FDE047] shrink-0 shadow-sm backdrop-blur-sm">
              <Gift className="w-4 h-4" />
            </span>
            <div className="flex flex-col sm:flex-row sm:items-center gap-1 sm:gap-2.5 min-w-0">
              <span className="font-extrabold text-xs sm:text-sm text-[#FEF08A] shrink-0 drop-shadow-sm">
                سنة جديدة سعيدة {NEW_YEAR_THEME_CONFIG.targetYear} 🎄
              </span>
              <span className="text-white/40 hidden sm:inline">•</span>
              <span className="text-xs sm:text-sm text-white/95 font-medium truncate" title={quote}>
                {quote}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0 flex-wrap">
            <NewYearCountdownPill compact />

            <button
              type="button"
              onClick={() => setQuoteOffset((prev) => prev + 1)}
              title="رسالة تحفيزية أخرى"
              className="p-1.5 rounded-lg border border-white/25 bg-black/20 text-[#FEF08A] hover:bg-black/35 transition-colors cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              onClick={triggerNewYearConfetti}
              title="أطلق الكونفيتي الاحتفالي!"
              className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg text-xs font-extrabold bg-gradient-to-r from-[#15803D] to-[#16A34A] border border-[#86EFAC]/50 text-white hover:brightness-110 active:scale-95 transition-all shadow-sm cursor-pointer"
            >
              <PartyPopper className="w-3.5 h-3.5 text-[#FEF08A]" />
              <span>احتفل 🎉</span>
            </button>

            <button
              type="button"
              onClick={() => setNewYearEffectsMuted(!muted)}
              title={muted ? 'تفعيل الأضواء والثلج' : 'إيقاف الأضواء والثلج'}
              className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg text-xs font-semibold border transition-colors cursor-pointer ${
                muted
                  ? 'border-white/25 text-white/70 hover:bg-white/10'
                  : 'border-white/40 bg-white/15 text-white hover:bg-white/25'
              }`}
            >
              <Snowflake className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              onClick={() => setNewYearBannerDismissed(true)}
              title="إخفاء الشريط"
              aria-label="إخفاء شريط السنة الجديدة"
              className="p-1 rounded-lg text-white/80 hover:text-white hover:bg-white/15 transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Mini Santa Train riding on the snowdrift */}
        <div className="hidden xl:block absolute bottom-2 left-1/2 -translate-x-1/2 z-10 pointer-events-none opacity-95">
          <SantaTrainIllustration className="h-11 w-auto" />
        </div>

        {/* Fluffy Scalloped Snowdrift Edge */}
        <div className="absolute bottom-0 inset-x-0 z-20 pointer-events-none">
          <SnowdriftWave fill="#F8F2E4" className="w-full h-5" />
        </div>
      </div>
    </div>
  );
}

export function NewYearAuthBadge() {
  const { active } = useNewYearTheme();
  const [quoteOffset, setQuoteOffset] = useState(0);

  if (!active) return null;

  const quote = getDailyFestiveQuote(new Date(), quoteOffset);

  return (
    <div className="pointer-events-auto flex flex-col items-center gap-2 px-3">
      {/* Luxury Obsidian & Gold Countdown Watch Bar */}
      <div className="flex flex-wrap items-center justify-center gap-2.5">
        <NewYearCountdownPill />
        <button
          type="button"
          onClick={triggerNewYearConfetti}
          className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-2xl bg-gradient-to-b from-[#16A34A] to-[#14532D] border border-[#D4AF37]/60 text-[#FEF9C3] text-xs sm:text-sm font-extrabold hover:brightness-110 active:scale-95 transition-all cursor-pointer shadow-[0_8px_22px_rgba(0,0,0,0.45)]"
          title="احتفل الآن!"
        >
          <PartyPopper className="w-4 h-4 text-[#FDE047]" />
          <span>احتفل 🎉</span>
        </button>
      </div>

      {/* Greeting + Daily Quote */}
      <button
        type="button"
        onClick={() => setQuoteOffset((prev) => prev + 1)}
        dir="rtl"
        title="اضغط لعرض عبارة تحفيزية أخرى"
        className="inline-flex items-center gap-2 text-[11px] sm:text-xs text-[#FFFBEB] bg-[#14110D]/80 hover:bg-[#1F1B15]/95 border border-[#D4AF37]/40 backdrop-blur-md px-4 py-1 rounded-full transition-colors cursor-pointer shadow-md"
      >
        <Gift className="w-3.5 h-3.5 text-[#FDE047] shrink-0" />
        <span className="font-bold text-[#FDE047] shrink-0">سنة جديدة سعيدة {NEW_YEAR_THEME_CONFIG.targetYear}</span>
        <span className="text-[#D4AF37]/50">•</span>
        <span>{quote}</span>
      </button>
    </div>
  );
}
