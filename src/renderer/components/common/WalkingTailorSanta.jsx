import React, { useEffect, useRef, useState } from 'react';
import { useNewYearTheme } from './NewYearOverlay';
import { triggerNewYearConfetti } from '../../constants/seasonalTheme';

const SANTA_SUITS = [
  {
    id: 'black-tuxedo',
    name: 'التوكسيدو الملكي',
    jacket: '#18181B',
    lapel: '#27272A',
    pants: '#111113',
    shirt: '#FFFFFF',
    tie: '#DC2626',
    pocketSquare: '#FACC15',
    buttons: '#FACC15',
    quote: 'إيه رأيكم في التوكسيدو الملكي؟ 🎩',
  },
  {
    id: 'crimson-classic',
    name: 'بدلة الكريسماس الحمراء',
    jacket: '#B91C1C',
    lapel: '#7F1D1D',
    pants: '#18181B',
    shirt: '#FFFBEB',
    tie: '#15803D',
    pocketSquare: '#FDE047',
    buttons: '#FDE047',
    quote: 'البدلة الحمراء شيك أوي على رأس السنة! 🎄',
  },
  {
    id: 'emerald-gala',
    name: 'بدلة الزمرد الأخضر',
    jacket: '#15803D',
    lapel: '#064E3B',
    pants: '#14261C',
    shirt: '#FFFFFF',
    tie: '#F59E0B',
    pocketSquare: '#FFFFFF',
    buttons: '#FACC15',
    quote: 'بدلة الزمرد دي تحفة من دار بيبون! 👔',
  },
  {
    id: 'royal-navy',
    name: 'البدلة الكحلي الفاخرة',
    jacket: '#1E3A8A',
    lapel: '#172554',
    pants: '#172554',
    shirt: '#F8FAFC',
    tie: '#BE123C',
    pocketSquare: '#F8FAFC',
    buttons: '#E2E8F0',
    quote: 'مقاس مظبوط ١٠٠٪ وتفصيل على الشعرة! ✂️',
  },
  {
    id: 'ivory-tuxedo',
    name: 'بدلة السهرة البيضاء',
    jacket: '#FAF7F0',
    lapel: '#18181B',
    pants: '#18181B',
    shirt: '#FFFFFF',
    tie: '#18181B',
    pocketSquare: '#DC2626',
    buttons: '#D4AF37',
    quote: 'جاهز لسهرة 2027 بأشيك بدلة! 🎉',
  },
];

const PLAYFUL_QUOTES = [
  'بروفة سريعة قبل ما السنة الجديدة تبدأ! 🎩',
  'كل بدلة هنا أحلى من التانية! 👔',
  'أحلى طقم من أتيليه بيبون! ✂️',
  'مين عايز يغيّر طقمه لـ 2027؟ 🎉',
];

