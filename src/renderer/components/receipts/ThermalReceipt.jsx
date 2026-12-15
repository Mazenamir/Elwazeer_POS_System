import React, { useEffect, useRef } from 'react';
import { Printer, QrCode, ShieldCheck } from 'lucide-react';
import JsBarcode from 'jsbarcode';
import { formatReceiptDate, getPaymentMethodArabic } from '../../utils/receiptHelpers';
import { useBranch } from '../../context/BranchContext';
import { useAuth } from '../../context/AuthContext';

export { formatReceiptDate, getPaymentMethodArabic };

/**
 * Premium Thermal Receipt Component
 * Precisely matches the reference receipt design with elegant creative touches
 * and seamless 80mm thermal printing support.
 */
export function ThermalReceipt({
  id = 'printable-receipt',
  type = 'sale', // 'sale' | 'rental' | 'rental-sale' | 'return' | 'tailoring'
  title, // optional custom title, defaults based on type
  orderNumber = '1',
  date,
  customerName = '',
  customerPhone = '',
  sellerName = '',
  paymentMethod = 'cash',
  paymentSplits = null,
  cashAmount = 0,
  bankTransferAmount = 0,
  cardAmount = 0,
  walletAmount = 0,
  customerCreditAmount = 0,
  walletOverpaymentAmount = 0,
  customerWalletBalance = null,
  branchName = '',
  branchId = null,
  branchLogo = '',
  logoUrl = '',
  storePhone = '',
  storeAddress = '',
  items = [],
  subtotal = 0,
  discount = 0,
  taxRate = 0,
  taxAmount = 0,
  totalAmount = 0,
  paidAmount = 0,
  changeAmount = 0,
  remainingAmount = 0,
  footerMessage = '',
  // Specific to rentals
  pickupDate = '',
  returnDate = '',
  deposit = 0,
  rentalNotes = '',
  // Specific to returns
  originalOrderId = '',
  totalReturnAmount = 0,
  // Actions
  onPrint,
  onClose,
  showActions = true,
  showBarcode = true,
  showQrCode = true,
  className = '',
}) {
  const barcodeRef = useRef(null);

  // Dynamic branch logo resolution with automatic fallback
  let branchContextData = null;
  try {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    branchContextData = useBranch();
  } catch {}
  const { branches: ctxBranches = [], activeBranch = null } = branchContextData || {};

  let authContextData = null;
  try {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    authContextData = useAuth?.();
  } catch {}
  const { user = null } = authContextData || {};

  const userBranchId = user?.branch_id;
  const targetBranchId = branchId && branchId !== 'all' ? branchId : userBranchId;

  const branchObj =
    (targetBranchId && ctxBranches?.find((b) => b.id?.toString() === targetBranchId?.toString())) ||
    (branchName && ctxBranches?.find((b) => b.name?.trim().toLowerCase() === branchName?.trim().toLowerCase())) ||
    activeBranch ||
    (userBranchId && ctxBranches?.find((b) => b.id?.toString() === userBranchId?.toString())) ||
    ctxBranches?.find((b) => b.is_main_warehouse) ||
    ctxBranches?.[0] ||
    null;

  // Prioritize specific branch logo
  const effectiveLogo =
    logoUrl ||
    (branchObj?.logo_url && branchObj.logo_url !== '/logos/app-icon.png' ? branchObj.logo_url : null) ||
    (branchLogo && branchLogo !== '/logos/app-icon.png' ? branchLogo : null) ||
    branchObj?.logo_url ||
    branchLogo ||
    '/logos/app-icon.png';

  const effectiveStorePhone = storePhone || branchObj?.phone || '';
  const effectiveStoreAddress = branchName || branchObj?.name || storeAddress || branchObj?.location || '';
  const effectiveFooterMessage = footerMessage || (type === 'rental' ? (branchObj?.rental_footer || '') : (branchObj?.cashier_footer || ''));

  // Derive title based on receipt type
  const receiptTitle =
    title ||
    (type === 'return'
      ? 'إيصال مرتجع مبيعات'
      : type === 'rental'
      ? 'إيصال حجز وتأجير'
      : type === 'rental-sale'
      ? 'فاتورة بيع (تحويل تأجير)'
      : type === 'tailoring'
      ? 'إيصال أمر تفصيل'
      : 'فاتورة بيع');

  const safeItems = Array.isArray(items)
    ? items
    : (typeof items === 'string'
      ? (() => { try { return JSON.parse(items); } catch { return []; } })()
      : []);
  const formattedDateTime = formatReceiptDate(date);
  const normalizedSplits = Array.isArray(paymentSplits)
    ? paymentSplits
    : (typeof paymentSplits === 'string' ? (() => { try { return JSON.parse(paymentSplits); } catch { return []; } })() : []);
  const isSplit = paymentMethod === 'split' || (normalizedSplits && normalizedSplits.length > 1);
  const paymentMethodLabel = isSplit ? 'دفع مجزأ' : getPaymentMethodArabic(paymentMethod);

  // Auto-render CODE128 vector barcode safely
  useEffect(() => {
    if (!showBarcode || !barcodeRef.current) return;
    const rawVal = String(orderNumber || '').trim();
    // Sanitize to ASCII characters compatible with CODE128
    const barcodeVal = rawVal.replace(/[^\x00-\x7F]/g, '') || '1';

    try {
      JsBarcode(barcodeRef.current, barcodeVal, {
        format: 'CODE128',
        width: 1.35, fontOptions: "bold",
        height: 20,
        displayValue: true,
        fontSize: 8.5,
        font: "'Cairo', 'Segoe UI', Tahoma, Arial, sans-serif",
        textMargin: 1,
        margin: 0,
        background: '#ffffff',
        lineColor: '#000000',
      });
    } catch (err) {
      console.warn('JsBarcode render error:', err);
    }
  }, [orderNumber, showBarcode]);

  // Financial calculations
  const numSubtotal = Number(subtotal || 0);
  const numDiscount = Number(discount || 0);
  const numTax = Number(taxAmount || (taxRate > 0 ? (numSubtotal * taxRate) / 100 : 0));
  const numTotal = Number(totalAmount || 0);
  const numPaid = Number(paidAmount || 0);
  const numChange = Number(changeAmount || (numPaid > numTotal ? numPaid - numTotal : 0));
  const numRemaining = Number(
    remainingAmount || (numTotal > numPaid ? numTotal - numPaid : 0)
  );

  return (
    <div className={`receipt-wrapper flex flex-col items-center justify-center ${className}`}>
      {/* 80mm THERMAL RECEIPT SLIP */}
      <div
        id={id}
        className="receipt-card bg-white text-black text-xs font-sans w-full max-w-[340px] p-2 sm:p-3 shadow-xl rounded-2xl border border-slate-200/90 relative select-text"
        style={{
          direction: 'rtl',
          fontFamily: "'Cairo', 'Segoe UI', Tahoma, Arial, sans-serif", fontWeight: '800',
          color: '#000000',
          WebkitPrintColorAdjust: 'exact',
          printColorAdjust: 'exact',
        }}
      >
        {/* TOP BRAND HEADER */}
        <div className="text-center pb-0 space-y-0.5">
          <div className="w-full flex justify-center mb-0.5">
            <img
              src={effectiveLogo}
              alt={branchName || branchObj?.name || 'BEBYOON'}
              className="receipt-logo h-9 sm:h-10 w-auto max-w-[125px] object-contain mx-auto"
              style={{ maxHeight: '36px' }}
              onError={(e) => {
                e.currentTarget.style.display = 'none';
              }}
            />
          </div>
          <h2 className="text-xs font-black text-black tracking-tight leading-none mt-0.5" style={{ color: '#000000' }}>
            {receiptTitle}
          </h2>
          {effectiveStoreAddress && (
            <p className="text-[11px] font-black text-black leading-tight" style={{ color: '#000000', fontWeight: 800 }}>
              {effectiveStoreAddress}
            </p>
          )}
          {effectiveStorePhone && (
            <p
              className="text-xs font-black text-black leading-snug mt-0.5"
              style={{ color: '#000000', fontWeight: 900 }}
            >
              <span>للتواصل: </span>
              <span
                dir="ltr"
                className="inline-block font-mono font-black tracking-wide"
                style={{ fontSize: '12.5px', fontWeight: 900, color: '#000000' }}
              >
                {effectiveStorePhone}
              </span>
            </p>
          )}
        </div>

        {/* TOP DIVIDER */}
        <div className="border-b-[1.5px] border-black w-full my-0.5" style={{ borderColor: '#000000' }} />

        {/* METADATA 2-COLUMN GRID */}
        <div className="space-y-0.5 text-xs mb-0.5 text-black" style={{ color: '#000000' }}>
          {/* Row 1: Invoice Number & Date */}
          <div className="flex justify-between items-baseline py-0">
            <div className="text-right">
              <span className="text-[9.5px] text-black font-black ml-1">
                {type === 'return' ? 'رقم الإيصال:' : 'رقم الفاتورة:'}
              </span>
              <span className="font-black text-black text-xs sm:text-[13px]">
                {orderNumber}
              </span>
            </div>
            <div className="text-left pl-1 flex items-baseline gap-1">
              <span className="text-[9.5px] text-black font-black">{type === 'rental' ? 'تاريخ الحجز:' : 'التاريخ:'}</span>
              <span dir="ltr" className="font-black text-black text-[10.5px]">
                {formattedDateTime}
              </span>
            </div>
          </div>

          {/* Row 2: Customer & Phone */}
          <div className="flex justify-between items-baseline py-0">
            <div className="text-right">
              <span className="text-[9.5px] text-black font-black ml-1">العميل:</span>
              <span className="font-black text-black text-xs">
                {customerName || 'عميل نقدي'}
              </span>
            </div>
            <div className="text-left pl-1 flex items-baseline gap-1">
              <span className="text-[9.5px] text-black font-black">الهاتف:</span>
              <span dir="ltr" className="font-mono font-black text-black text-[11px]" style={{ fontWeight: 900, color: '#000000' }}>
                {customerPhone || '-'}
              </span>
            </div>
          </div>

          {/* Row 3: Cashier/Seller & Payment Method */}
          <div className="flex justify-between items-baseline py-0">
            <div className="text-right">
              <span className="text-[9.5px] text-black font-black ml-1">
                {type === 'rental' ? 'مسؤول الحجز:' : 'البائع:'}
              </span>
              <span className="font-black text-black text-xs">
                {sellerName || (type === 'rental' ? 'مسؤول التأجير' : 'الكاشير')}
              </span>
            </div>
            <div className="text-left pl-1 flex items-baseline gap-1">
              <span className="text-[9.5px] text-black font-black">الدفع:</span>
              <span className="font-black text-black text-xs text-left">
                {paymentMethodLabel}
              </span>
            </div>
          </div>

          {/* Optional Row for Return Orders */}
          {type === 'return' && originalOrderId && (
            <div className="flex justify-between items-baseline py-0">
              <div className="text-right">
                <span className="text-[9.5px] text-black font-black ml-1">الطلب الأصلي:</span>
                <span className="font-black text-black text-xs">#{originalOrderId}</span>
              </div>
              <div className="text-left pl-1">
                <span className="font-black text-black text-[10.5px]">مرتجع مبيعات</span>
              </div>
            </div>
          )}

          {/* Optional Row for Rentals */}
          {type === 'rental' && (pickupDate || returnDate) && (
            <div className="flex justify-between items-baseline py-0">
              <div className="text-right">
                <span className="text-[9.5px] text-black font-black ml-1">الاستلام:</span>
                <span dir="ltr" className="font-black text-black text-[10.5px]">{pickupDate || '-'}</span>
              </div>
              <div className="text-left pl-1 flex items-baseline gap-1">
                <span className="text-[9.5px] text-black font-black">الإرجاع:</span>
                <span dir="ltr" className="font-black text-black text-[10.5px]">{returnDate || '-'}</span>
              </div>
            </div>
          )}
        </div>

        {/* DIVIDER BEFORE ITEMS TABLE */}
        <div className="border-b-[1.5px] border-black w-full my-0.5" style={{ borderColor: '#000000' }} />

        {/* ITEMS TABLE */}
        <div className="mb-0.5">
          {/* Table Header Columns */}
          <div className="flex justify-between items-center text-[10px] font-black text-black pb-0.5 border-b-[1.5px] border-black" style={{ borderColor: '#000000' }}>
            <div className="w-[50%] text-right font-black">الصنف</div>
            <div className="w-[18%] text-center font-black">الكمية</div>
            <div className="w-[32%] text-left font-black pl-1">
              {type === 'return' ? 'المسترد' : 'الإجمالي'}
            </div>
          </div>

          {/* Items Rows */}
          <div className="divide-y divide-black" style={{ borderColor: '#000000' }}>
            {safeItems && safeItems.length > 0 ? (
              safeItems.map((item, idx) => {
                const qty = Number(item.quantity || 1);
                const unitPrice = Number(item.price_at_time ?? item.price ?? 0);
                const itemDisc = Number(item.discount || 0);
                const isPerc =
                  item.discount_type === 'percent' ||
                  item.discount_type === 'percentage';
                const discAmt =
                  itemDisc > 0
                    ? isPerc
                      ? (unitPrice * qty * itemDisc) / 100
                      : Math.min(unitPrice * qty, itemDisc)
                    : 0;
                const lineTotal = Math.max(0, unitPrice * qty - discAmt);

                // Build secondary details line: Category | Color | Size
                const detailsParts = [];
                if (item.category) detailsParts.push(`التصنيف: ${item.category}`);
                if (item.color) detailsParts.push(`اللون: ${item.color}`);
                const itemSize = item.size || item.size_cut;
                if (itemSize) detailsParts.push(`المقاس: ${itemSize}`);
                const detailsText = detailsParts.join(' | ');

                const fullItemName = item.name || 'صنف';

                return (
                  <div key={idx} className="py-0.5">
                    <div className="flex justify-between items-start text-xs font-black text-black">
                      <div className="w-[50%] text-right font-black leading-tight break-words">
                        {fullItemName}
                      </div>
                      <div className="w-[18%] text-center font-black text-black">
                        {qty}
                      </div>
                      <div
                        className="w-[32%] text-left font-black text-black pl-1"
                        dir="ltr"
                      >
                        {lineTotal.toFixed(2)}
                      </div>
                    </div>

                    {/* Secondary line: Barcode | Color | Size */}
                    {detailsText && (
                      <div className="text-[9px] text-black font-extrabold mt-0 text-right leading-tight">
                        {detailsText}
                      </div>
                    )}

                    {/* Discount notice if applied */}
                    {discAmt > 0 && (
                      <div className="text-[9px] text-black font-black mt-0 text-right leading-tight">
                        خصم صنف: -{discAmt.toFixed(2)} ج.م
                      </div>
                    )}
                  </div>
                );
              })
            ) : (
              <div className="py-0.5 text-center text-black font-bold text-xs">
                لا توجد أصناف
              </div>
            )}
          </div>
        </div>

        {/* DIVIDER UNDER ITEMS */}
        <div className="border-b-[1.5px] border-black w-full my-0.5" style={{ borderColor: '#000000' }} />

        {/* FINANCIAL SUMMARY / SUBTOTALS */}
        <div className="space-y-0.5 text-xs text-black my-0.5">
          <div className="flex justify-between items-center font-extrabold">
            <span>المجموع الفرعي</span>
            <span dir="ltr" className="pl-1">{numSubtotal.toFixed(2)}</span>
          </div>

          {numDiscount > 0 && (
            <div className="flex justify-between items-center font-black text-black">
              <span>الخصم</span>
              <span dir="ltr" className="pl-1">- {numDiscount.toFixed(2)}</span>
            </div>
          )}

          <div className="flex justify-between items-center font-extrabold">
            <span>الضريبة ({taxRate || 0}%)</span>
            <span dir="ltr" className="pl-1">{numTax.toFixed(2)}</span>
          </div>

          {/* Deposit for Rentals */}
          {type === 'rental' && deposit > 0 && (
            <div className="flex justify-between items-center font-black text-black">
              <span>مبلغ التأمين المسترد</span>
              <span dir="ltr" className="pl-1">{Number(deposit).toFixed(2)} ج.م</span>
            </div>
          )}
        </div>

        {/* DIVIDER BEFORE GRAND TOTAL */}
        <div className="border-b-[1.5px] border-black w-full my-0.5" style={{ borderColor: '#000000' }} />

        {/* PROMINENT GRAND TOTAL & BALANCES */}
        <div className="space-y-0.5 text-xs mb-1">
          {/* Grand Total */}
          <div className="flex justify-between items-center py-0.5">
            <span className="text-xs sm:text-[13px] font-black text-black">
              {type === 'return' ? 'إجمالي المبلغ المسترد:' : 'الإجمالي الكلي:'}
            </span>
            <span
              className="text-sm sm:text-base font-black pl-1 text-black"
              dir="ltr"
            >
              {(type === 'return' && totalReturnAmount > 0
                ? Number(totalReturnAmount)
                : numTotal
              ).toFixed(2)}{' '}
              ج.م
            </span>
          </div>

          {type !== 'return' && (
            <div className="flex justify-between items-center text-black font-black">
              <span>المدفوع:</span>
              <span dir="ltr" className="pl-1">{numPaid.toFixed(2)} ج.م</span>
            </div>
          )}

          {/* Split Payment Breakdown */}
          {type !== 'return' && isSplit && (
            <div className="bg-white border border-black rounded p-1 my-0.5 text-[9.5px] space-y-0.5" style={{ borderColor: '#000000' }}>
              <div className="text-[9px] font-black text-black border-b border-black pb-0.5" style={{ borderColor: '#000000' }}>
                تفاصيل طرق الدفع (دفع مجزأ):
              </div>
              {normalizedSplits && normalizedSplits.length > 0 ? (
                normalizedSplits.map((s, idx) => (
                  <div key={idx} className="flex justify-between items-center text-black font-bold">
                    <span>{getPaymentMethodArabic(s.method || s.payment_method)}:</span>
                    <span dir="ltr" className="font-black text-black pl-1">{Number(s.amount || 0).toFixed(2)} ج.م</span>
                  </div>
                ))
              ) : (
                <>
                  {Number(cashAmount) > 0 && (
                    <div className="flex justify-between items-center text-black font-bold">
                      <span>نقداً (بالدرج):</span>
                      <span dir="ltr" className="font-black text-black pl-1">{Number(cashAmount).toFixed(2)} ج.م</span>
                    </div>
                  )}
                  {Number(bankTransferAmount) > 0 && (
                    <div className="flex justify-between items-center text-black font-bold">
                      <span>انستاباي / تحويل بنكي:</span>
                      <span dir="ltr" className="font-black text-black pl-1">{Number(bankTransferAmount).toFixed(2)} ج.م</span>
                    </div>
                  )}
                  {Number(cardAmount) > 0 && (
                    <div className="flex justify-between items-center text-black font-bold">
                      <span>بطاقة بنكية (فيزا):</span>
                      <span dir="ltr" className="font-black text-black pl-1">{Number(cardAmount).toFixed(2)} ج.م</span>
                    </div>
                  )}
                  {Number(walletAmount) > 0 && (
                    <div className="flex justify-between items-center text-black font-bold">
                      <span>فودافون كاش:</span>
                      <span dir="ltr" className="font-black text-black pl-1">{Number(walletAmount).toFixed(2)} ج.م</span>
                    </div>
                  )}
                  {Number(customerCreditAmount) > 0 && (
                    <div className="flex justify-between items-center text-black font-bold">
                      <span>مدفوع من رصيد المحفظة:</span>
                      <span dir="ltr" className="font-black text-black pl-1">{Number(customerCreditAmount).toFixed(2)} ج.م</span>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* Remaining / Customer Change */}
          {type !== 'return' &&
            (numRemaining > 0 ? (
              <div className="flex justify-between items-center text-black font-black">
                <span>المتبقي (على العميل):</span>
                <span dir="ltr" className="pl-1">{numRemaining.toFixed(2)} ج.م</span>
              </div>
            ) : (
              <div className="flex justify-between items-center text-black font-black">
                <span>المتبقي (الباقي للعميل):</span>
                <span dir="ltr" className="pl-1">{numChange.toFixed(2)} ج.م</span>
              </div>
            ))}
          {Number(walletOverpaymentAmount) > 0 && (
            <div className="flex justify-between items-center text-black font-bold">
              <span>مُرحّل إلى محفظة العميل:</span>
              <span dir="ltr" className="pl-1">+{Number(walletOverpaymentAmount).toFixed(2)} ج.م</span>
            </div>
          )}
          {customerWalletBalance !== null && customerWalletBalance !== undefined && (
            <div className="flex justify-between items-center text-black font-bold">
              <span>رصيد محفظة العميل الحالي:</span>
              <span dir="ltr" className="pl-1">{Number(customerWalletBalance).toFixed(2)} ج.م</span>
            </div>
          )}
        </div>

        {/* BARCODE, VERIFICATION BADGE & POLICY */}
        <div className="border-t-[1.5px] border-dashed border-black pt-0.5 mt-0.5 mb-0" style={{ borderColor: '#000000' }} />

        {showBarcode && (
          <div className="text-center py-0 overflow-hidden">
            <svg
              ref={barcodeRef}
              className="receipt-barcode mx-auto max-h-7 w-auto max-w-[80%] object-contain"
            ></svg>
          </div>
        )}

        {showQrCode && (
          <div className="flex items-center justify-center gap-1 py-0.5 px-2 my-0.5 bg-white rounded border border-black text-[8.5px] text-black font-black" style={{ borderColor: '#000000' }}>
            <QrCode className="w-2.5 h-2.5 text-black shrink-0" />
            <span>فاتورة إلكترونية موثقة • {branchObj?.name || 'BEBYOON'} POS</span>
            <ShieldCheck className="w-2.5 h-2.5 text-black shrink-0" />
          </div>
        )}

        {/* STORE POLICY & TERMS FOOTER */}
        <div className="text-center pt-0.5 space-y-0 text-[8.5px] text-black font-black leading-tight">
          {effectiveFooterMessage ? (
            <p className="font-black text-black whitespace-pre-line">
              {effectiveFooterMessage}
            </p>
          ) : (
            <>
              <p className="font-black text-black text-[9.5px]">
                شكراً لتعاملكم معنا ✨
              </p>
              <p>البضاعة المباعة تستبدل وتسترجع خلال 14 يوماً وفق الشروط والأحكام</p>
              <p>يشترط إحضار أصل الفاتورة مع بقاء تيكت الصنف الأصلي</p>
            </>
          )}
        </div>

        {/* BOTTOM ACTIONS (Inside card at bottom matching photo, hidden on print) */}
        {showActions && (
          <div className="flex items-center justify-between gap-3 pt-3 border-t border-slate-200 mt-3 no-print">
            <button
              type="button"
              onClick={onPrint}
              className="flex-1 flex items-center justify-center gap-2 py-2 px-5 rounded-full bg-slate-900 hover:bg-black text-white font-bold text-xs shadow-md hover:shadow-lg transition-all duration-200 cursor-pointer active:scale-95"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>طباعة</span>
            </button>

            {onClose && (
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 rounded-full text-slate-600 hover:text-slate-900 hover:bg-slate-100 font-bold text-xs transition-all duration-200 cursor-pointer active:scale-95"
              >
                إغلاق
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export default ThermalReceipt;
