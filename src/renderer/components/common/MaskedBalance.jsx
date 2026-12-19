import React from 'react';
import { Lock } from 'lucide-react';
import { useBalancesLock } from '../../context/BalancesLockContext';

export function MaskedBalance({
  value,
  category = 'branch_financial',
  format,
  suffix = 'ج.م',
  placeholder = '••••••',
  className = '',
  showIcon = true,
  inline = true,
}) {
  const { isCategoryMasked, openUnlockModal } = useBalancesLock();
  const masked = isCategoryMasked(category);

  if (masked) {
    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          openUnlockModal();
        }}
        title="اضغط لإدخال كلمة مرور إظهار الأرصدة"
        aria-label="إظهار الرصيد المحمي"
        className={`${
          inline ? 'inline-flex' : 'flex w-fit'
        } items-center gap-1 cursor-pointer select-none rounded-md hover:opacity-80 focus:outline-none focus:ring-2 focus:ring-amber-500/40 transition-opacity align-baseline ${className}`}
      >
        <span className="font-mono tracking-widest leading-none">{placeholder}</span>
        {showIcon && <Lock className="w-3 h-3 opacity-70 shrink-0" />}
      </button>
    );
  }

  const display = format
    ? format(value)
    : `${Number(value || 0).toLocaleString()} ${suffix}`.trim();

  if (inline) {
    return <span className={className}>{display}</span>;
  }

  return <div className={className}>{display}</div>;
}

export default MaskedBalance;
