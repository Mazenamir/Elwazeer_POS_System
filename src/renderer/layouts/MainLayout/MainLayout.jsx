import React, { useState } from 'react';
import { Outlet } from 'react-router-dom';
import { Lock, Unlock } from 'lucide-react';
import Sidebar from '../../components/navigation/Sidebar';
import Header from '../../components/navigation/Header';
import { useBalancesLock } from '../../context/BalancesLockContext';
import {
  FairyLightsString,
  NewYearBanner,
  NewYearConfettiHost,
  NewYearSnowfall,
} from '../../components/common/NewYearOverlay';
import { WalkingTailorSanta } from '../../components/common/WalkingTailorSanta';

export function MainLayout() {
  const [mobileOpen, setMobileOpen] = useState(false);
  const [sidebarPinned, setSidebarPinned] = useState(() => localStorage.getItem('sidebarPinned') !== 'false');
  const {
    balancesPasswordConfigured,
    balancesUnlocked,
    openUnlockModal,
    lockBalances,
  } = useBalancesLock();

  const toggleSidebarPin = () => {
    setSidebarPinned((prev) => {
      const next = !prev;
      localStorage.setItem('sidebarPinned', next ? 'true' : 'false');
      return next;
    });
  };

  return (
    <div className="flex min-h-screen bg-[#F8F2E4] text-[#24221F]" style={{ direction: 'rtl' }}>
      <FairyLightsString />
      <NewYearSnowfall variant="light" />
      <NewYearConfettiHost checkLoginCelebration />
      <WalkingTailorSanta />
      {/* Sidebar Navigation */}
      <div
        className={`no-print print:hidden shrink-0 relative z-[80] transition-[width] duration-200 ease-in-out ${
          sidebarPinned ? 'w-72' : 'w-20'
        }`}
      >
        <Sidebar
          mobileOpen={mobileOpen}
          setMobileOpen={setMobileOpen}
          isPinned={sidebarPinned}
          onTogglePin={toggleSidebarPin}
        />
      </div>

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0">
        <div className="no-print print:hidden">
          <Header onToggleMobileMenu={() => setMobileOpen((prev) => !prev)} />
        </div>

        {balancesPasswordConfigured && (
          <div className="no-print print:hidden bg-[#FFFDF9]/90 border-b border-[#E6DECD] px-4 sm:px-8 py-1.5 flex items-center justify-end gap-2.5">
            <span className="text-[11px] font-bold text-[#777266] flex items-center gap-1.5">
              {balancesUnlocked ? (
                <>
                  <Unlock className="w-3.5 h-3.5 text-emerald-600" />
                  <span>الأرصدة ظاهرة حالياً</span>
                </>
              ) : (
                <>
                  <Lock className="w-3.5 h-3.5 text-amber-600" />
                  <span>الأرصدة مخفية بكلمة مرور</span>
                </>
              )}
            </span>
            <button
              type="button"
              onClick={balancesUnlocked ? lockBalances : openUnlockModal}
              title={balancesUnlocked ? 'إخفاء كافة الأرصدة المحمية' : 'إظهار الأرصدة المحمية'}
              className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-black border transition-all cursor-pointer shadow-xs ${
                balancesUnlocked
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800 hover:bg-emerald-100'
                  : 'bg-[#151515] border-[#151515] text-white hover:bg-neutral-800'
              }`}
            >
              {balancesUnlocked ? (
                <>
                  <Lock className="w-3 h-3" />
                  <span>إخفاء الأرصدة</span>
                </>
              ) : (
                <>
                  <Unlock className="w-3 h-3" />
                  <span>إظهار الأرصدة</span>
                </>
              )}
            </button>
          </div>
        )}

        <NewYearBanner />

        <main className="flex-1 p-4 sm:p-6 lg:p-8 max-w-[1600px] w-full mx-auto">
          <Outlet />
        </main>
      </div>
    </div>
  );
}

export default MainLayout;
