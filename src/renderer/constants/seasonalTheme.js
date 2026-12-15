/**
 * Seasonal New Year UI theme configuration ("Festive Pop" Edition).
 * Automatically activates from START_DATE through END_DATE (inclusive)
 * and reverts cleanly to the standard UI on 2027-01-04.
 */

export const NEW_YEAR_THEME_CONFIG = {
  id: 'new-year-2027-festive-pop',
  startDate: '2026-12-15',
  endDate: '2027-01-03',
  targetYear: 2027,
  storageKeys: {
    bannerDismissed: 'elwazeer_ny2027_banner_dismissed',
    effectsMuted: 'elwazeer_ny2027_effects_muted',
    loginConfettiPending: 'elwazeer_ny2027_login_confetti',
  },
};

export const DAILY_FESTIVE_QUOTES = [
  'عام جديد يعني فرص أكبر ونجاحات أجمل — ابدأ يومك بابتسامة! 🎄',
  'كل تفصيلة صغيرة بتفرق، وإبداعك اليوم هو سر تميز بكرة 🎯',
  'الأناقة تبدأ من الشغف بالتفاصيل — يوم سعيد ومليء بالإنجازات! 🎩',
  'طاقتك الإيجابية بتنعكس على كل عميل بيزورنا النهاردة 🌟',
  'خطوات صغيرة كل يوم بتصنع إنجاز كبير في نهاية العام 🚀',
  'النجاح مش صدفة، النجاح نتيجة التزامك وذوقك العالي كل يوم 🏆',
  'خلي 2027 سنة الأرقام القياسية والابتسامة الدائمة 🎉',
  'العمل الجماعي بيحول أي هدف كبير لقصة نجاح سهلة 💪',
  'كل يوم جديد فرصة نصنع فيها تجربة لا تُنسى لعملائنا 🎁',
  'استمتع باللحظة، وافتخر بكل إنجاز حققته السنة دي 🎊',
  'الشغف في الشغل بيخلي كل يوم كأنه احتفال جديد 🎈',
  'الجودة والابتسامة هما أجمل هدية نقدمها في موسم الأعياد 🎁',
  'التحديات بتصنع الأبطال — وأنت قدها وزيادة! ⚡',
  'نستقبل العام الجديد بطموح أكبر، وروح فريق لا تُقهر 🔥',
  'كل فاتورة بتتقفل بابتسامة هي بداية علاقة ثقة جديدة 💛',
  'التميز عادة يومية، وأنت بتثبت ده كل يوم 👑',
  'بداية عام 2027 على الأبواب — استعد لأجمل فصل في قصتنا! 🎆',
  'أهلاً 2027! عام مليء بالخير والبركة والنجاحات المتتالية 🎉',
  'بداية جديدة، طاقة جديدة، وإنجازات تفوق كل التوقعات في 2027 🌟',
  'كل عام وأنتم بخير — معاً نصنع عاماً استثنائياً بكل المقاييس 🥂',
];

function toLocalDateKey(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function isNewYearThemeActive(now = new Date()) {
  const today = toLocalDateKey(now);
  return today >= NEW_YEAR_THEME_CONFIG.startDate && today <= NEW_YEAR_THEME_CONFIG.endDate;
}

export function getDailyFestiveQuote(now = new Date(), offset = 0) {
  const start = new Date(`${NEW_YEAR_THEME_CONFIG.startDate}T00:00:00`);
  const diffDays = Math.max(0, Math.floor((now.getTime() - start.getTime()) / (1000 * 60 * 60 * 24)));
  const index = (diffDays + offset) % DAILY_FESTIVE_QUOTES.length;
  return DAILY_FESTIVE_QUOTES[index];
}

export function getCountdownToNewYear(now = new Date()) {
  const target = new Date(`${NEW_YEAR_THEME_CONFIG.targetYear}-01-01T00:00:00`);
  const diffMs = target.getTime() - now.getTime();
  if (diffMs <= 0) {
    return { isNewYearReached: true, days: 0, hours: 0, minutes: 0, seconds: 0 };
  }
  const totalSeconds = Math.floor(diffMs / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return { isNewYearReached: false, days, hours, minutes, seconds };
}

export function triggerNewYearConfetti() {
  window.dispatchEvent(new CustomEvent('elwazeer:new-year-confetti'));
}

export function markLoginCelebrationPending() {
  try {
    if (isNewYearThemeActive()) {
      sessionStorage.setItem(NEW_YEAR_THEME_CONFIG.storageKeys.loginConfettiPending, 'true');
    }
  } catch {
    // Ignore storage errors
  }
}

export function consumeLoginCelebrationPending() {
  try {
    const val = sessionStorage.getItem(NEW_YEAR_THEME_CONFIG.storageKeys.loginConfettiPending);
    if (val === 'true') {
      sessionStorage.removeItem(NEW_YEAR_THEME_CONFIG.storageKeys.loginConfettiPending);
      return true;
    }
  } catch {
    // Ignore storage errors
  }
  return false;
}

export function isNewYearEffectsMuted() {
  try {
    return localStorage.getItem(NEW_YEAR_THEME_CONFIG.storageKeys.effectsMuted) === 'true';
  } catch {
    return false;
  }
}

export function setNewYearEffectsMuted(muted) {
  try {
    localStorage.setItem(NEW_YEAR_THEME_CONFIG.storageKeys.effectsMuted, muted ? 'true' : 'false');
    window.dispatchEvent(new CustomEvent('elwazeer:seasonal-theme-change'));
  } catch {
    // Ignore storage errors
  }
}

export function isNewYearBannerDismissed() {
  try {
    return localStorage.getItem(NEW_YEAR_THEME_CONFIG.storageKeys.bannerDismissed) === 'true';
  } catch {
    return false;
  }
}

export function setNewYearBannerDismissed(dismissed) {
  try {
    localStorage.setItem(NEW_YEAR_THEME_CONFIG.storageKeys.bannerDismissed, dismissed ? 'true' : 'false');
    window.dispatchEvent(new CustomEvent('elwazeer:seasonal-theme-change'));
  } catch {
    // Ignore storage errors
  }
}