function MiniSantaSVG({ suit, action }) {
  const isWalking = action === 'walk';
  const isJumping = action === 'jump' || action === 'change';
  const isWaving = action === 'wave';

  return (
    <svg
      viewBox="0 0 80 96"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={`w-16 h-20 drop-shadow-[0_4px_6px_rgba(0,0,0,0.28)] ${
        isWalking ? 'santa-walk-bob' : isJumping ? 'santa-jump' : ''
      }`}
      aria-hidden="true"
    >
      {/* Ground shadow */}
      <ellipse cx="40" cy="91" rx="18" ry="3.5" fill="rgba(0,0,0,0.2)" />

      {/* Left leg */}
      <g className={isWalking ? 'santa-leg-left' : ''} style={{ transformOrigin: '34px 66px' }}>
        <rect x="29" y="66" width="9" height="18" rx="4" fill={suit.pants} />
        <ellipse cx="35" cy="85" rx="6.5" ry="3.8" fill="#18181B" />
      </g>

      {/* Right leg */}
      <g className={isWalking ? 'santa-leg-right' : ''} style={{ transformOrigin: '46px 66px' }}>
        <rect x="42" y="66" width="9" height="18" rx="4" fill={suit.pants} />
        <ellipse cx="48" cy="85" rx="6.5" ry="3.8" fill="#18181B" />
      </g>

      {/* Left arm */}
      <g className={isWalking ? 'santa-arm-left' : ''} style={{ transformOrigin: '24px 48px' }}>
        <rect x="17" y="46" width="8.5" height="20" rx="4.2" fill={suit.jacket} transform="rotate(14 21 48)" />
        <circle cx="18.5" cy="65" r="3.6" fill="#FDE68A" />
      </g>

      {/* Right arm (waves when playing!) */}
      <g
        className={isWaving ? 'santa-arm-wave' : isWalking ? 'santa-arm-right' : ''}
        style={{ transformOrigin: '56px 48px' }}
      >
        <rect
          x="54.5"
          y="46"
          width="8.5"
          height="20"
          rx="4.2"
          fill={suit.jacket}
          transform={isWaving ? 'rotate(-135 58 48)' : 'rotate(-14 58 48)'}
        />
        <circle cx={isWaving ? '69' : '61.5'} cy={isWaving ? '34' : '65'} r="3.6" fill="#FDE68A" />
      </g>

      {/* Luxury Suit Jacket Torso */}
      <rect
        x="23"
        y="42"
        width="34"
        height="29"
        rx="10"
        fill={suit.jacket}
        stroke={suit.lapel}
        strokeWidth="1.2"
      />

      {/* Crisp White Shirt V-neck */}
      <polygon points="34,42 46,42 40,58" fill={suit.shirt} />

      {/* Tailored Suit Lapels */}
      <polygon points="34,42 29,46 37,58 40,56" fill={suit.lapel} />
      <polygon points="46,42 51,46 43,58 40,56" fill={suit.lapel} />

      {/* Festive Bow Tie */}
      <polygon points="40,47 34.5,44.5 34.5,49.5" fill={suit.tie} />
      <polygon points="40,47 45.5,44.5 45.5,49.5" fill={suit.tie} />
      <circle cx="40" cy="47" r="1.8" fill={suit.tie} />

      {/* Pocket Square */}
      <polygon points="48,51 53,51 51.5,47.5" fill={suit.pocketSquare} />
      <line x1="47.5" y1="51.5" x2="53.5" y2="51.5" stroke={suit.lapel} strokeWidth="1" />

      {/* Gold Suit Buttons */}
      <circle cx="40" cy="60.5" r="1.4" fill={suit.buttons} />
      <circle cx="40" cy="65.5" r="1.4" fill={suit.buttons} />

      {/* Santa Head */}
      <circle cx="40" cy="29" r="12.5" fill="#FDE68A" />
      {/* Rosy Cheeks */}
      <circle cx="33.5" cy="31.5" r="2.2" fill="#F87171" opacity="0.6" />
      <circle cx="46.5" cy="31.5" r="2.2" fill="#F87171" opacity="0.6" />
      {/* Eyes */}
      <circle cx="36" cy="27.5" r="1.6" fill="#18181B" />
      <circle cx="44" cy="27.5" r="1.6" fill="#18181B" />
      <circle cx="36.5" cy="27" r="0.5" fill="#FFFFFF" />
      <circle cx="44.5" cy="27" r="0.5" fill="#FFFFFF" />
      {/* Cute Round Nose */}
      <circle cx="40" cy="30.5" r="2" fill="#FB923C" />
      {/* Fluffy White Beard & Mustache */}
      <path
        d="M28.5 32 Q 40 48 51.5 32 Q 50 43.5 40 45 Q 30 43.5 28.5 32 Z"
        fill="#FFFFFF"
        stroke="#E5E7EB"
        strokeWidth="0.7"
      />
      <path d="M34 33 Q 37 31 40 33 Q 43 31 46 33" stroke="#E5E7EB" strokeWidth="1.2" fill="none" />
      {/* Happy Smile */}
      <path d="M37.5 35.5 Q 40 38 42.5 35.5" stroke="#B91C1C" strokeWidth="1.4" strokeLinecap="round" fill="none" />

      {/* Santa Hat */}
      <path
        d="M27 23 C 29 10, 44 6, 55 15 C 50 14, 47 17, 49 23 Z"
        fill="#DC2626"
        stroke="#991B1B"
        strokeWidth="1"
      />
      <rect x="26" y="20.5" width="27" height="5.5" rx="2.75" fill="#FFFFFF" stroke="#E5E7EB" strokeWidth="0.8" />
      <circle cx="56" cy="15.5" r="3.6" fill="#FFFFFF" stroke="#E5E7EB" strokeWidth="0.8" />
    </svg>
  );
}

