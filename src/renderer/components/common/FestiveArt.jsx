import React from 'react';

/**
 * Custom lightweight vector artwork inspired by classic Christmas & New Year
 * red-and-pine-green holiday cards:
 * - Hanging Pine Branch with gently swaying Gold & Green Baubles
 * - Fluffy Scalloped Snowdrift Wave
 * - Playful Santa Steam Train with Gifts & Snowman
 */

export function PineBranchCorner({ flip = false, className = '' }) {
  return (
    <svg
      viewBox="0 0 240 150"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={`pointer-events-none select-none ${flip ? '-scale-x-100' : ''} ${className}`}
      aria-hidden="true"
    >
      {/* Main pine boughs */}
      <path
        d="M-8 -4 C 40 10, 92 22, 160 18 C 195 16, 218 8, 232 2"
        stroke="#0B4619"
        strokeWidth="7"
        strokeLinecap="round"
      />
      <path
        d="M-6 6 C 36 28, 76 42, 128 46"
        stroke="#145A23"
        strokeWidth="6"
        strokeLinecap="round"
      />
      {/* Pine needles */}
      <g stroke="#15803D" strokeWidth="3.2" strokeLinecap="round">
        <path d="M18 4 L 8 24" />
        <path d="M32 8 L 22 30" />
        <path d="M48 12 L 40 36" />
        <path d="M66 15 L 58 40" />
        <path d="M84 17 L 78 44" />
        <path d="M104 18 L 100 42" />
        <path d="M124 18 L 122 40" />
        <path d="M144 17 L 146 38" />
        <path d="M164 16 L 170 34" />
        <path d="M186 12 L 194 28" />
        <path d="M206 8 L 214 22" />
      </g>
      <g stroke="#22C55E" strokeWidth="2" strokeLinecap="round" opacity="0.75">
        <path d="M25 6 L 34 26" />
        <path d="M55 14 L 66 34" />
        <path d="M92 18 L 104 36" />
        <path d="M132 18 L 142 34" />
        <path d="M174 14 L 184 28" />
      </g>

      {/* Hanging Gold Bauble 1 */}
      <g className="festive-bauble-sway" style={{ transformOrigin: '62px 26px' }}>
        <line x1="62" y1="26" x2="62" y2="74" stroke="#FDE047" strokeWidth="1.6" />
        <rect x="57" y="72" width="10" height="5" rx="1.5" fill="#F59E0B" />
        <circle cx="62" cy="94" r="19" fill="url(#goldBaubleGrad)" stroke="#B45309" strokeWidth="1.2" />
        <path d="M46 92 Q 62 102 78 92" stroke="#FEF08A" strokeWidth="2" fill="none" opacity="0.7" />
        <ellipse cx="55" cy="86" rx="4.5" ry="6.5" fill="#FFFFFF" opacity="0.4" transform="rotate(-20 55 86)" />
      </g>

      {/* Hanging Pine-Green Bauble 2 */}
      <g className="festive-bauble-sway-delayed" style={{ transformOrigin: '132px 24px' }}>
        <line x1="132" y1="24" x2="132" y2="56" stroke="#FDE047" strokeWidth="1.5" />
        <rect x="128" y="54" width="8" height="4.5" rx="1.2" fill="#FACC15" />
        <circle cx="132" cy="73" r="16" fill="url(#greenBaubleGrad)" stroke="#065F46" strokeWidth="1.2" />
        <path d="M119 73 L 145 73" stroke="#FDE047" strokeWidth="1.6" strokeDasharray="3 3" opacity="0.85" />
        <ellipse cx="126" cy="67" rx="3.5" ry="5" fill="#FFFFFF" opacity="0.35" transform="rotate(-18 126 67)" />
      </g>

      {/* Small Gold Star Ornament 3 */}
      <g className="festive-bauble-sway" style={{ transformOrigin: '188px 18px' }}>
        <line x1="188" y1="18" x2="188" y2="48" stroke="#FDE047" strokeWidth="1.3" />
        <path
          d="M188 46 L191.5 53 L199 54 L193.5 59.5 L194.8 67 L188 63.2 L181.2 67 L182.5 59.5 L177 54 L184.5 53 Z"
          fill="#FACC15"
          stroke="#CA8A04"
          strokeWidth="1"
        />
      </g>

      <defs>
        <radialGradient id="goldBaubleGrad" cx="35%" cy="30%" r="70%">
          <stop offset="0%" stopColor="#FEF08A" />
          <stop offset="55%" stopColor="#F59E0B" />
          <stop offset="100%" stopColor="#92400E" />
        </radialGradient>
        <radialGradient id="greenBaubleGrad" cx="35%" cy="30%" r="70%">
          <stop offset="0%" stopColor="#4ADE80" />
          <stop offset="55%" stopColor="#15803D" />
          <stop offset="100%" stopColor="#064E3B" />
        </radialGradient>
      </defs>
    </svg>
  );
}

