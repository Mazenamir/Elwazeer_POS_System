import React, { createContext, useContext, useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { Lock, Eye, EyeOff, AlertTriangle, ShieldCheck } from 'lucide-react';
import Modal from '../components/modals/Modal';
import Button from '../components/ui/Button';
import api from '../services/api/client';
import { useAuth } from './AuthContext';
import { useToast } from './ToastContext';

export const DEFAULT_BALANCES_MASK_CONFIG = {
  drawer: true,
  branch_financial: true,
  branch_matrix: true,
  suppliers: true,
  customers: true,
  payroll: true,
};

function normalizeMaskConfig(raw) {
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
  }
  if (!parsed || typeof parsed !== 'object') {
    return { ...DEFAULT_BALANCES_MASK_CONFIG };
  }
  return {
    drawer: parsed.drawer !== false,
    branch_financial: parsed.branch_financial !== false,
    branch_matrix: parsed.branch_matrix !== false,
    suppliers: parsed.suppliers !== false,
    customers: parsed.customers !== false,
    payroll: parsed.payroll !== false,
  };
}

const BalancesLockContext = createContext(null);

export function BalancesLockProvider({ children }) {
  const { user, hasPermission } = useAuth();
  const toast = useToast();

  const [balancesPasswordConfigured, setBalancesPasswordConfigured] = useState(false);
  const [maskConfig, setMaskConfig] = useState(() => ({ ...DEFAULT_BALANCES_MASK_CONFIG }));
  const [balancesUnlocked, setBalancesUnlocked] = useState(false);
  const [approvalToken, setApprovalToken] = useState(null);
  const [loadingStatus, setLoadingStatus] = useState(false);

  // Unlock modal state
  const [showUnlockModal, setShowUnlockModal] = useState(false);
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState('');

  const inputRef = useRef(null);
  const lastUserKeyRef = useRef(null);

  const canBypassBalancesPassword = useMemo(() => {
    if (!user) return false;
    return Boolean(user.role === 'admin' || hasPermission('balances.bypass_password'));
  }, [user, hasPermission]);

  const refreshStatus = useCallback(async (silent = false) => {
    if (!user) return null;
    try {
      if (!silent) setLoadingStatus(true);
      const res = await api.get('/sensitive-passwords/status');
      const payload = res?.data && typeof res.data === 'object' ? res.data : res;
      const rawBalances = payload?.balances;
      const configured = typeof rawBalances === 'object' && rawBalances !== null
        ? Boolean(rawBalances.configured)
        : Boolean(rawBalances);
      const nextMaskConfig = normalizeMaskConfig(payload?.balances_mask_config);

      setBalancesPasswordConfigured(configured);
      setMaskConfig(nextMaskConfig);
      return { configured, maskConfig: nextMaskConfig };
    } catch {
      return null;
    } finally {
      if (!silent) setLoadingStatus(false);
    }
  }, [user]);

  // Reset / initialize state when authenticated user changes (login / logout / switch user)
  useEffect(() => {
    if (!user) {
      lastUserKeyRef.current = null;
      setBalancesPasswordConfigured(false);
      setMaskConfig({ ...DEFAULT_BALANCES_MASK_CONFIG });
      setBalancesUnlocked(false);
      setApprovalToken(null);
      setShowUnlockModal(false);
      setPassword('');
      setShowPassword(false);
      setError('');
      return;
    }

    const userKey = `${user.id ?? user.username ?? ''}:${user.role ?? ''}:${canBypassBalancesPassword ? '1' : '0'}`;
    if (lastUserKeyRef.current !== userKey) {
      lastUserKeyRef.current = userKey;
      // Admin and users with 'balances.bypass_password' auto-unlock on login
      setBalancesUnlocked(canBypassBalancesPassword);
      setApprovalToken(null);
      setShowUnlockModal(false);
      setPassword('');
      setError('');
    }

    refreshStatus(false);
  }, [user, canBypassBalancesPassword, refreshStatus]);

  // Refresh status after sync completes so branch picks up password / mask config updates
  useEffect(() => {
    if (!user) return;
    const handleSyncCompleted = () => {
      refreshStatus(true);
    };
    window.addEventListener('elwazeer:sync-completed', handleSyncCompleted);
    return () => window.removeEventListener('elwazeer:sync-completed', handleSyncCompleted);
  }, [user, refreshStatus]);

  // Auto-focus password input when modal opens
  useEffect(() => {
    if (showUnlockModal) {
      const timer = setTimeout(() => {
        inputRef.current?.focus();
      }, 80);
      return () => clearTimeout(timer);
    }
  }, [showUnlockModal]);

  const isCategoryMasked = useCallback((category) => {
    if (!balancesPasswordConfigured) return false;
    if (category && maskConfig[category] === false) return false;
    return !balancesUnlocked;
  }, [balancesPasswordConfigured, maskConfig, balancesUnlocked]);

  const lockBalances = useCallback(() => {
    setBalancesUnlocked(false);
    setApprovalToken(null);
    setShowUnlockModal(false);
    setPassword('');
    setError('');
  }, []);

  const unlockBalances = useCallback(async (passwordInput) => {
    if (canBypassBalancesPassword && (passwordInput === undefined || passwordInput === null || passwordInput === '')) {
      setBalancesUnlocked(true);
      setShowUnlockModal(false);
      setPassword('');
      setError('');
      return { valid: true, bypassed: true };
    }

    const cleanPassword = String(passwordInput ?? '').trim();
    if (!cleanPassword) {
      const msg = 'يرجى إدخال كلمة مرور إظهار الأرصدة';
      setError(msg);
      return { valid: false, error: msg };
    }

    try {
      setVerifying(true);
      setError('');
      const res = await api.post('/verify-balances-password', { password: cleanPassword });
      const data = res?.data && typeof res.data === 'object' ? res.data : res;
      if (data?.valid) {
        setBalancesUnlocked(true);
        setApprovalToken(data.approval_token || null);
        setShowUnlockModal(false);
        setPassword('');
        setShowPassword(false);
        setError('');
        toast.success('تم إظهار الأرصدة بنجاح');
        return { valid: true, approval_token: data.approval_token || null };
      }
      const msg = data?.error || data?.message || 'كلمة المرور غير صحيحة';
      setError(msg);
      return { valid: false, error: msg };
    } catch (err) {
      const msg = err?.data?.error || err?.data?.message || err?.message || 'تعذر التحقق من كلمة المرور';
      setError(msg);
      return { valid: false, error: msg, status: err?.status };
    } finally {
      setVerifying(false);
    }
  }, [canBypassBalancesPassword, toast]);

  const openUnlockModal = useCallback(() => {
    if (!balancesPasswordConfigured) return;
    if (canBypassBalancesPassword) {
      setBalancesUnlocked(true);
      setShowUnlockModal(false);
      setPassword('');
      setError('');
      toast.success('تم إظهار الأرصدة');
      return;
    }
    setPassword('');
    setShowPassword(false);
    setError('');
    setShowUnlockModal(true);
  }, [balancesPasswordConfigured, canBypassBalancesPassword, toast]);

  const closeUnlockModal = useCallback(() => {
    if (verifying) return;
    setShowUnlockModal(false);
    setPassword('');
    setShowPassword(false);
    setError('');
  }, [verifying]);

  const handleModalSubmit = useCallback(async (e) => {
    e.preventDefault();
    await unlockBalances(password);
  }, [unlockBalances, password]);

  const value = useMemo(() => ({
    balancesPasswordConfigured,
    maskConfig,
    balancesUnlocked,
    approvalToken,
    loadingStatus,
    canBypassBalancesPassword,
    isCategoryMasked,
    openUnlockModal,
    lockBalances,
    unlockBalances,
    refreshStatus,
  }), [
    balancesPasswordConfigured,
    maskConfig,
    balancesUnlocked,
    approvalToken,
    loadingStatus,
    canBypassBalancesPassword,
    isCategoryMasked,
    openUnlockModal,
    lockBalances,
    unlockBalances,
    refreshStatus,
  ]);

  return (
    <BalancesLockContext.Provider value={value}>
      {children}

      <Modal
        isOpen={showUnlockModal}
        onClose={closeUnlockModal}
        title="إظهار الأرصدة المحمية"
        subtitle="أدخل كلمة مرور الأرصدة لعرض القيم المالية وأرصدة الفروع خلال الجلسة الحالية"
        maxWidth="max-w-md"
      >
        <form onSubmit={handleModalSubmit} className="space-y-4">
          <div className="p-3.5 rounded-2xl bg-amber-50 border border-amber-200/80 flex items-start gap-2.5 text-amber-900">
            <div className="w-8 h-8 rounded-xl bg-amber-500/15 flex items-center justify-center shrink-0">
              <Lock className="w-4 h-4 text-amber-700" />
            </div>
            <p className="text-xs font-bold leading-relaxed">
              تبقى الأرصدة ظاهرة طوال هذه الجلسة فقط، ويمكنك إعادة إخفائها في أي وقت من الشريط العلوي أو عند تسجيل الخروج.
            </p>
          </div>

          <div>
            <label className="block text-xs font-black text-[#24221F] mb-1.5">
              كلمة مرور الأرصدة
            </label>
            <div className="relative">
              <input
                ref={inputRef}
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  if (error) setError('');
                }}
                placeholder="أدخل كلمة المرور..."
                autoComplete="current-password"
                disabled={verifying}
                className="w-full h-11 pr-4 pl-11 rounded-xl border border-[#E6DECD] bg-[#FFFDF9] text-sm font-bold text-[#24221F] placeholder:text-[#9E988B] focus:outline-none focus:ring-2 focus:ring-[#151515]/15 focus:border-[#151515] transition-all"
              />
              <button
                type="button"
                onClick={() => setShowPassword((prev) => !prev)}
                tabIndex={-1}
                aria-label={showPassword ? 'إخفاء كلمة المرور' : 'إظهار كلمة المرور'}
                className="absolute left-3 top-1/2 -translate-y-1/2 text-[#777266] hover:text-[#24221F] transition-colors cursor-pointer"
              >
                {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>

          {error && (
            <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-bold flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <div className="pt-2 flex items-center justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={closeUnlockModal}
              disabled={verifying}
            >
              إلغاء
            </Button>
            <Button
              type="submit"
              variant="primary"
              icon={ShieldCheck}
              loading={verifying}
              disabled={!password.trim() || verifying}
              className="!bg-[#151515]"
            >
              إظهار الأرصدة
            </Button>
          </div>
        </form>
      </Modal>
    </BalancesLockContext.Provider>
  );
}

export function useBalancesLock() {
  const context = useContext(BalancesLockContext);
  if (!context) {
    throw new Error('useBalancesLock must be used within a BalancesLockProvider');
  }
  return context;
}

export default BalancesLockContext;