export function WalkingTailorSanta() {
  const { active, muted } = useNewYearTheme();
  const [hidden, setHidden] = useState(false);
  const [suitIndex, setSuitIndex] = useState(0);
  const [posPercent, setPosPercent] = useState(14);
  const [facingRight, setFacingRight] = useState(true);
  const [action, setAction] = useState('walk'); // 'walk' | 'wave' | 'jump' | 'change'
  const [showPoof, setShowPoof] = useState(false);
  const [bubbleText, setBubbleText] = useState('');
  const bubbleTimerRef = useRef(null);
  const dirRef = useRef(1);
  const actionRef = useRef('walk');

  const showBubble = (text, duration = 3200) => {
    setBubbleText(text);
    if (bubbleTimerRef.current) clearTimeout(bubbleTimerRef.current);
    bubbleTimerRef.current = setTimeout(() => setBubbleText(''), duration);
  };

  const changeSuitWithPoof = (triggerConfetti = false) => {
    actionRef.current = 'change';
    setAction('change');
    setShowPoof(true);

    setTimeout(() => {
      setSuitIndex((prev) => {
        const next = (prev + 1) % SANTA_SUITS.length;
        showBubble(SANTA_SUITS[next].quote, 3400);
        return next;
      });
      if (triggerConfetti) {
        triggerNewYearConfetti();
      }
    }, 180);

    setTimeout(() => {
      setShowPoof(false);
      actionRef.current = 'walk';
      setAction('walk');
    }, 1100);
  };

  useEffect(() => {
    if (!active || muted || hidden) return undefined;

    // Gentle walking loop
    const walkInterval = setInterval(() => {
      if (actionRef.current !== 'walk') return;
      setPosPercent((prev) => {
        let next = prev + dirRef.current * 0.45;
        if (next >= 88) {
          next = 88;
          dirRef.current = -1;
          setFacingRight(false);
        } else if (next <= 8) {
          next = 8;
          dirRef.current = 1;
          setFacingRight(true);
        }
        return next;
      });
    }, 60);

    // Every ~7.5s, Santa either changes into a new Bebyoon suit or plays (waves/jumps)!
    const behaviorInterval = setInterval(() => {
      const roll = Math.random();
      if (roll < 0.62) {
        changeSuitWithPoof(false);
      } else if (roll < 0.85) {
        actionRef.current = 'wave';
        setAction('wave');
        const msg = PLAYFUL_QUOTES[Math.floor(Math.random() * PLAYFUL_QUOTES.length)];
        showBubble(msg, 2800);
        setTimeout(() => {
          actionRef.current = 'walk';
          setAction('walk');
        }, 2000);
      } else {
        actionRef.current = 'jump';
        setAction('jump');
        setTimeout(() => {
          actionRef.current = 'walk';
          setAction('walk');
        }, 950);
      }
    }, 7500);

    return () => {
      clearInterval(walkInterval);
      clearInterval(behaviorInterval);
      if (bubbleTimerRef.current) clearTimeout(bubbleTimerRef.current);
    };
  }, [active, muted, hidden]);

  if (!active || muted || hidden) return null;

  const currentSuit = SANTA_SUITS[suitIndex];

  return (
    <div
      dir="ltr"
      className="pointer-events-none fixed bottom-1 inset-x-0 z-[85] h-28 overflow-visible no-print print:hidden santa-stage-layer"
    >
      <div
        className="absolute bottom-0 transition-[left] duration-75 ease-linear"
        style={{ left: `${posPercent}%`, transform: 'translateX(-50%)' }}
      >
        <div className="relative flex flex-col items-center group">
          {/* Playful Speech Bubble */}
          {bubbleText && (
            <div
              dir="rtl"
              className="mb-1 px-3 py-1 rounded-2xl bg-white/95 border border-[#D4AF37]/60 text-[#18181B] text-[11px] font-bold shadow-lg whitespace-nowrap animate-fade-in relative"
            >
              <span>{bubbleText}</span>
              <span className="absolute -bottom-1.5 left-1/2 -translate-x-1/2 w-3 h-3 bg-white border-r border-b border-[#D4AF37]/60 rotate-45" />
            </div>
          )}

          {/* Cartoon Dressing-Room Poof Cloud when changing suits */}
          {showPoof && (
            <div className="absolute inset-0 flex items-center justify-center pointer-events-none z-20">
              <div className="w-16 h-16 rounded-full bg-white/90 border-2 border-[#FACC15] shadow-md santa-poof" />
            </div>
          )}

          {/* Clickable Little Santa */}
          <div className="relative pointer-events-auto">
            <button
              type="button"
              onClick={() => changeSuitWithPoof(true)}
              title={`سانتا يرتدي: ${currentSuit.name} — اضغط لتبديل البدلة والاحتفال!`}
              className="cursor-pointer focus:outline-none transition-transform hover:scale-105 active:scale-95"
              style={{ transform: facingRight ? 'scaleX(1)' : 'scaleX(-1)' }}
            >
              <MiniSantaSVG suit={currentSuit} action={action} />
            </button>

            {/* Subtle hide button shown only on hover */}
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setHidden(true);
              }}
              title="إخفاء سانتا الصغير"
              aria-label="إخفاء سانتا الصغير"
              className="opacity-0 group-hover:opacity-100 absolute -top-1 -right-2 w-5 h-5 rounded-full bg-black/70 text-white text-[10px] font-bold flex items-center justify-center hover:bg-red-600 transition-opacity cursor-pointer"
            >
              ×
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export default WalkingTailorSanta;