export function SnowdriftWave({ fill = '#FFFFFF', className = 'w-full h-8' }) {
  return (
    <svg
      viewBox="0 0 1440 70"
      preserveAspectRatio="none"
      xmlns="http://www.w3.org/2000/svg"
      className={`pointer-events-none select-none block ${className}`}
      aria-hidden="true"
    >
      {/* Soft back snow hills */}
      <path
        d="M0 44 Q 60 18, 120 38 T 260 34 T 420 38 T 580 28 T 740 38 T 900 30 T 1060 38 T 1220 28 T 1360 38 T 1440 34 L 1440 70 L 0 70 Z"
        fill={fill}
        opacity="0.45"
      />
      {/* Main fluffy scalloped snow cloud border */}
      <path
        d="M0 52 C 30 28, 70 28, 100 46 C 130 22, 180 20, 215 44 C 245 26, 290 26, 325 48 C 360 20, 415 20, 450 45 C 485 26, 530 24, 565 46 C 600 18, 655 20, 690 46 C 725 24, 775 24, 810 47 C 845 20, 900 20, 935 45 C 970 25, 1020 25, 1055 46 C 1090 18, 1145 20, 1180 46 C 1215 24, 1265 24, 1300 46 C 1335 22, 1390 22, 1440 44 L 1440 70 L 0 70 Z"
        fill={fill}
      />
    </svg>
  );
}

export function SantaTrainIllustration({ className = 'h-20 w-auto' }) {
  return (
    <svg
      viewBox="0 0 460 110"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={`pointer-events-none select-none drop-shadow-md ${className}`}
      aria-hidden="true"
    >
      {/* Puffing snow-steam clouds */}
      <g className="festive-steam-puff" fill="#FFFFFF" opacity="0.88">
        <circle cx="58" cy="22" r="7" />
        <circle cx="70" cy="15" r="9.5" />
        <circle cx="84" cy="12" r="7.5" />
        <circle cx="96" cy="10" r="5" opacity="0.65" />
      </g>

      {/* === LOCOMOTIVE ENGINE (Santa driving) === */}
      {/* Chimney */}
      <rect x="48" y="34" width="16" height="24" rx="3" fill="#15803D" stroke="#064E3B" strokeWidth="1.5" />
      <rect x="44" y="30" width="24" height="7" rx="3.5" fill="#FACC15" stroke="#B45309" strokeWidth="1.2" />

      {/* Santa in cab */}
      <g>
        {/* Santa coat */}
        <rect x="92" y="42" width="26" height="20" rx="6" fill="#DC2626" />
        {/* Face */}
        <circle cx="105" cy="36" r="10" fill="#FDE68A" />
        {/* Rosy cheeks */}
        <circle cx="100" cy="38" r="2" fill="#F87171" opacity="0.65" />
        <circle cx="110" cy="38" r="2" fill="#F87171" opacity="0.65" />
        {/* Eyes */}
        <circle cx="102" cy="34" r="1.4" fill="#1F2937" />
        <circle cx="108" cy="34" r="1.4" fill="#1F2937" />
        {/* Fluffy white beard */}
        <path d="M96 39 Q 105 51 114 39 Q 112 48 105 49 Q 98 48 96 39 Z" fill="#FFFFFF" />
        {/* Santa hat */}
        <path d="M94 31 C 96 20, 108 17, 117 24 C 113 24, 111 27, 113 31 Z" fill="#DC2626" />
        <rect x="93" y="29" width="23" height="4.5" rx="2.2" fill="#FFFFFF" />
        <circle cx="118" cy="24" r="3" fill="#FFFFFF" />
      </g>

      {/* Engine front boiler + cab */}
      <rect x="34" y="54" width="52" height="32" rx="6" fill="#15803D" stroke="#064E3B" strokeWidth="1.5" />
      <rect x="82" y="44" width="46" height="42" rx="6" fill="#DC2626" stroke="#7F1D1D" strokeWidth="1.5" />
      {/* Gold trim & snowflake badge */}
      <rect x="34" y="76" width="94" height="5" rx="2" fill="#FACC15" />
      <rect x="88" y="49" width="34" height="16" rx="4" fill="#FEF3C7" opacity="0.25" />
      {/* Snow cap on boiler */}
      <path d="M36 55 Q 48 63 58 55 Q 68 62 82 55 L 82 52 L 36 52 Z" fill="#FFFFFF" />
      {/* Cowcatcher */}
      <polygon points="34,86 22,86 34,72" fill="#FACC15" stroke="#B45309" strokeWidth="1.2" />

      {/* Engine wheels */}
      <g>
        <circle cx="52" cy="89" r="11" fill="#FFFFFF" stroke="#B91C1C" strokeWidth="3.5" />
        <circle cx="52" cy="89" r="3" fill="#FACC15" />
        <circle cx="84" cy="89" r="11" fill="#FFFFFF" stroke="#B91C1C" strokeWidth="3.5" />
        <circle cx="84" cy="89" r="3" fill="#FACC15" />
        <circle cx="114" cy="89" r="11" fill="#FFFFFF" stroke="#B91C1C" strokeWidth="3.5" />
        <circle cx="114" cy="89" r="3" fill="#FACC15" />
      </g>

      {/* Coupling 1 */}
      <rect x="128" y="76" width="18" height="4" rx="2" fill="#FACC15" />

      {/* === CAR 1: CHRISTMAS GIFTS & TREE === */}
      {/* Mini Christmas tree */}
      <polygon points="172,22 156,56 188,56" fill="#16A34A" stroke="#14532D" strokeWidth="1.3" />
      <polygon points="172,16 160,40 184,40" fill="#22C55E" stroke="#14532D" strokeWidth="1.2" />
      <circle cx="172" cy="14" r="3.5" fill="#FACC15" />
      <circle cx="168" cy="34" r="2.2" fill="#EF4444" />
      <circle cx="177" cy="44" r="2.2" fill="#FACC15" />
      <circle cx="165" cy="48" r="2.2" fill="#38BDF8" />

      {/* Gift boxes */}
      <rect x="192" y="36" width="24" height="22" rx="3" fill="#FACC15" stroke="#B45309" strokeWidth="1.2" />
      <rect x="202" y="36" width="4" height="22" fill="#DC2626" />
      <rect x="192" y="45" width="24" height="4" fill="#DC2626" />

      <rect x="218" y="42" width="18" height="16" rx="2.5" fill="#38BDF8" stroke="#0369A1" strokeWidth="1.2" />
      <rect x="225" y="42" width="3.5" height="16" fill="#FFFFFF" />

      {/* Car 1 body */}
      <rect x="146" y="56" width="96" height="30" rx="6" fill="#DC2626" stroke="#7F1D1D" strokeWidth="1.5" />
      <path d="M148 57 Q 165 65 182 57 Q 198 64 214 57 Q 228 63 240 57 L 240 54 L 148 54 Z" fill="#FFFFFF" />
      <rect x="146" y="77" width="96" height="4.5" fill="#FACC15" />

      {/* Car 1 wheels */}
      <circle cx="168" cy="89" r="10.5" fill="#FFFFFF" stroke="#15803D" strokeWidth="3.5" />
      <circle cx="168" cy="89" r="3" fill="#FACC15" />
      <circle cx="220" cy="89" r="10.5" fill="#FFFFFF" stroke="#15803D" strokeWidth="3.5" />
      <circle cx="220" cy="89" r="3" fill="#FACC15" />

      {/* Coupling 2 */}
      <rect x="242" y="76" width="18" height="4" rx="2" fill="#FACC15" />

      {/* === CAR 2: SNOWMAN & 2027 SIGN === */}
      {/* Snowman */}
      <g>
        <circle cx="288" cy="49" r="12" fill="#FFFFFF" stroke="#CBD5E1" strokeWidth="1.2" />
        <circle cx="288" cy="32" r="9" fill="#FFFFFF" stroke="#CBD5E1" strokeWidth="1.2" />
        {/* Top hat */}
        <rect x="278" y="21" width="20" height="3.5" rx="1.5" fill="#18181B" />
        <rect x="281" y="11" width="14" height="11" rx="2" fill="#18181B" />
        <rect x="281" y="18" width="14" height="2.8" fill="#EF4444" />
        {/* Eyes & carrot nose */}
        <circle cx="285" cy="30" r="1.3" fill="#18181B" />
        <circle cx="291" cy="30" r="1.3" fill="#18181B" />
        <polygon points="288,32 296,34 288,35.5" fill="#F97316" />
        {/* Red scarf */}
        <rect x="279" y="38.5" width="18" height="4" rx="2" fill="#DC2626" />
        <rect x="291" y="40" width="4" height="10" rx="1.5" fill="#DC2626" />
      </g>

      {/* Festive 2027 Gold Banner Board */}
      <g>
        <rect x="308" y="26" width="46" height="26" rx="6" fill="#FACC15" stroke="#B45309" strokeWidth="1.5" />
        <text
          x="331"
          y="44"
          textAnchor="middle"
          fill="#7F1D1D"
          fontSize="14"
          fontWeight="900"
          fontFamily="sans-serif"
        >
          2027
        </text>
      </g>

      {/* Car 2 body */}
      <rect x="260" y="56" width="104" height="30" rx="6" fill="#15803D" stroke="#064E3B" strokeWidth="1.5" />
      <path d="M262 57 Q 280 65 298 57 Q 316 64 334 57 Q 350 63 362 57 L 362 54 L 262 54 Z" fill="#FFFFFF" />
      <rect x="260" y="77" width="104" height="4.5" fill="#FACC15" />

      {/* Car 2 wheels */}
      <circle cx="284" cy="89" r="10.5" fill="#FFFFFF" stroke="#B91C1C" strokeWidth="3.5" />
      <circle cx="284" cy="89" r="3" fill="#FACC15" />
      <circle cx="340" cy="89" r="10.5" fill="#FFFFFF" stroke="#B91C1C" strokeWidth="3.5" />
      <circle cx="340" cy="89" r="3" fill="#FACC15" />
    </svg>
  );
}
