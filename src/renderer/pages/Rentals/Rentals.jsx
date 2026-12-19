import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  Sparkles,
  Calendar,
  Plus,
  Search,
  RotateCcw,
  CheckCircle2,
  Clock,
  AlertTriangle,
  Printer,
  X,
  User,
  Phone,
  ShieldCheck,
  CreditCard,
  DollarSign,
  Tag,
  Check,
  Ban,
  PackageCheck,
  Eye,
  Building2,
  ArrowRightLeft,
  Trash2,
  Shirt,
  RefreshCw,
  Barcode,
  Edit3,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useBranch } from '../../context/BranchContext';
import { useToast } from '../../context/ToastContext';
import { useBalancesLock } from '../../context/BalancesLockContext';
import MaskedBalance from '../../components/common/MaskedBalance';
import api from '../../services/api/client';
import useDebounce from '../../hooks/useDebounce';
import Button from '../../components/ui/Button';
import Input from '../../components/ui/Input';
import Modal from '../../components/ui/Modal';
import Badge from '../../components/ui/Badge';
import { Card, CardHeader } from '../../components/ui/Card';
import StatCard from '../../components/ui/StatCard';
import { printElement } from '../../utils/print';
import { ThermalReceipt } from '../../components/receipts';
import SearchableCombobox from '../../components/forms/SearchableCombobox';


const STATUS_MAP = {
  booked: { label: 'محجوزة', variant: 'warning' },
  active: { label: 'تم الاستلام', variant: 'info' },
  returned: { label: 'تم الإرجاع (خالص)', variant: 'success' },
  sold: { label: 'محولة لبيع', variant: 'purple' },
  cancelled: { label: 'ملغي', variant: 'danger' },
};

export function Rentals() {
  const { user, isAdmin, hasPermission } = useAuth();
  const { activeBranchId, branches } = useBranch();
  const toast = useToast();
  const { isCategoryMasked } = useBalancesLock();

  const canCreateRental = Boolean(isAdmin || hasPermission('rentals.contracts.create'));
  const canEditRental = Boolean(isAdmin || hasPermission('rentals.contracts.edit') || hasPermission('rentals.contracts.create'));
  const canReturnRental = Boolean(isAdmin || hasPermission('rentals.contracts.return') || hasPermission('rentals.contracts.edit'));
  const canCancelRental = Boolean(isAdmin || hasPermission('rentals.contracts.cancel'));

  // Data State
  const [rentals, setRentals] = useState([]);
  const [summary, setSummary] = useState({ booked: 0, active: 0, returned: 0, cancelled: 0 });
  const [loading, setLoading] = useState(true);
  const [rentalInventory, setRentalInventory] = useState([]);
  const [employees, setEmployees] = useState([]);

  // Filters & Tabs
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebounce(search, 300);
  const [invoiceSearch, setInvoiceSearch] = useState('');
  const debouncedInvoiceSearch = useDebounce(invoiceSearch, 300);
  const [statusFilter, setStatusFilter] = useState('all');
  const [activeTab, setActiveTab] = useState('all'); // 'all' | 'today_all' | 'today_pickup' | 'today_return' | 'upcoming'
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [dateField, setDateField] = useState('pickup_date');
  const [page, setPage] = useState(1);
  const [totalRentals, setTotalRentals] = useState(0);
  const [totalPages, setTotalPages] = useState(1);

  // Edit Rental Invoice Modal State & Password Verification
  const [showEditPasswordModal, setShowEditPasswordModal] = useState(false);
  const [pendingEditRental, setPendingEditRental] = useState(null);
  const [editPasswordInput, setEditPasswordInput] = useState('');
  const [editPasswordError, setEditPasswordError] = useState('');
  const [editPasswordChecking, setEditPasswordChecking] = useState(false);
  const [verifiedEditPassword, setVerifiedEditPassword] = useState('');
  const [showEditModal, setShowEditModal] = useState(false);
  const [editingRental, setEditingRental] = useState(null);
  const [editSubmitting, setEditSubmitting] = useState(false);
  const [editAddItemId, setEditAddItemId] = useState('');
  const [editAddModelName, setEditAddModelName] = useState('');
  const [editAddColorFilter, setEditAddColorFilter] = useState('');
  const [editAddSizeFilter, setEditAddSizeFilter] = useState('');
  const [editReplacingItemIdx, setEditReplacingItemIdx] = useState(null);
  const [editReplaceItemId, setEditReplaceItemId] = useState('');
  const [editReplaceModelName, setEditReplaceModelName] = useState('');
  const [editReplaceColorFilter, setEditReplaceColorFilter] = useState('');
  const [editReplaceSizeFilter, setEditReplaceSizeFilter] = useState('');
  const [editInitialSnapshot, setEditInitialSnapshot] = useState('');
  const [editNewCustomName, setEditNewCustomName] = useState('');
  const [editNewCustomPrice, setEditNewCustomPrice] = useState('');
  const [editForm, setEditForm] = useState({
    customer_name: '',
    customer_phone: '',
    national_id: '',
    pickup_date: '',
    return_date: '',
    total_price: '',
    insurance_deposit: '',
    deposit_amount: '',
    deposit_payment_method: 'cash',
    deposit_splits: [
      { method: 'cash', amount: '' },
      { method: 'bank_transfer', amount: '' },
    ],
    pickup_paid_amount: '0',
    pickup_payment_method: 'cash',
    pickup_splits: [
      { method: 'cash', amount: '' },
      { method: 'bank_transfer', amount: '' },
    ],
    seller_id: '',
    notes: '',
    id_card_guarantee: false,
    items: [],
    custom_items: [],
  });

  // Cancel Rental & Refund Modal State
  const [showCancelModal, setShowCancelModal] = useState(false);
  const [selectedRentalForCancel, setSelectedRentalForCancel] = useState(null);
  const [cancelRefundAmount, setCancelRefundAmount] = useState('0');
  const [cancelRefundMethod, setCancelRefundMethod] = useState('cash');
  const [cancelNotes, setCancelNotes] = useState('');
  const [cancelSubmitting, setCancelSubmitting] = useState(false);

  // Reset Rental Counter Modal State (Admin Only - Non-Destructive)
  const [showResetCounterModal, setShowResetCounterModal] = useState(false);
  const [resetCounterScope, setResetCounterScope] = useState('branch');
  const [resettingCounter, setResettingCounter] = useState(false);

  // Barcode Scanner in Booking Modal
  const [barcodeScanInput, setBarcodeScanInput] = useState('');

  // 1-Click Quick Barcode Scanner for Instant Pickup / Return
  const [quickScanInput, setQuickScanInput] = useState('');
  const [quickScanLoading, setQuickScanLoading] = useState(false);
  const quickScanRef = useRef(null);

  // Preparation State (Task 3)
  const [prepList, setPrepList] = useState([]);
  const [prepSummary, setPrepSummary] = useState({ total: 0, preparedCount: 0, unpreparedCount: 0 });
  const [prepLoading, setPrepLoading] = useState(false);
  const [prepUpcomingOnly, setPrepUpcomingOnly] = useState(false);

  // History Ledger State (Task 3)
  const [ledgerItems, setLedgerItems] = useState([]);
  const [ledgerSummary, setLedgerSummary] = useState({
    total_count: 0,
    total_contract_value: 0,
    total_paid: 0,
    total_remaining: 0,
    total_fines: 0,
    total_cash: 0,
    total_electronic: 0,
  });
  const [ledgerLoading, setLedgerLoading] = useState(false);
  const [ledgerStartDate, setLedgerStartDate] = useState(() => {
    const d = new Date();
    d.setDate(1);
    return d.toISOString().split('T')[0];
  });
  const [ledgerEndDate, setLedgerEndDate] = useState(() => new Date().toISOString().split('T')[0]);
  const [ledgerStatusFilter, setLedgerStatusFilter] = useState('');

  // Status Change Modal State
  const [showStatusModal, setShowStatusModal] = useState(false);
  const [selectedRentalForStatus, setSelectedRentalForStatus] = useState(null);
  const [statusNewValue, setStatusNewValue] = useState('booked');
  const [statusNotes, setStatusNotes] = useState('');
  const [statusSubmitting, setStatusSubmitting] = useState(false);

  // Cairo Today Date String (YYYY-MM-DD)
  const cairoTodayStr = useMemo(() => {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Cairo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
  }, []);

  // New Booking Modal State
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [customerName, setCustomerName] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const debouncedCustomerPhone = useDebounce(customerPhone, 300);
  const [nationalId, setNationalId] = useState('');
  const [hasIdGuarantee, setHasIdGuarantee] = useState(true);

  // Multi-Item Rental Booking State
  const [bookingItems, setBookingItems] = useState([]);
  const [selectedInventoryItemId, setSelectedInventoryItemId] = useState('');
  const [customItemName, setCustomItemName] = useState('');
  const [customItemCategory, setCustomItemCategory] = useState('قميص');
  const [customItemPrice, setCustomItemPrice] = useState('');
  const [showCustomItemInput, setShowCustomItemInput] = useState(false);

  const [pickupDate, setPickupDate] = useState(() => new Date().toISOString().split('T')[0]);
  const [returnDate, setReturnDate] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() + 3);
    return d.toISOString().split('T')[0];
  });
  const [totalPrice, setTotalPrice] = useState('');
  const [deposit, setDeposit] = useState('');
  const [paidAmount, setPaidAmount] = useState('');
  const [sellerId, setSellerId] = useState('');
  const [paymentMethod, setPaymentMethod] = useState('cash');

  // Split Payment State (Dual payment channels)
  const [isSplitPayment, setIsSplitPayment] = useState(false);
  const [splitMethod1, setSplitMethod1] = useState('cash');
  const [splitAmount1, setSplitAmount1] = useState('');
  const [splitMethod2, setSplitMethod2] = useState('bank_transfer');
  const [splitAmount2, setSplitAmount2] = useState('');

  const [notes, setNotes] = useState('');

  // Customer auto-suggestions
  const [customerSuggestions, setCustomerSuggestions] = useState([]);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [selectedCustomerWallet, setSelectedCustomerWallet] = useState(0);
  const [saveChangeToWallet, setSaveChangeToWallet] = useState(false);

  // Return Modal State
  const [showReturnModal, setShowReturnModal] = useState(false);
  const [selectedRentalForReturn, setSelectedRentalForReturn] = useState(null);
  const [fineAmount, setFineAmount] = useState('0');
  const [returnSettlementAction, setReturnSettlementAction] = useState('collect'); // 'collect' | 'deduct_deposit' | 'debt'
  const [returnPaidAmount, setReturnPaidAmount] = useState('');
  const [returnPaymentMethod, setReturnPaymentMethod] = useState('cash');
  const [returnNotes, setReturnNotes] = useState('');
  const [returnSubmitting, setReturnSubmitting] = useState(false);

  // Settle Payment Modal State (for rentals with remaining debt)
  const [showSettlePaymentModal, setShowSettlePaymentModal] = useState(false);
  const [selectedRentalForPayment, setSelectedRentalForPayment] = useState(null);
  const [paymentSettleAmount, setPaymentSettleAmount] = useState('');
  const [paymentSettleMethod, setPaymentSettleMethod] = useState('cash');
  const [paymentSettleNotes, setPaymentSettleNotes] = useState('');
  const [paymentSettleSubmitting, setPaymentSettleSubmitting] = useState(false);

  // Add Items Modal State
  const [showAddItemsModal, setShowAddItemsModal] = useState(false);
  const [selectedRentalForAddItems, setSelectedRentalForAddItems] = useState(null);
  const [extraItemsToAdd, setExtraItemsToAdd] = useState([]);
  const [extraCustomName, setExtraCustomName] = useState('');
  const [extraCustomCategory, setExtraCustomCategory] = useState('قميص');
  const [extraCustomPrice, setExtraCustomPrice] = useState('');
  const [extraNotes, setExtraNotes] = useState('');
  const [extraSubmitting, setExtraSubmitting] = useState(false);

  // Multi-draft Booking Tabs ("فتح فاتورة كمان" - up to 4 concurrent rental drafts)
  const createEmptyBookingDraft = useCallback((idx = 1, defaultSellerId = '') => {
    const todayStr = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Cairo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
    const retDate = new Date();
    retDate.setDate(retDate.getDate() + 3);
    const retStr = retDate.toISOString().split('T')[0];
    return {
      id: `draft_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      label: `حجز ${idx}`,
      customerName: '',
      customerPhone: '',
      nationalId: '',
      hasIdGuarantee: true,
      selectedCustomerWallet: 0,
      saveChangeToWallet: false,
      bookingItems: [],
      selectedInventoryItemId: '',
      pickupDate: todayStr,
      returnDate: retStr,
      totalPrice: '',
      deposit: '',
      paidAmount: '',
      sellerId: defaultSellerId,
      paymentMethod: 'cash',
      isSplitPayment: false,
      splitMethod1: 'cash',
      splitAmount1: '',
      splitMethod2: 'bank_transfer',
      splitAmount2: '',
      notes: '',
    };
  }, []);

  const [bookingDrafts, setBookingDrafts] = useState(() => {
    try {
      const saved = sessionStorage.getItem('rental_booking_drafts_v1');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch {}
    return [createEmptyBookingDraft(1, '')];
  });
  const [activeDraftId, setActiveDraftId] = useState(() => bookingDrafts[0]?.id || 'draft_1');

  useEffect(() => {
    try {
      sessionStorage.setItem('rental_booking_drafts_v1', JSON.stringify(bookingDrafts));
    } catch {}
  }, [bookingDrafts]);

  const applyDraftToForm = (draft) => {
    if (!draft) return;
    setCustomerName(draft.customerName || '');
    setCustomerPhone(draft.customerPhone || '');
    setNationalId(draft.nationalId || '');
    setHasIdGuarantee(draft.hasIdGuarantee !== false);
    setSelectedCustomerWallet(Number(draft.selectedCustomerWallet || 0));
    setSaveChangeToWallet(Boolean(draft.saveChangeToWallet));
    setBookingItems(Array.isArray(draft.bookingItems) ? draft.bookingItems : []);
    setSelectedInventoryItemId(draft.selectedInventoryItemId || '');
    setPickupDate(draft.pickupDate || cairoTodayStr);
    setReturnDate(draft.returnDate || cairoTodayStr);
    setTotalPrice(draft.totalPrice || '');
    setDeposit(draft.deposit || '');
    setPaidAmount(draft.paidAmount || '');
    if (draft.sellerId) setSellerId(draft.sellerId);
    setPaymentMethod(draft.paymentMethod || 'cash');
    setIsSplitPayment(Boolean(draft.isSplitPayment));
    setSplitMethod1(draft.splitMethod1 || 'cash');
    setSplitAmount1(draft.splitAmount1 || '');
    setSplitMethod2(draft.splitMethod2 || 'bank_transfer');
    setSplitAmount2(draft.splitAmount2 || '');
    setNotes(draft.notes || '');
  };

  const snapshotCurrentForm = useCallback((existingDraft) => ({
    ...(existingDraft || createEmptyBookingDraft(1, sellerId)),
    customerName,
    customerPhone,
    nationalId,
    hasIdGuarantee,
    selectedCustomerWallet,
    saveChangeToWallet,
    bookingItems,
    selectedInventoryItemId,
    pickupDate,
    returnDate,
    totalPrice,
    deposit,
    paidAmount,
    sellerId,
    paymentMethod,
    isSplitPayment,
    splitMethod1,
    splitAmount1,
    splitMethod2,
    splitAmount2,
    notes,
    label: customerName.trim() ? customerName.trim().slice(0, 14) : (existingDraft?.label || 'حجز'),
  }), [
    customerName, customerPhone, nationalId, hasIdGuarantee, selectedCustomerWallet,
    saveChangeToWallet, bookingItems, selectedInventoryItemId, pickupDate, returnDate,
    totalPrice, deposit, paidAmount, sellerId, paymentMethod, isSplitPayment,
    splitMethod1, splitAmount1, splitMethod2, splitAmount2, notes, createEmptyBookingDraft,
  ]);

  const handleSwitchDraftTab = (targetId) => {
    if (targetId === activeDraftId) return;
    const target = bookingDrafts.find((d) => d.id === targetId);
    if (!target) return;
    setBookingDrafts((prev) =>
      prev.map((d) => (d.id === activeDraftId ? snapshotCurrentForm(d) : d))
    );
    setActiveDraftId(targetId);
    applyDraftToForm(target);
  };

  const handleAddDraftTab = () => {
    if (bookingDrafts.length >= 4) {
      toast.warning('الحد الأقصى 4 فواتير حجز مفتوحة في نفس الوقت');
      return;
    }
    const newDraft = createEmptyBookingDraft(bookingDrafts.length + 1, sellerId);
    setBookingDrafts((prev) => [
      ...prev.map((d) => (d.id === activeDraftId ? snapshotCurrentForm(d) : d)),
      newDraft,
    ]);
    setActiveDraftId(newDraft.id);
    applyDraftToForm(newDraft);
  };

  const handleCloseDraftTab = (tabId, e) => {
    if (e) e.stopPropagation();
    if (bookingDrafts.length <= 1) {
      const fresh = createEmptyBookingDraft(1, sellerId);
      setBookingDrafts([fresh]);
      setActiveDraftId(fresh.id);
      applyDraftToForm(fresh);
      return;
    }
    const remainingDrafts = bookingDrafts.filter((d) => d.id !== tabId);
    setBookingDrafts(remainingDrafts);
    if (activeDraftId === tabId) {
      const next = remainingDrafts[0];
      setActiveDraftId(next.id);
      applyDraftToForm(next);
    }
  };

  // Thermal Receipt Modal
  const [showReceiptModal, setShowReceiptModal] = useState(false);
  const [selectedReceiptRental, setSelectedReceiptRental] = useState(null);
  const [rentalSettings, setRentalSettings] = useState({
    rental_footer: 'يرجى إحضار هذا الإيصال عند الاستلام والتسليم • شكراً لثقتكم بنا',
  });

  useEffect(() => {
    let cancelled = false;
    api.get('/public/settings').then((res) => {
      if (cancelled || !res) return;
      const data = res.settings || res;
      if (data && typeof data === 'object') {
        setRentalSettings((prev) => ({
          ...prev,
          ...(data.rental_footer ? { rental_footer: data.rental_footer } : {}),
        }));
      }
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [activeBranchId]);

  // Sale Conversion Modal State
  const [showSaleConversionModal, setShowSaleConversionModal] = useState(false);
  const [selectedRentalForSale, setSelectedRentalForSale] = useState(null);
  const [salePrice, setSalePrice] = useState('');
  const [salePaymentMethod, setSalePaymentMethod] = useState('cash');
  const [saleSelectedRentalIds, setSaleSelectedRentalIds] = useState([]);
  const [saleSelectedCustomIndices, setSaleSelectedCustomIndices] = useState([]);
  const [saleDeductPaid, setSaleDeductPaid] = useState('0');
  const [saleDeductManualOverride, setSaleDeductManualOverride] = useState(false);
  const [saleRemainingRentalTotal, setSaleRemainingRentalTotal] = useState('');
  const [saleIsSplitPayment, setSaleIsSplitPayment] = useState(false);
  const [salePaymentSplits, setSalePaymentSplits] = useState([
    { method: 'cash', amount: '' },
    { method: 'bank_transfer', amount: '' },
  ]);
  const [saleConverting, setSaleConverting] = useState(false);
  const [salePayMode, setSalePayMode] = useState('full'); // 'full' | 'partial'
  const [salePaidNow, setSalePaidNow] = useState('');
  const [salePaidNowManual, setSalePaidNowManual] = useState(false);
  const [showSaleInvoiceModal, setShowSaleInvoiceModal] = useState(false);
  const [saleInvoiceData, setSaleInvoiceData] = useState(null);

  // Sold Rental Pay Remaining Modal State
  const [showSalePayRemainingModal, setShowSalePayRemainingModal] = useState(false);
  const [selectedSoldRentalForPayment, setSelectedSoldRentalForPayment] = useState(null);
  const [salePayRemainingAmount, setSalePayRemainingAmount] = useState('');
  const [salePayRemainingMethod, setSalePayRemainingMethod] = useState('cash');
  const [salePayRemainingSubmitting, setSalePayRemainingSubmitting] = useState(false);

  // Load Rentals Summary
  const fetchSummary = useCallback(async () => {
    try {
      const branchQuery = (activeBranchId && activeBranchId !== 'all') ? `?branch_id=${activeBranchId}` : '';
      const [res, prepRes] = await Promise.all([
        api.get(`/rentals/summary${branchQuery}`),
        api.get(`/rentals/preparation${branchQuery}`).catch(() => null),
      ]);
      if (res) setSummary(res);
      if (prepRes?.summary) setPrepSummary(prepRes.summary);
    } catch {}
  }, [activeBranchId]);

  // Reset page to 1 when filters change
  useEffect(() => {
    setPage(1);
  }, [activeBranchId, statusFilter, debouncedSearch, debouncedInvoiceSearch, fromDate, toDate, dateField]);

  // Load Rentals List
  const fetchRentals = useCallback(async (silent = false) => {
    try {
      if (!silent) setLoading(true);
      const query = new URLSearchParams();
      if (activeBranchId && activeBranchId !== 'all') query.append('branch_id', activeBranchId);
      if (statusFilter !== 'all') query.append('status', statusFilter);
      if (debouncedInvoiceSearch.trim()) query.append('invoice_number', debouncedInvoiceSearch.trim());
      if (debouncedSearch.trim()) query.append('search', debouncedSearch.trim());
      if (fromDate) query.append('fromDate', fromDate);
      if (toDate) query.append('toDate', toDate);
      if (fromDate || toDate) query.append('dateField', dateField);
      query.append('page', String(page));
      query.append('limit', '50');

      const data = await api.get(`/rentals?${query.toString()}`);
      const list = Array.isArray(data) ? data : (data?.rentals || data?.data || data?.items || []);
      setRentals(list);
      setTotalRentals(Number(data?.total ?? list.length));
      setTotalPages(Math.max(1, Number(data?.totalPages ?? data?.total_pages ?? 1)));
    } catch (err) {
      console.error('Failed to load rentals:', err);
    } finally {
      if (!silent) setLoading(false);
    }
  }, [activeBranchId, statusFilter, debouncedSearch, debouncedInvoiceSearch, fromDate, toDate, dateField, page]);

  // Load Preparation List (Task 3)
  const fetchPreparation = useCallback(async (silent = false) => {
    try {
      if (!silent) setPrepLoading(true);
      const query = new URLSearchParams();
      if (activeBranchId && activeBranchId !== 'all') query.append('branch_id', activeBranchId);
      if (prepUpcomingOnly) query.append('upcoming', 'true');
      const res = await api.get(`/rentals/preparation?${query.toString()}`);
      if (res && res.items) {
        setPrepList(res.items);
        setPrepSummary(res.summary || { total: 0, preparedCount: 0, unpreparedCount: 0 });
      }
    } catch (err) {
      console.error('Failed to load preparation list:', err);
    } finally {
      if (!silent) setPrepLoading(false);
    }
  }, [activeBranchId, prepUpcomingOnly]);

  // Toggle Suit Preparation Status (Task 3)
  const handleTogglePrepare = async (rentalId, currentStatus) => {
    try {
      const nextStatus = !currentStatus;
      await api.put(`/rentals/${rentalId}/prepare`, { is_prepared: nextStatus });
      toast.success(nextStatus ? 'تم تأكيد تجهيز البدلة بالجراب 👔✨' : 'تم إلغاء حالة التجهيز ↩️');
      fetchPreparation();
      fetchRentals();
    } catch (err) {
      toast.error(err.message || 'فشل تحديث حالة تجهيز البدلة');
    }
  };

  // Load History Ledger (Task 3)
  const fetchLedger = useCallback(async (silent = false) => {
    try {
      if (!silent) setLedgerLoading(true);
      const query = new URLSearchParams();
      if (activeBranchId && activeBranchId !== 'all') query.append('branch_id', activeBranchId);
      if (ledgerStartDate) query.append('start_date', ledgerStartDate);
      if (ledgerEndDate) query.append('end_date', ledgerEndDate);
      if (ledgerStatusFilter) query.append('status', ledgerStatusFilter);

      const res = await api.get(`/rentals/history-ledger?${query.toString()}`);
      if (res && res.items) {
        setLedgerItems(res.items);
        setLedgerSummary(res.summary || {
          total_count: 0,
          total_contract_value: 0,
          total_paid: 0,
          total_remaining: 0,
          total_fines: 0,
          total_cash: 0,
          total_electronic: 0,
        });
      }
    } catch (err) {
      console.error('Failed to load history ledger:', err);
    } finally {
      if (!silent) setLedgerLoading(false);
    }
  }, [activeBranchId, ledgerStartDate, ledgerEndDate, ledgerStatusFilter]);

  useEffect(() => {
    const refreshActiveView = (silent = false) => {
      if (activeTab === 'preparation') {
        fetchPreparation(silent);
      } else if (activeTab === 'ledger') {
        fetchLedger(silent);
      } else {
        fetchRentals(silent);
        fetchSummary();
      }
    };
    refreshActiveView(false);

    const handleSyncCompleted = () => {
      refreshActiveView(true);
    };
    window.addEventListener('elwazeer:sync-completed', handleSyncCompleted);
    return () => window.removeEventListener('elwazeer:sync-completed', handleSyncCompleted);
  }, [activeTab, fetchPreparation, fetchLedger, fetchRentals, fetchSummary]);

  // Load Lookups (Rental Inventory and Employees)
  const loadLookups = useCallback(async () => {
    try {
      const branchParam = (activeBranchId && activeBranchId !== 'all') ? `?branch_id=${activeBranchId}` : '';
      const invUrl = (activeBranchId && activeBranchId !== 'all') ? `/rental-inventory?all=true&branch_id=${activeBranchId}` : '/rental-inventory?all=true';
      const optUrl = `/employees/active-sellers${branchParam}`;
      const empUrl = `/employees${branchParam}`;

      const [invRes, optRes] = await Promise.all([
        api.get(invUrl).catch(() => []),
        api.get(optUrl).catch(() => null),
      ]);

      setRentalInventory(Array.isArray(invRes) ? invRes : (invRes?.items || invRes?.data || []));

      let empList = [];
      if (Array.isArray(optRes) && optRes.length > 0) {
        empList = optRes;
      } else {
        const empRes = await api.get(empUrl).catch(() => []);
        empList = Array.isArray(empRes) ? empRes : (empRes?.items || empRes?.employees || empRes?.data || []);
      }

      setEmployees(empList);
      if (empList.length > 0) {
        const sellerStillValid = sellerId && empList.some((e) => String(e.id) === String(sellerId));
        if (!sellerStillValid) {
          setSellerId(empList[0].id.toString());
        }
      } else {
        setSellerId('');
      }
    } catch (err) {
      console.error('Failed to load lookups:', err);
    }
  }, [activeBranchId, sellerId]);

  useEffect(() => {
    loadLookups();
    const handleSyncCompleted = () => {
      loadLookups();
    };
    window.addEventListener('elwazeer:sync-completed', handleSyncCompleted);
    return () => window.removeEventListener('elwazeer:sync-completed', handleSyncCompleted);
  }, [loadLookups]);

  // When new booking modal opens, ensure lookups are loaded
  const customerSearchTimeoutRef = useRef(null);

  useEffect(() => {
    return () => {
      if (customerSearchTimeoutRef.current) clearTimeout(customerSearchTimeoutRef.current);
    };
  }, []);

  useEffect(() => {
    if (showCreateModal) {
      loadLookups();
    }
  }, [showCreateModal, loadLookups]);

  const rentalInventoryOptions = useMemo(() => {
    return (rentalInventory || []).map((item) => ({
      value: item.id.toString(),
      label: `#${item.id} - ${item.name}${item.barcode ? ` [باركود: ${item.barcode}]` : ''}${item.category ? ` (${item.category})` : ''}${item.color ? ` (${item.color})` : ''}${item.size_cut ? ` [${item.size_cut}]` : ''} - سعر الإيجار: ${Number(item.rental_price || item.price || 0).toLocaleString()} ج.م`,
    }));
  }, [rentalInventory]);

  // Search customers on typing (debounced)
  const searchCustomers = (query) => {
    if (customerSearchTimeoutRef.current) {
      clearTimeout(customerSearchTimeoutRef.current);
    }
    if (!query || query.length < 2) {
      setCustomerSuggestions([]);
      setShowSuggestions(false);
      return;
    }
    customerSearchTimeoutRef.current = setTimeout(async () => {
      try {
        const branchParam = (activeBranchId && activeBranchId !== 'all') ? `&branch_id=${activeBranchId}` : '';
        const data = await api.get(`/customers?search=${encodeURIComponent(query)}${branchParam}`);
        const list = Array.isArray(data) ? data : (data?.customers || data?.data || data?.items || []);
        setCustomerSuggestions(list);
        setShowSuggestions(list.length > 0);
      } catch {
        setCustomerSuggestions([]);
      }
    }, 250);
  };

  useEffect(() => {
    if (!debouncedCustomerPhone || debouncedCustomerPhone.length < 2) {
      setCustomerSuggestions([]);
      setShowSuggestions(false);
      return;
    }
    let isCurrent = true;
    const runSearch = async () => {
      try {
        const branchParam = (activeBranchId && activeBranchId !== 'all') ? `&branch_id=${activeBranchId}` : '';
        const data = await api.get(`/customers?search=${encodeURIComponent(debouncedCustomerPhone)}${branchParam}`);
        if (!isCurrent) return;
        const list = Array.isArray(data) ? data : (data?.customers || data?.data || data?.items || []);
        setCustomerSuggestions(list);
        setShowSuggestions(list.length > 0);
      } catch {
        if (isCurrent) setCustomerSuggestions([]);
      }
    };
    runSearch();
    return () => {
      isCurrent = false;
    };
  }, [debouncedCustomerPhone, activeBranchId]);

  // Helper to recalculate total price and deposit from booking items
  const recalcTotals = (items) => {
    const sum = items.reduce((acc, it) => acc + (Number(it.price) || 0), 0);
    setTotalPrice(sum > 0 ? sum.toString() : '');
    if (!deposit || deposit === '0' || deposit === '500') {
      const hasSuit = items.some(
        (it) => (it.category || '').toLowerCase().includes('suit') || (it.category || '').includes('بدل')
      );
      setDeposit(hasSuit ? '500' : '200');
    }
  };

  // Add Item from Rental Inventory
  const handleAddInventoryItem = (itemId) => {
    const targetId = itemId || selectedInventoryItemId;
    if (!targetId) return;
    const item = rentalInventory.find((i) => i.id.toString() === targetId.toString());
    if (!item) return;

    const newItem = {
      id: item.id,
      rental_inventory_id: item.id,
      name: item.name,
      category: item.category || 'بدلة تأجير',
      color: item.color,
      size_cut: item.size_cut,
      barcode: item.barcode,
      price: Number(item.rental_price || item.price || 0),
      is_custom: false,
    };

    setBookingItems((prev) => {
      const updated = [...prev, newItem];
      recalcTotals(updated);
      return updated;
    });
    setSelectedInventoryItemId('');
  };

  // Quick Add Standard Accessory Preset
  const handleQuickAddAccessory = (accName, accCategory, accPrice) => {
    const newItem = {
      id: `custom_${Date.now()}_${Math.random().toString(36).substr(2, 4)}`,
      name: accName,
      category: accCategory,
      price: Number(accPrice || 0),
      is_custom: true,
    };

    setBookingItems((prev) => {
      const updated = [...prev, newItem];
      recalcTotals(updated);
      return updated;
    });
  };

  // Add Custom Accessory from input
  const handleAddCustomAccessory = () => {
    if (!customItemName.trim()) {
      toast.error('الرجاء إدخال اسم القطعة أو الملحق');
      return;
    }
    const price = Number(customItemPrice) || 0;
    const newItem = {
      id: `custom_${Date.now()}_${Math.random().toString(36).substr(2, 4)}`,
      name: customItemName.trim(),
      category: customItemCategory || 'إكسسوار',
      price,
      is_custom: true,
    };

    setBookingItems((prev) => {
      const updated = [...prev, newItem];
      recalcTotals(updated);
      return updated;
    });

    setCustomItemName('');
    setCustomItemPrice('');
    setShowCustomItemInput(false);
  };

  // Remove Item from Booking
  const handleRemoveBookingItem = (index) => {
    setBookingItems((prev) => {
      const updated = prev.filter((_, i) => i !== index);
      recalcTotals(updated);
      return updated;
    });
  };

  // Update Item Price in Booking
  const handleUpdateItemPrice = (index, newPrice) => {
    setBookingItems((prev) => {
      const updated = prev.map((item, i) =>
        i === index ? { ...item, price: Math.max(0, Number(newPrice) || 0) } : item
      );
      recalcTotals(updated);
      return updated;
    });
  };

  // Handle Split Amounts
  const handleSplitAmount1Change = (val) => {
    setSplitAmount1(val);
    const a1 = Number(val) || 0;
    const a2 = Number(splitAmount2) || 0;
    setPaidAmount((a1 + a2).toString());
  };

  const handleSplitAmount2Change = (val) => {
    setSplitAmount2(val);
    const a1 = Number(splitAmount1) || 0;
    const a2 = Number(val) || 0;
    setPaidAmount((a1 + a2).toString());
  };

  const handleFillRemainderToSplit2 = () => {
    const target = Number(paidAmount) || Number(totalPrice) || 0;
    const a1 = Number(splitAmount1) || 0;
    const remainder = Math.max(0, target - a1);
    setSplitAmount2(remainder.toString());
    setPaidAmount((a1 + remainder).toString());
  };

  // Submit New Rental Booking
  const handleCreateSubmit = async (e) => {
    e.preventDefault();
    if (!customerName.trim() || !customerPhone.trim()) {
      toast.error('الرجاء إدخال بيانات العميل ورقم الهاتف');
      return;
    }
    if (bookingItems.length === 0) {
      toast.error('الرجاء إضافة قطعة تأجير واحدة على الأقل للحجز (بدلة، قميص، أو إكسسوار)');
      return;
    }
    if (!sellerId) {
      toast.error('الرجاء اختيار الموظف المسؤول عن الحجز');
      return;
    }

    setSubmitting(true);
    try {
      const price = Number(totalPrice) || 0;
      const dep = Number(deposit) || 0;
      let paid = Number(paidAmount) || 0;
      let finalMethod = paymentMethod;
      let splitsArray = null;

      if (isSplitPayment) {
        const a1 = Number(splitAmount1) || 0;
        const a2 = Number(splitAmount2) || 0;
        if (a1 <= 0 || a2 <= 0) {
          toast.error('يرجى إدخال مبالغ صحيحة للوسيلتين في الدفع المجزأ');
          setSubmitting(false);
          return;
        }
        if (splitMethod1 === splitMethod2) {
          toast.error('لا يمكن اختيار نفس وسيلة الدفع مرتين في الدفع المجزأ');
          setSubmitting(false);
          return;
        }
        finalMethod = 'split';
        paid = a1 + a2;
        splitsArray = [
          { method: splitMethod1, amount: a1 },
          { method: splitMethod2, amount: a2 },
        ];
      }

      const shouldSaveChangeToWallet = Boolean(saveChangeToWallet && paid > price && customerPhone.trim());
      const remaining = shouldSaveChangeToWallet ? 0 : Math.max(0, price - paid);
      const usedCustomerCredit = isSplitPayment
        ? (splitMethod1 === 'customer_credit' ? Number(splitAmount1 || 0) : 0) + (splitMethod2 === 'customer_credit' ? Number(splitAmount2 || 0) : 0)
        : (finalMethod === 'customer_credit' ? paid : 0);
      if (usedCustomerCredit > 0 && usedCustomerCredit > selectedCustomerWallet + 0.01) {
        toast.error(`رصيد محفظة العميل غير كافٍ (المتاح: ${selectedCustomerWallet.toLocaleString()} ج.م)`);
        setSubmitting(false);
        return;
      }

      // Separate inventory items from custom accessories
      const invItems = bookingItems.filter((it) => !it.is_custom && it.id);
      const customItems = bookingItems.filter((it) => it.is_custom || !it.id);

      const payload = {
        customer_name: customerName.trim(),
        customer_phone: customerPhone.trim(),
        national_id: nationalId.trim(),
        branch_id: activeBranchId && activeBranchId !== 'all'
          ? Number(activeBranchId)
          : (user?.branch_id ? Number(user.branch_id) : (branches[0]?.id || 1)),
        rental_inventory_id: invItems[0]?.id || null,
        items: invItems.map((it) => ({ id: it.id, name: it.name, category: it.category, price: it.price })),
        custom_items: customItems.map((it) => ({
          name: it.name,
          category: it.category,
          price: it.price,
          is_custom: true,
        })),
        pickup_date: pickupDate,
        return_date: returnDate,
        total_price: price,
        deposit: dep,
        paid_amount: paid,
        remaining,
        id_card_guarantee: hasIdGuarantee,
        seller_id: sellerId ? Number(sellerId) : null,
        payment_method: finalMethod,
        payment_splits: splitsArray ? JSON.stringify(splitsArray) : null,
        save_change_to_wallet: shouldSaveChangeToWallet,
        notes: notes.trim(),
      };

      const res = await api.post('/rentals', payload);
      toast.success('تم تسجيل وحفظ حجز التأجير بنجاح! ✨');

      // Remove completed draft tab or reset if single tab
      if (bookingDrafts.length > 1) {
        const remainingTabs = bookingDrafts.filter((d) => d.id !== activeDraftId);
        setBookingDrafts(remainingTabs);
        const nextTab = remainingTabs[0];
        setActiveDraftId(nextTab.id);
        applyDraftToForm(nextTab);
        setShowCreateModal(true);
      } else {
        setShowCreateModal(false);
        const fresh = createEmptyBookingDraft(1, sellerId);
        setBookingDrafts([fresh]);
        setActiveDraftId(fresh.id);
        applyDraftToForm(fresh);
      }

      fetchRentals();
      fetchSummary();

      // Show receipt with all booking items and payment details
      const chosenSeller = employees.find((e) => e.id.toString() === sellerId?.toString());
      setSelectedReceiptRental({
        ...res,
        items: bookingItems,
        customer_name: customerName.trim(),
        customer_phone: customerPhone.trim(),
        seller_name: chosenSeller?.name || res.seller_name || 'مسؤول الحجز',
        payment_method: finalMethod,
        payment_splits: splitsArray,
        paid_amount: paid,
        total_price: price,
        remaining,
        deposit: dep,
        booking_date: res.booking_date || cairoTodayStr,
      });
      setShowReceiptModal(true);
    } catch (err) {
      toast.error(err.message || 'فشل تسجيل الحجز');
    } finally {
      setSubmitting(false);
    }
  };

  // Handle Barcode Scan or Search in New Booking Modal
  const handleBarcodeScanOrSearch = async (e) => {
    if (e && e.key && e.key !== 'Enter') return;
    if (e && e.preventDefault) e.preventDefault();
    const code = barcodeScanInput.trim();
    if (!code) return;

    // 1. Match local loaded inventory
    let found = rentalInventory.find(
      (it) =>
        (it.barcode && it.barcode.toLowerCase() === code.toLowerCase()) ||
        it.id.toString() === code ||
        (it.name && it.name.toLowerCase().includes(code.toLowerCase()))
    );

    // 2. If not found in loaded page, query backend
    if (!found) {
      try {
        const branchParam = (activeBranchId && activeBranchId !== 'all') ? `&branch_id=${activeBranchId}` : '';
        const res = await api.get(`/rental-inventory?search=${encodeURIComponent(code)}${branchParam}`);
        const items = Array.isArray(res) ? res : (res?.items || res?.data || []);
        if (items.length > 0) {
          found = items[0];
          setRentalInventory((prev) => [found, ...prev.filter((p) => p.id !== found.id)]);
        }
      } catch {}
    }

    if (found) {
      handleAddInventoryItem(found.id);
      setBarcodeScanInput('');
      toast.success(`تمت إضافة "${found.name}" بنجاح!`);
    } else {
      toast.error(`عفواً، لم يتم العثور على بدلة بالباركود (${code})`);
    }
  };

  // Open Status Change Modal
  const openStatusModal = (rental) => {
    setSelectedRentalForStatus(rental);
    setStatusNewValue(rental.status || 'booked');
    setStatusNotes('');
    setShowStatusModal(true);
  };

  // Open Return Modal
  const openReturnModal = (rental) => {
    setSelectedRentalForReturn(rental);
    setFineAmount(rental.suggested_fine ? rental.suggested_fine.toString() : '0');
    const rem = Number(rental.remaining || 0);
    if (rem > 0) {
      setReturnSettlementAction('collect');
      setReturnPaidAmount(rem.toString());
    } else {
      setReturnSettlementAction('collect');
      setReturnPaidAmount('0');
    }
    setReturnPaymentMethod('cash');
    setReturnNotes('');
    setShowReturnModal(true);
  };

  // Handle 1-Click Quick Barcode Scan (Instant Pickup / Return)
  const handleQuickScan = async (e) => {
    if (e && e.key && e.key !== 'Enter') return;
    if (e && e.preventDefault) e.preventDefault();
    const c = quickScanInput.trim();
    if (!c) return;

    try {
      setQuickScanLoading(true);
      const branchToUse = (activeBranchId && activeBranchId !== 'all') ? activeBranchId : undefined;
      const res = await api.post('/rentals/scan-action', { barcode: c, branch_id: branchToUse });

      if (res.action === 'picked_up') {
        toast.success(res.message || 'تم تسليم البدلة للعميل بنجاح! 👗');
        setQuickScanInput('');
        fetchRentals();
        fetchSummary();
      } else if (res.action === 'returned') {
        toast.success(res.message || 'تم إرجاع البدلة للمخزن بنجاح! ✨');
        setQuickScanInput('');
        fetchRentals();
        fetchSummary();
      } else if (res.action === 'requires_payment') {
        setQuickScanInput('');
        toast.info(res.message);
        if (res.type === 'pickup') {
          openStatusModal(res.rental);
        } else {
          openReturnModal(res.rental);
        }
      } else if (res.action === 'info') {
        toast.info(res.message);
        setQuickScanInput('');
      } else {
        toast.warning(res.message || 'لم يتم العثور على حجز');
      }
    } catch (err) {
      toast.error(err.message || 'فشل معالجة الباركود');
    } finally {
      setQuickScanLoading(false);
      if (quickScanRef.current) {
        quickScanRef.current.focus();
      }
    }
  };


  // Submit Status Change
  const handleUpdateStatus = async (e) => {
    if (e) e.preventDefault();
    if (!selectedRentalForStatus) return;
    try {
      setStatusSubmitting(true);
      await api.put(`/rentals/${selectedRentalForStatus.id}/status`, {
        status: statusNewValue,
        notes: statusNotes,
      });
      toast.success('تم تعديل حالة الحجز بنجاح!');
      setShowStatusModal(false);
      fetchRentals();
      fetchSummary();
    } catch (err) {
      toast.error(err.message || 'فشل تعديل حالة الحجز');
    } finally {
      setStatusSubmitting(false);
    }
  };

  // Pickup Rental
  const handlePickup = async (rentalId) => {
    if (!confirm('هل تريد تأكيد تسليم القطعة للعميل وبدء فترة التأجير؟')) return;
    try {
      await api.put(`/rentals/${rentalId}/pickup`);
      toast.success('تم تأكيد تسليم القطعة بنجاح! 👗');
      fetchRentals();
      fetchSummary();
    } catch (err) {
      toast.error(err.message || 'فشل تأكيد الاستلام');
    }
  };

  // Cancel Rental (opens refund confirmation modal)
  const openCancelModal = (rental) => {
    setSelectedRentalForCancel(rental);
    const totalPaid = Number(rental.paid_amount ?? rental.deposit ?? 0);
    setCancelRefundAmount(String(totalPaid));
    const prefMethod = rental.payment_method && rental.payment_method !== 'split' ? rental.payment_method : 'cash';
    setCancelRefundMethod(prefMethod);
    setCancelNotes('');
    setShowCancelModal(true);
  };

  const handleCancelSubmit = async (e) => {
    if (e) e.preventDefault();
    if (!selectedRentalForCancel) return;
    try {
      setCancelSubmitting(true);
      await api.put(`/rentals/${selectedRentalForCancel.id}/cancel`, {
        refund_amount: Math.max(0, Number(cancelRefundAmount || 0)),
        refund_method: cancelRefundMethod,
        notes: cancelNotes.trim(),
      });
      toast.success('تم إلغاء الحجز وتسجيل قيد الاسترداد بنجاح');
      setShowCancelModal(false);
      setSelectedRentalForCancel(null);
      fetchRentals();
      fetchSummary();
    } catch (err) {
      toast.error(err.message || 'فشل إلغاء الحجز');
    } finally {
      setCancelSubmitting(false);
    }
  };


  // Submit Return
  const handleReturnSubmit = async (e) => {
    e.preventDefault();
    if (!selectedRentalForReturn) return;

    const rem = Number(selectedRentalForReturn.remaining || 0);
    const fine = Number(fineAmount) || 0;

    if (rem > 0) {
      if (!returnSettlementAction) {
        toast.warning('يرجى اختيار طريقة تسوية المتبقي');
        return;
      }
      if (returnSettlementAction === 'collect') {
        const paid = Number(returnPaidAmount);
        if (isNaN(paid) || paid <= 0) {
          toast.warning('يرجى إدخال مبلغ تحصيل صحيح أكبر من الصفر');
          return;
        }
        if (paid > rem) {
          toast.warning(`المبلغ المحصل (${paid} ج.م) لا يمكن أن يتجاوز المتبقي المطلوب (${rem} ج.م)`);
          return;
        }
      } else if (returnSettlementAction === 'deduct_deposit') {
        const dep = Number(selectedRentalForReturn.deposit || 0);
        const avail = Math.max(0, dep - fine);
        if (avail <= 0) {
          toast.warning('مبلغ التأمين المتاح 0 ج.م ولا يمكن الخصم منه');
          return;
        }
      }
    }

    setReturnSubmitting(true);
    try {
      await api.put(`/rentals/${selectedRentalForReturn.id}/return`, {
        fine,
        settlement_action: rem > 0 ? returnSettlementAction : 'collect',
        paid_amount: rem > 0 ? Number(returnPaidAmount) || 0 : 0,
        payment_method: returnPaymentMethod,
        notes: returnNotes.trim(),
      });
      toast.success('تم استرجاع القطعة وتسوية الحساب بنجاح! ✅');
      setShowReturnModal(false);
      fetchRentals();
      fetchSummary();
    } catch (err) {
      toast.error(err.message || 'فشل استرجاع الإيجار');
    } finally {
      setReturnSubmitting(false);
    }
  };

  // Open Settle Payment Modal
  const openSettlePaymentModal = (rental) => {
    setSelectedRentalForPayment(rental);
    setPaymentSettleAmount(rental.remaining ? rental.remaining.toString() : '');
    setPaymentSettleMethod('cash');
    setPaymentSettleNotes('');
    setShowSettlePaymentModal(true);
  };

  // Open Add Items Modal
  const openAddItemsModal = (rental) => {
    setSelectedRentalForAddItems(rental);
    setExtraItemsToAdd([]);
    setExtraCustomName('');
    setExtraCustomCategory('قميص');
    setExtraCustomPrice('');
    setExtraNotes('');
    setShowAddItemsModal(true);
  };

  // Submit Add Items
  const handleAddItemsSubmit = async (e) => {
    e.preventDefault();
    if (!selectedRentalForAddItems) return;
    const finalItems = [...extraItemsToAdd];
    if (extraCustomName.trim()) {
      finalItems.push({
        name: extraCustomName.trim(),
        category: extraCustomCategory,
        price: Number(extraCustomPrice) || 0,
        is_custom: true,
      });
    }
    if (finalItems.length === 0) {
      toast.warning('يرجى إضافة قطعة أو ملحق أولاً');
      return;
    }

    setExtraSubmitting(true);
    try {
      const res = await api.post(`/rentals/${selectedRentalForAddItems.id}/items`, {
        custom_items: finalItems,
        notes: extraNotes.trim(),
      });

      toast.success(res?.message || 'تمت إضافة القطع والملحقات بنجاح! ✨');
      setShowAddItemsModal(false);
      fetchRentals();
      fetchSummary();
    } catch (err) {
      toast.error(err.message || 'فشل إضافة القطع للحجز');
    } finally {
      setExtraSubmitting(false);
    }
  };

  // Submit Settle Payment
  const handleSettlePaymentSubmit = async (e) => {
    e.preventDefault();
    if (!selectedRentalForPayment) return;
    const pay = Number(paymentSettleAmount);
    if (!pay || pay <= 0) {
      toast.warning('يرجى إدخال مبلغ سداد صحيح أكبر من الصفر');
      return;
    }
    const maxPay = Number(selectedRentalForPayment.remaining || 0);
    if (pay > maxPay) {
      toast.warning(`المبلغ المدخل (${pay}) أكبر من المتبقي المطلوب (${maxPay})`);
      return;
    }

    setPaymentSettleSubmitting(true);
    try {
      await api.put(`/rentals/${selectedRentalForPayment.id}/settle-payment`, {
        paid_amount: pay,
        payment_method: paymentSettleMethod,
        notes: paymentSettleNotes.trim(),
      });
      toast.success('تم تسجيل سداد المبلغ بنجاح! ✨');
      setShowSettlePaymentModal(false);
      fetchRentals();
      fetchSummary();
    } catch (err) {
      toast.error(err.message || 'فشل تسجيل السداد');
    } finally {
      setPaymentSettleSubmitting(false);
    }
  };

  // Open Sale Conversion Modal (supports pre-selecting a specific piece via options)
  const openSaleConversionModal = (rental, options = {}) => {
    const rawItems = Array.isArray(rental.items) ? rental.items : [];
    const invIds = rawItems
      .filter((it) => it && !it.is_custom && (it.rental_id || it.id))
      .map((it) => Number(it.rental_id || it.id))
      .filter((n) => Number.isFinite(n) && n > 0);
    const effectiveInvIds = invIds.length > 0 ? invIds : [Number(rental.id)];
    const customList = Array.isArray(rental.custom_items)
      ? rental.custom_items
      : rawItems.filter((it) => it && it.is_custom);
    const customIdxs = customList.map((_, idx) => idx);

    let selectedInvIds = effectiveInvIds;
    let selectedCustomIdxs = customIdxs;
    if (options.onlyRentalId) {
      selectedInvIds = [Number(options.onlyRentalId)];
      selectedCustomIdxs = [];
    } else if (options.onlyCustomIndex !== undefined && options.onlyCustomIndex !== null) {
      selectedInvIds = [];
      selectedCustomIdxs = [Number(options.onlyCustomIndex)];
    }

    const totalSelectable = effectiveInvIds.length + customIdxs.length;
    const selectedCount = selectedInvIds.length + selectedCustomIdxs.length;
    const isPartialInit = selectedCount > 0 && selectedCount < totalSelectable;

    let initPrice = rental.total_price ? Number(rental.total_price) * 2 : 500;
    if (isPartialInit) {
      if (options.onlyCustomIndex !== undefined && options.onlyCustomIndex !== null) {
        const cItem = customList[Number(options.onlyCustomIndex)];
        const cPrice = Number(cItem?.price || 0);
        initPrice = cPrice > 0 ? cPrice : 100;
      } else if (rental.total_price && totalSelectable > 0) {
        initPrice = Math.max(100, Math.round((Number(rental.total_price) * 2) / totalSelectable));
      }
    }

    const alreadyPaid = Math.max(0, Number(rental.paid_amount ?? rental.deposit ?? 0));
    const initDeduct = isPartialInit ? 0 : Math.min(initPrice, alreadyPaid);
    const remCount = Math.max(0, totalSelectable - selectedCount);
    const initRemTotal = isPartialInit && totalSelectable > 0
      ? Math.max(0, Math.round(Number(rental.total_price || 0) * (remCount / totalSelectable)))
      : Math.max(0, Number(rental.total_price || 0));

    setSelectedRentalForSale(rental);
    setSaleSelectedRentalIds(selectedInvIds);
    setSaleSelectedCustomIndices(selectedCustomIdxs);
    setSalePrice(String(initPrice));
    setSaleDeductPaid(String(initDeduct));
    setSaleDeductManualOverride(false);
    setSaleRemainingRentalTotal(String(initRemTotal));
    const prefMethod = rental.payment_method && rental.payment_method !== 'split' ? rental.payment_method : 'cash';
    setSalePaymentMethod(prefMethod);
    setSaleIsSplitPayment(false);
    const netDue = Math.max(0, initPrice - initDeduct);
    setSalePayMode('full');
    setSalePaidNow(String(netDue));
    setSalePaidNowManual(false);
    const half = Math.round(netDue / 2);
    setSalePaymentSplits([
      { method: 'cash', amount: half > 0 ? String(half) : '' },
      { method: 'bank_transfer', amount: netDue - half > 0 ? String(netDue - half) : '' },
    ]);
    setShowSaleConversionModal(true);
  };

  // Open Pay Remaining modal for sold rental invoices
  const openSalePayRemainingModal = (rental) => {
    const remaining = Math.max(0, Number(rental?.sale_remaining_amount || 0));
    setSelectedSoldRentalForPayment(rental);
    setSalePayRemainingAmount(remaining > 0 ? String(remaining) : '');
    setSalePayRemainingMethod('cash');
    setShowSalePayRemainingModal(true);
  };

  // Submit Pay Remaining for sold rental invoice
  const handleSalePayRemainingSubmit = async (e) => {
    e.preventDefault();
    if (!selectedSoldRentalForPayment?.sale_order_id) return;
    const maxRemaining = Math.max(0, Number(selectedSoldRentalForPayment.sale_remaining_amount || 0));
    const amount = Number(salePayRemainingAmount);
    if (!Number.isFinite(amount) || amount <= 0) {
      toast.warning('يرجى إدخال مبلغ سداد صحيح');
      return;
    }
    if (maxRemaining > 0 && amount > maxRemaining + 0.01) {
      toast.warning(`المبلغ المدخل يتجاوز المتبقي (${maxRemaining.toLocaleString()} ج.م)`);
      return;
    }
    try {
      setSalePayRemainingSubmitting(true);
      await api.post(`/orders/${selectedSoldRentalForPayment.sale_order_id}/pay-remaining`, {
        amount: Math.min(amount, maxRemaining > 0 ? maxRemaining : amount),
        payment_method: salePayRemainingMethod,
      });
      toast.success('تم تسجيل سداد المتبقي بنجاح! 💰');
      setShowSalePayRemainingModal(false);
      setSelectedSoldRentalForPayment(null);
      fetchRentals();
      fetchSummary();
    } catch (err) {
      toast.error(err.message || 'فشل تسجيل الدفعة');
    } finally {
      setSalePayRemainingSubmitting(false);
    }
  };

  // Submit Sale Conversion
  const handleSaleConversionSubmit = async (e) => {
    e.preventDefault();
    if (!selectedRentalForSale) return;
    const numericPrice = Number(salePrice);
    if (!numericPrice || numericPrice <= 0) {
      toast.warning('يرجى إدخال سعر بيع صحيح');
      return;
    }

    const totalSelectedCount = saleSelectedRentalIds.length + saleSelectedCustomIndices.length;
    if (totalSelectedCount === 0) {
      toast.warning('يرجى اختيار قطعة واحدة على الأقل لتحويلها للبيع');
      return;
    }

    const allInvIds = Array.isArray(selectedRentalForSale.items)
      ? selectedRentalForSale.items
          .filter((it) => it && !it.is_custom && (it.rental_id || it.id))
          .map((it) => Number(it.rental_id || it.id))
          .filter((n) => Number.isFinite(n) && n > 0)
      : [Number(selectedRentalForSale.id)];
    const allCustomList = Array.isArray(selectedRentalForSale.custom_items)
      ? selectedRentalForSale.custom_items
      : (Array.isArray(selectedRentalForSale.items) ? selectedRentalForSale.items.filter((it) => it && it.is_custom) : []);
    const isPartialSale =
      saleSelectedRentalIds.length < allInvIds.length ||
      saleSelectedCustomIndices.length < allCustomList.length;

    const alreadyPaid = Math.max(0, Number(selectedRentalForSale.paid_amount ?? selectedRentalForSale.deposit ?? 0));
    const maxDeduct = Math.min(numericPrice, alreadyPaid);
    const deductVal = Math.min(maxDeduct, Math.max(0, Number(saleDeductPaid || 0)));
    const netDue = Math.max(0, Number((numericPrice - deductVal).toFixed(2)));
    const rawPaidNow = salePayMode === 'full' && !salePaidNowManual
      ? netDue
      : (salePaidNow === '' ? 0 : Number(salePaidNow));
    if (!Number.isFinite(rawPaidNow) || rawPaidNow < 0 || rawPaidNow > netDue + 0.01) {
      toast.warning(`المبلغ المدفوع الآن يجب أن يكون بين 0 و ${netDue.toLocaleString()} ج.م`);
      return;
    }
    const clampedPaidNow = Math.min(netDue, Math.max(0, Number(rawPaidNow.toFixed(2))));
    const remainingAfterSale = Math.max(0, Number((netDue - clampedPaidNow).toFixed(2)));

    let cleanSplits = null;
    if (saleIsSplitPayment && clampedPaidNow > 0) {
      cleanSplits = salePaymentSplits
        .map((s) => ({ method: s.method || 'cash', amount: Number(s.amount || 0) }))
        .filter((s) => Number.isFinite(s.amount) && s.amount > 0);
      const splitsSum = Number(cleanSplits.reduce((sum, s) => sum + s.amount, 0).toFixed(2));
      if (cleanSplits.length === 0 || Math.abs(splitsSum - clampedPaidNow) > 0.05) {
        toast.warning(`مجموع الدفع المجزأ (${splitsSum.toLocaleString()} ج.م) يجب أن يساوي المدفوع الآن (${clampedPaidNow.toLocaleString()} ج.م)`);
        return;
      }
    }

    try {
      setSaleConverting(true);
      const payload = {
        sell_price: numericPrice,
        paid_now: clampedPaidNow,
        payment_method: saleIsSplitPayment && clampedPaidNow > 0 ? 'split' : salePaymentMethod,
        ...(saleIsSplitPayment && clampedPaidNow > 0 ? { payment_splits: cleanSplits } : {}),
        selected_rental_ids: saleSelectedRentalIds,
        selected_custom_indices: saleSelectedCustomIndices,
        deduct_paid_amount: deductVal,
        ...(isPartialSale ? { remaining_rental_total: Math.max(0, Number(saleRemainingRentalTotal || 0)) } : {}),
      };
      const res = await api.put(`/rentals/${selectedRentalForSale.id}/sell`, payload);

      toast.success(
        remainingAfterSale > 0
          ? `تم تحويل التأجير لبيع مع متبقي ${remainingAfterSale.toLocaleString()} ج.م على العميل 🏷️`
          : (isPartialSale ? 'تم بيع القطع المختارة مع الإبقاء على باقي الفاتورة! 🏷️' : 'تم تحويل التأجير إلى بيع نهائي بنجاح! 🏷️')
      );
      setShowSaleConversionModal(false);

      const fallbackItems = Array.isArray(selectedRentalForSale.items) && selectedRentalForSale.items.length > 0
        ? selectedRentalForSale.items
            .filter((it, idx) => {
              if (it.is_custom) {
                const cIdx = allCustomList.indexOf(it);
                return saleSelectedCustomIndices.includes(cIdx !== -1 ? cIdx : idx);
              }
              return saleSelectedRentalIds.includes(Number(it.rental_id || it.id));
            })
            .map((it, idx, arr) => ({
              name: it.name || it.product_name || 'قطعة تأجير',
              category: it.category || it.product_category || '',
              color: it.color || '',
              size: it.size || it.size_cut || '',
              quantity: 1,
              price: idx === arr.length - 1
                ? Math.max(0, Number((numericPrice - arr.slice(0, -1).reduce((s) => s + Number((numericPrice / arr.length).toFixed(2)), 0)).toFixed(2)))
                : Number((numericPrice / arr.length).toFixed(2)),
            }))
        : [
            {
              name: selectedRentalForSale.inventory_name || 'قطعة تأجير محولة لبيع',
              category: selectedRentalForSale.inventory_category || '',
              color: selectedRentalForSale.inventory_color || '',
              size: selectedRentalForSale.inventory_size || '',
              quantity: 1,
              price: numericPrice,
            },
          ];

      const receiptItems = Array.isArray(res?.items) && res.items.length > 0
        ? res.items.map((it) => ({
            name: it.name || it.product_name || 'قطعة تأجير محولة لبيع',
            category: it.category || '',
            color: it.color || '',
            size: it.size || it.size_cut || '',
            quantity: Number(it.quantity || 1),
            price: Number(it.price || 0),
          }))
        : fallbackItems;

      const resolvedInvoiceNumber =
        res.invoice_number ||
        `RENT#${res.branch_invoice_number || selectedRentalForSale.branch_invoice_number || selectedRentalForSale.id}`;
      const resolvedDeducted = Number(res.deducted_paid_amount ?? deductVal);
      const resolvedPaidNow = Number(res.paid_now ?? clampedPaidNow);
      const resolvedTotalPaid = Number(res.paid_amount ?? (resolvedDeducted + resolvedPaidNow));
      const resolvedSellPrice = Number(res.sell_price ?? numericPrice);
      const resolvedRemaining = Math.max(
        0,
        Number(res.remaining_amount ?? (resolvedSellPrice - resolvedTotalPaid).toFixed(2))
      );

      setSaleInvoiceData({
        order_number: resolvedInvoiceNumber,
        branch_id: res.branch_id || selectedRentalForSale.branch_id || activeBranchId,
        seller_id: res.seller_id || selectedRentalForSale.seller_id || null,
        seller_name: selectedRentalForSale.seller_name || null,
        customer_name: selectedRentalForSale.customer_name,
        customer_phone: selectedRentalForSale.customer_phone,
        inventory_name: selectedRentalForSale.inventory_name,
        items: receiptItems,
        sell_price: resolvedSellPrice,
        deducted_paid_amount: resolvedDeducted,
        net_amount_due: Number(res.net_amount_due ?? netDue),
        paid_now: resolvedPaidNow,
        paid_amount: resolvedTotalPaid,
        remaining_amount: resolvedRemaining,
        payment_method: res.payment_method || (saleIsSplitPayment && clampedPaidNow > 0 ? 'split' : salePaymentMethod),
        payment_splits: res.payment_splits || (saleIsSplitPayment && clampedPaidNow > 0 ? cleanSplits : null),
        cash_amount: Number(res.cash_amount || 0),
        card_amount: Number(res.card_amount || 0),
        wallet_amount: Number(res.wallet_amount || 0),
        bank_transfer_amount: Number(res.bank_transfer_amount || 0),
        customer_credit_amount: Number(res.customer_credit_amount || 0),
        created_at: res.order_date || new Date().toISOString(),
      });

      fetchRentals();
      fetchSummary();
      setShowSaleInvoiceModal(true);
    } catch (err) {
      toast.error(err.message || 'فشل تحويل التأجير إلى بيع');
    } finally {
      setSaleConverting(false);
    }
  };

  const editInventoryByModel = useMemo(() => {
    const groups = new Map();
    for (const inv of rentalInventory) {
      const key = String(inv.name || '').trim();
      if (!key) continue;
      if (!groups.has(key)) {
        groups.set(key, {
          name: key,
          variants: [],
          colors: new Set(),
          sizes: new Set(),
          totalStock: 0,
        });
      }
      const g = groups.get(key);
      g.variants.push(inv);
      if (inv.color && String(inv.color).trim()) g.colors.add(String(inv.color).trim());
      if (inv.size_cut && String(inv.size_cut).trim()) g.sizes.add(String(inv.size_cut).trim());
      g.totalStock += Math.max(0, Number(inv.stock_level ?? 0));
    }
    return groups;
  }, [rentalInventory]);

  const editModelOptions = useMemo(() => {
    return Array.from(editInventoryByModel.values())
      .sort((a, b) => a.name.localeCompare(b.name, 'ar'))
      .map((g) => {
        const parts = [];
        if (g.colors.size > 0) parts.push(`${g.colors.size} لون`);
        if (g.sizes.size > 0) parts.push(`${g.sizes.size} مقاس`);
        parts.push(`إجمالي متاح: ${g.totalStock}`);
        return {
          value: g.name,
          label: `${g.name} (${parts.join(' • ')})`,
        };
      });
  }, [editInventoryByModel]);

  const getModelVariantDetails = useCallback((modelName, selectedColor) => {
    const group = editInventoryByModel.get(String(modelName || '').trim());
    if (!group) return { variants: [], colors: [], sizeVariants: [] };
    const variants = group.variants;

    const colorMap = new Map();
    for (const v of variants) {
      const c = String(v.color || '').trim() || 'بدون لون';
      const prev = colorMap.get(c) || { color: c, rawColor: String(v.color || '').trim(), stock: 0, count: 0 };
      prev.stock += Math.max(0, Number(v.stock_level ?? 0));
      prev.count += 1;
      colorMap.set(c, prev);
    }
    const colors = Array.from(colorMap.values());

    const matchingByColor = selectedColor
      ? variants.filter((v) => (String(v.color || '').trim() || 'بدون لون') === selectedColor)
      : variants;

    const sizeVariants = [...matchingByColor].sort((a, b) =>
      String(a.size_cut || '').localeCompare(String(b.size_cut || ''), 'ar', { numeric: true })
    );

    return { variants, colors, sizeVariants };
  }, [editInventoryByModel]);

  const hasUnsavedEditChanges = useMemo(() => {
    if (!editInitialSnapshot) return false;
    return JSON.stringify(editForm) !== editInitialSnapshot;
  }, [editForm, editInitialSnapshot]);

  const handleConvertSingleItemFromEdit = ({ rentalId = null, customIndex = null }) => {
    if (!editingRental) return;
    if (hasUnsavedEditChanges) {
      toast.warning('يرجى حفظ تعديلات الفاتورة أولاً قبل تحويل قطعة للبيع');
      return;
    }
    if (customIndex === null && (!rentalId || Number(rentalId) <= 0)) {
      toast.warning('يرجى حفظ الفاتورة أولاً قبل تحويل هذه القطعة الجديدة للبيع');
      return;
    }
    setShowEditModal(false);
    openSaleConversionModal(editingRental, {
      ...(rentalId ? { onlyRentalId: Number(rentalId) } : {}),
      ...(customIndex !== null ? { onlyCustomIndex: Number(customIndex) } : {}),
    });
  };

  const loadRentalIntoEditModal = (rental, approvedPwd = '') => {
    setEditingRental(rental);
    setVerifiedEditPassword(approvedPwd);
    const invItems = (Array.isArray(rental.items) ? rental.items : [])
      .filter((it) => !it.is_custom && (it.rental_inventory_id || it.id))
      .map((it) => ({
        rental_id: Number(it.rental_id || it.id || 0) || null,
        rental_inventory_id: Number(it.rental_inventory_id || it.id),
        name: it.name || it.product_name || 'قطعة تأجير',
        color: it.color || '',
        size: it.size || it.size_cut || '',
        barcode: it.barcode || '',
      }));
    if (invItems.length === 0 && rental.rental_inventory_id) {
      invItems.push({
        rental_id: Number(rental.id),
        rental_inventory_id: Number(rental.rental_inventory_id),
        name: rental.inventory_name || 'قطعة تأجير',
        color: rental.inventory_color || '',
        size: rental.inventory_size || '',
        barcode: rental.inventory_barcode || '',
      });
    }
    let custItems = [];
    if (Array.isArray(rental.custom_items)) {
      custItems = rental.custom_items;
    } else if (typeof rental.custom_items === 'string' && rental.custom_items.trim()) {
      try { custItems = JSON.parse(rental.custom_items); } catch {}
    }

    const pickupPaidNum = Number(rental.pickup_paid_amount || 0);
    const totalPaidNum = Number(rental.paid_amount ?? rental.deposit ?? 0);
    const initialPaidNum = rental.initial_booking_paid !== undefined
      ? Number(rental.initial_booking_paid)
      : Math.max(0, totalPaidNum - pickupPaidNum);

    // Derive initial deposit method & splits (subtracting settlement payments per channel)
    const settPmts = Array.isArray(rental.settlement_payments) ? rental.settlement_payments : [];
    const settByMethod = { cash: 0, bank_transfer: 0, card: 0, wallet: 0 };
    for (const sp of settPmts) {
      const m = String(sp.payment_method || 'cash').toLowerCase();
      const amt = Number(sp.amount || 0);
      if (m === 'card' || m === 'visa') settByMethod.card += amt;
      else if (m === 'bank_transfer' || m === 'instapay') settByMethod.bank_transfer += amt;
      else if (m === 'wallet') settByMethod.wallet += amt;
      else settByMethod.cash += amt;
    }

    let depMethod = rental.payment_method || 'cash';
    let depSplits = [
      { method: 'cash', amount: initialPaidNum > 0 ? String(initialPaidNum) : '' },
      { method: 'bank_transfer', amount: '' },
    ];
    if (depMethod === 'split') {
      const cashRem = Math.max(0, Number((Number(rental.cash_amount || 0) - settByMethod.cash).toFixed(2)));
      const bankRem = Math.max(0, Number((Number(rental.bank_transfer_amount || 0) - settByMethod.bank_transfer).toFixed(2)));
      const cardRem = Math.max(0, Number((Number(rental.card_amount || 0) - settByMethod.card).toFixed(2)));
      const walRem = Math.max(0, Number((Number(rental.wallet_amount || 0) - settByMethod.wallet).toFixed(2)));
      const nonZeroDep = [
        ...(cashRem > 0 ? [{ method: 'cash', amount: String(cashRem) }] : []),
        ...(bankRem > 0 ? [{ method: 'bank_transfer', amount: String(bankRem) }] : []),
        ...(cardRem > 0 ? [{ method: 'card', amount: String(cardRem) }] : []),
        ...(walRem > 0 ? [{ method: 'wallet', amount: String(walRem) }] : []),
      ];
      if (nonZeroDep.length > 1) {
        depMethod = 'split';
        depSplits = nonZeroDep;
      } else if (nonZeroDep.length === 1) {
        depMethod = nonZeroDep[0].method;
      } else {
        depMethod = 'cash';
      }
    }

    const pickMethod = rental.pickup_payment_method || 'cash';
    const pickSplits = settPmts.length > 1
      ? settPmts.map((sp) => ({
          method: sp.payment_method === 'visa' ? 'card' : (sp.payment_method === 'instapay' ? 'bank_transfer' : (sp.payment_method || 'cash')),
          amount: String(Number(sp.amount || 0)),
        }))
      : [
          { method: 'cash', amount: pickupPaidNum > 0 ? String(pickupPaidNum) : '' },
          { method: 'bank_transfer', amount: '' },
        ];

    const nextEditForm = {
      customer_name: rental.customer_name || '',
      customer_phone: rental.customer_phone || '',
      national_id: rental.national_id || '',
      pickup_date: String(rental.pickup_date || '').slice(0, 10),
      return_date: String(rental.return_date || '').slice(0, 10),
      total_price: String(rental.total_price ?? ''),
      insurance_deposit: String(rental.deposit ?? ''),
      deposit_amount: String(initialPaidNum),
      deposit_payment_method: depMethod,
      deposit_splits: depSplits,
      pickup_paid_amount: String(pickupPaidNum),
      pickup_payment_method: pickMethod,
      pickup_splits: pickSplits,
      seller_id: rental.seller_id ? String(rental.seller_id) : '',
      notes: rental.notes || '',
      id_card_guarantee: Boolean(rental.id_card_guarantee),
      items: invItems,
      custom_items: Array.isArray(custItems) ? custItems : [],
    };
    setEditForm(nextEditForm);
    setEditInitialSnapshot(JSON.stringify(nextEditForm));
    setEditAddItemId('');
    setEditAddModelName('');
    setEditAddColorFilter('');
    setEditAddSizeFilter('');
    setEditReplacingItemIdx(null);
    setEditReplaceItemId('');
    setEditReplaceModelName('');
    setEditReplaceColorFilter('');
    setEditReplaceSizeFilter('');
    setEditNewCustomName('');
    setEditNewCustomPrice('');
    setShowEditModal(true);
  };

  const openEditRentalModal = async (rental) => {
    if (isAdmin) {
      loadRentalIntoEditModal(rental, '');
      return;
    }
    setPendingEditRental(rental);
    setEditPasswordInput('');
    setEditPasswordError('');
    try {
      const statusRes = await api.get('/sensitive-passwords/status');
      const status = statusRes?.data || statusRes || {};
      if (status?.invoice_edit && status.invoice_edit.configured === false) {
        loadRentalIntoEditModal(rental, '');
        return;
      }
    } catch {}
    setShowEditPasswordModal(true);
  };

  const handleVerifyRentalEditPassword = async (e) => {
    e.preventDefault();
    if (!editPasswordInput) {
      setEditPasswordError('يرجى إدخال كلمة المرور');
      return;
    }
    try {
      setEditPasswordChecking(true);
      setEditPasswordError('');
      await api.post('/verify-invoice-edit-password', { password: editPasswordInput });
      setShowEditPasswordModal(false);
      if (pendingEditRental) {
        loadRentalIntoEditModal(pendingEditRental, editPasswordInput);
      }
    } catch (err) {
      setEditPasswordError(err.message || 'كلمة المرور غير صحيحة');
    } finally {
      setEditPasswordChecking(false);
    }
  };

  const handleEditRentalSubmit = async (e) => {
    e.preventDefault();
    if (!editingRental) return;
    if (editForm.items.length === 0 && editForm.custom_items.length === 0) {
      toast.error('لا يمكن حفظ فاتورة بدون قطع؛ استخدم إلغاء الحجز بدلاً من ذلك');
      return;
    }
    const totalNum = Math.max(0, Number(editForm.total_price || 0));
    const depPaidNum = Math.max(0, Number(editForm.deposit_amount || 0));
    const pickupPaidNum = Math.max(0, Number(editForm.pickup_paid_amount || 0));

    let cleanDepositSplits = null;
    if (editForm.deposit_payment_method === 'split' && depPaidNum > 0) {
      cleanDepositSplits = (editForm.deposit_splits || [])
        .map((s) => ({ method: s.method || 'cash', amount: Number(s.amount || 0) }))
        .filter((s) => Number.isFinite(s.amount) && s.amount > 0);
      const depSum = Number(cleanDepositSplits.reduce((sum, s) => sum + s.amount, 0).toFixed(2));
      if (cleanDepositSplits.length === 0 || Math.abs(depSum - depPaidNum) > 0.05) {
        toast.warning(`مجموع تقسيم العربون (${depSum.toLocaleString()} ج.م) يجب أن يساوي قيمة العربون (${depPaidNum.toLocaleString()} ج.م)`);
        return;
      }
    }

    let cleanPickupSplits = null;
    if (editForm.pickup_payment_method === 'split' && pickupPaidNum > 0) {
      cleanPickupSplits = (editForm.pickup_splits || [])
        .map((s) => ({ method: s.method || 'cash', amount: Number(s.amount || 0) }))
        .filter((s) => Number.isFinite(s.amount) && s.amount > 0);
      const pickSum = Number(cleanPickupSplits.reduce((sum, s) => sum + s.amount, 0).toFixed(2));
      if (cleanPickupSplits.length === 0 || Math.abs(pickSum - pickupPaidNum) > 0.05) {
        toast.warning(`مجموع تقسيم دفعة الاستلام (${pickSum.toLocaleString()} ج.م) يجب أن يساوي قيمة دفعة الاستلام (${pickupPaidNum.toLocaleString()} ج.م)`);
        return;
      }
    }

    try {
      setEditSubmitting(true);
      const totalPaidNum = depPaidNum + pickupPaidNum;
      await api.put(`/rentals/${editingRental.id}`, {
        customer_name: editForm.customer_name.trim(),
        customer_phone: editForm.customer_phone.trim(),
        national_id: editForm.national_id.trim(),
        pickup_date: editForm.pickup_date,
        return_date: editForm.return_date,
        total_price: totalNum,
        insurance_deposit: Math.max(0, Number(editForm.insurance_deposit || 0)),
        deposit: Math.max(0, Number(editForm.insurance_deposit || depPaidNum)),
        deposit_amount: depPaidNum,
        deposit_payment_method: editForm.deposit_payment_method,
        ...(cleanDepositSplits ? { deposit_splits: cleanDepositSplits } : {}),
        pickup_paid_amount: pickupPaidNum,
        pickup_payment_method: editForm.pickup_payment_method,
        ...(cleanPickupSplits ? { pickup_splits: cleanPickupSplits } : {}),
        paid_amount: totalPaidNum,
        remaining: Math.max(0, totalNum - totalPaidNum),
        payment_method: editForm.deposit_payment_method,
        seller_id: editForm.seller_id ? Number(editForm.seller_id) : null,
        notes: editForm.notes.trim(),
        id_card_guarantee: Boolean(editForm.id_card_guarantee),
        rental_inventory_ids: editForm.items.map((it) => it.rental_inventory_id),
        custom_items: editForm.custom_items,
        ...(verifiedEditPassword ? { invoice_edit_password: verifiedEditPassword } : {}),
      });
      toast.success('تم تعديل فاتورة الإيجار بنجاح ✨');
      setShowEditModal(false);
      setEditingRental(null);
      fetchRentals();
      fetchSummary();
    } catch (err) {
      if (err?.code === 'PASSWORD_REQUIRED') {
        setShowEditModal(false);
        setPendingEditRental(editingRental);
        setShowEditPasswordModal(true);
      } else {
        toast.error(err.message || 'فشل تعديل فاتورة الإيجار');
      }
    } finally {
      setEditSubmitting(false);
    }
  };

  const handleResetRentalCounter = async () => {
    try {
      setResettingCounter(true);
      const targetBranchId = activeBranchId && activeBranchId !== 'all'
        ? Number(activeBranchId)
        : (user?.branch_id ? Number(user.branch_id) : (branches[0]?.id || 1));
      const res = await api.post('/rentals/reset-counter', {
        all_branches: resetCounterScope === 'all',
        branch_id: resetCounterScope === 'all' ? 'all' : targetBranchId,
      });
      toast.success(res?.message || 'تم تصفير عداد فواتير الإيجار بنجاح 🔄');
      setShowResetCounterModal(false);
      fetchRentals();
    } catch (err) {
      toast.error(err.message || 'فشل تصفير عداد فواتير الإيجار');
    } finally {
      setResettingCounter(false);
    }
  };

  return (
    <div className="space-y-6 max-w-[1600px] mx-auto select-none" style={{ direction: 'rtl' }}>
      {/* Header & Quick Action */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-black text-slate-900 tracking-tight">
            إدارة التأجير والمناسبات ✨
          </h1>
          <p className="text-sm font-semibold text-slate-500 mt-1">
            متابعة حجوزات البدل والسموكنج، تواريخ الاستلام والتسليم والتأمين
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          {isAdmin && (
            <Button
              variant="outline"
              size="lg"
              icon={RotateCcw}
              onClick={() => setShowResetCounterModal(true)}
            >
              تصفير عداد الفواتير
            </Button>
          )}
          {canCreateRental && (
            <Button
              variant="primary"
              size="lg"
              icon={Plus}
              onClick={() => setShowCreateModal(true)}
            >
              حجز إيجار جديد
            </Button>
          )}
        </div>
      </div>

      {/* KPI Stats Grid */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
        <StatCard
          variant="pastel-yellow"
          title="محجوزة"
          value={summary.booked || 0}
          icon={Clock}
          subtitle={summary.upcoming ? `${summary.upcoming} حجز قادم من اليوم` : 'حجوزات قادمة ومؤكدة'}
          onClick={() => setStatusFilter(statusFilter === 'upcoming' ? 'all' : 'upcoming')}
          className="cursor-pointer hover:ring-2 hover:ring-amber-400/50 transition-all"
        />

        <StatCard
          variant="pastel-blue"
          title="تم الاستلام"
          value={summary.active_suits_count ?? summary.active ?? 0}
          icon={Sparkles}
          subtitle={
            Number(summary.active || 0) > 0 && Number(summary.active_suits_count || 0) !== Number(summary.active || 0)
              ? `بدل خارج المحل حالياً (${summary.active} عقد)`
              : 'بدل خارج المحل حالياً'
          }
          onClick={() => {
            setActiveTab('all');
            setStatusFilter(statusFilter === 'active' ? 'all' : 'active');
          }}
          className={`cursor-pointer hover:ring-2 hover:ring-blue-400/50 transition-all ${
            statusFilter === 'active' ? 'ring-2 ring-blue-600' : ''
          }`}
        />

        <StatCard
          variant="pastel-green"
          title="مُرجعة"
          value={summary.returned || 0}
          icon={CheckCircle2}
          subtitle={
            Number(summary.returned_debt || 0) > 0
              ? `${summary.returned_debt} عليه متبقي`
              : 'تمت إعادتها للمخزون'
          }
        />

        <StatCard
          variant="pastel-pink"
          title="ملغي"
          value={summary.cancelled || 0}
          icon={AlertTriangle}
          subtitle="حجوزات ملغاة"
        />
      </div>

      {/* Main Table Card */}
      <Card>
        {/* Navigation Tabs for Daily Operations & Quick Barcode Scanner */}
        <div className="px-6 pt-3 pb-3 border-b border-[#E6DECD]/70 flex flex-wrap items-center justify-between gap-3 bg-[#FAF8F5]/80">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => { setActiveTab('all'); setStatusFilter('all'); }}
              className={`px-3 py-1.5 rounded-xl text-xs font-black transition-all flex items-center gap-1.5 cursor-pointer ${
                statusFilter === 'all'
                  ? 'bg-[#151515] text-white shadow-xs'
                  : 'bg-white border border-[#E6DECD] text-[#565147] hover:bg-[#F3ECE1]'
              }`}
            >
              <span>📋 كل الحجوزات</span>
            </button>

            <button
              type="button"
              onClick={() => { setActiveTab('today_pickup'); setStatusFilter('today_pickup'); }}
              className={`px-3 py-1.5 rounded-xl text-xs font-black transition-all flex items-center gap-1.5 cursor-pointer ${
                statusFilter === 'today_pickup'
                  ? 'bg-blue-600 text-white shadow-xs'
                  : 'bg-blue-50 border border-blue-200 text-blue-900 hover:bg-blue-100'
              }`}
              title="البدل المجدول استلام العميل لها اليوم وبانتظار الخروج للمناسبة"
            >
              <span>📦 استلام اليوم (خروج للعميل)</span>
              <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-black ${
                statusFilter === 'today_pickup' ? 'bg-white text-blue-800' : 'bg-blue-200 text-blue-900'
              }`}>
                {summary.today_pickups || 0}
              </span>
            </button>

            <button
              type="button"
              onClick={() => { setActiveTab('today_return'); setStatusFilter('today_return'); }}
              className={`px-3 py-1.5 rounded-xl text-xs font-black transition-all flex items-center gap-1.5 cursor-pointer ${
                statusFilter === 'today_return'
                  ? 'bg-emerald-600 text-white shadow-xs'
                  : 'bg-emerald-50 border border-emerald-200 text-emerald-900 hover:bg-emerald-100'
              }`}
              title="البدل المجدول تسليمها للمحل اليوم وبانتظار الإرجاع والتسوية"
            >
              <span>↩️ تسليم اليوم (عودة للمحل)</span>
              <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-black ${
                statusFilter === 'today_return' ? 'bg-white text-emerald-800' : 'bg-emerald-200 text-emerald-900'
              }`}>
                {summary.today_returns || 0}
              </span>
            </button>

            <button
              type="button"
              onClick={() => { setActiveTab('upcoming'); setStatusFilter('upcoming'); }}
              className={`px-3 py-1.5 rounded-xl text-xs font-black transition-all flex items-center gap-1.5 cursor-pointer ${
                activeTab === 'upcoming' && statusFilter === 'upcoming'
                  ? 'bg-indigo-600 text-white shadow-xs'
                  : 'bg-indigo-50 border border-indigo-200 text-indigo-900 hover:bg-indigo-100'
              }`}
              title="الحجوزات المستقبلية القادمة مرتبة تصاعدياً بالأقرب موعداً"
            >
              <span>⏳ حجوزات قادمة</span>
              <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-black ${
                activeTab === 'upcoming' ? 'bg-white text-indigo-800' : 'bg-indigo-200 text-indigo-900'
              }`}>
                {summary.upcoming || 0}
              </span>
            </button>

            <button
              type="button"
              onClick={() => { setActiveTab('preparation'); }}
              className={`px-3 py-1.5 rounded-xl text-xs font-black transition-all flex items-center gap-1.5 cursor-pointer ${
                activeTab === 'preparation'
                  ? 'bg-amber-600 text-white shadow-xs'
                  : 'bg-amber-50 border border-amber-200 text-amber-900 hover:bg-amber-100'
              }`}
              title="تحضير وتجهيز البدل بالجراب لاستلام اليوم والغد"
            >
              <span>👔 تحضير الاستلامات</span>
              {prepSummary.unpreparedCount > 0 && (
                <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-black ${
                  activeTab === 'preparation' ? 'bg-white text-amber-800' : 'bg-amber-500 text-white animate-pulse'
                }`}>
                  {prepSummary.unpreparedCount} بانتظار الكيّ
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => { setActiveTab('ledger'); }}
              className={`px-3 py-1.5 rounded-xl text-xs font-black transition-all flex items-center gap-1.5 cursor-pointer ${
                activeTab === 'ledger'
                  ? 'bg-purple-700 text-white shadow-xs'
                  : 'bg-purple-50 border border-purple-200 text-purple-900 hover:bg-purple-100'
              }`}
              title="الأرشيف المالي للاستلامات والحسابات السابقة"
            >
              <span>📊 الأرشيف المالي للاستلامات</span>
            </button>
          </div>

          {/* Quick Barcode Scanner for 1-Click Pickup / Return */}
          <form
            onSubmit={handleQuickScan}
            className="flex items-center gap-2 bg-white border-2 border-indigo-500/40 hover:border-indigo-600 focus-within:border-indigo-600 rounded-xl px-3 py-1.5 shadow-xs transition-all w-full md:w-auto md:min-w-[360px]"
          >
            <Barcode className="w-5 h-5 text-indigo-600 shrink-0" />
            <input
              ref={quickScanRef}
              type="text"
              value={quickScanInput}
              onChange={(e) => setQuickScanInput(e.target.value)}
              placeholder="امسح باركود البدلة أو العقد (استلام / إرجاع فوري)..."
              disabled={quickScanLoading}
              className="bg-transparent text-xs font-black text-[#24221F] placeholder:text-slate-400 outline-none w-full"
            />
            <button
              type="submit"
              disabled={quickScanLoading || !quickScanInput.trim()}
              className="px-2.5 py-1 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white rounded-lg text-[10px] font-black shrink-0 transition-colors cursor-pointer"
            >
              {quickScanLoading ? 'جاري...' : 'تنفيذ ⚡'}
            </button>
          </form>
        </div>

        {activeTab === 'preparation' ? (
          <div>
            <div className="p-6 border-b border-[#E6DECD]/70 bg-white">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div>
                  <h3 className="text-base font-black text-[#24221F] flex items-center gap-2">
                    <span>👔 شاشة تحضير وتجهيز البدل للاستلام</span>
                  </h3>
                  <p className="text-xs text-[#777266] mt-1 font-bold">
                    فحص البدل، تجهيز الإكسسوارات والملحقات، والكيّ ووضعها بالجراب لضمان التسليم الفوري للعميل بدون تأخير
                  </p>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setPrepUpcomingOnly(!prepUpcomingOnly)}
                    className={`px-3 py-1.5 rounded-xl text-xs font-black border transition-all cursor-pointer ${
                      prepUpcomingOnly
                        ? 'bg-indigo-50 border-indigo-300 text-indigo-700'
                        : 'bg-white border-[#E6DECD] text-[#565147] hover:bg-[#FAF8F5]'
                    }`}
                  >
                    {prepUpcomingOnly ? 'عرض: كل الحجوزات القادمة 🌐' : 'عرض: اليوم والغد فقط ⚡'}
                  </button>
                  <Button variant="outline" size="sm" onClick={fetchPreparation} icon={RotateCcw}>
                    تحديث
                  </Button>
                </div>
              </div>

              {/* Prep KPI summary pills */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mt-4">
                <div className="p-3 rounded-xl bg-[#FAF8F5] border border-[#E6DECD] flex items-center justify-between">
                  <span className="text-xs font-bold text-[#565147]">إجمالي البدل المجدولة:</span>
                  <span className="text-base font-black text-[#24221F]">{prepSummary.total || 0}</span>
                </div>
                <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 flex items-center justify-between">
                  <span className="text-xs font-bold text-emerald-800">جاهزة بالجراب للاستلام ✨:</span>
                  <span className="text-base font-black text-emerald-700">{prepSummary.preparedCount || 0}</span>
                </div>
                <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 flex items-center justify-between">
                  <span className="text-xs font-bold text-amber-800">بانتظار الكيّ والتحضير ⏳:</span>
                  <span className="text-base font-black text-amber-700">{prepSummary.unpreparedCount || 0}</span>
                </div>
              </div>
            </div>

            {/* Preparation Cards Grid */}
            {prepLoading ? (
              <div className="py-20 text-center text-[#777266] font-bold text-sm">
                جاري تحميل قائمة التحضير...
              </div>
            ) : prepList.length === 0 ? (
              <div className="py-20 text-center text-[#777266] font-bold text-sm">
                🎉 لا توجد بدل بانتظار التجهيز في هذه الفترة! جميع البدل جاهزة أو لا توجد مواعيد تسليم قريبة.
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 p-6 bg-[#FAF8F5]/50">
                {prepList.map((item) => {
                  const isToday = item.pickup_date && String(item.pickup_date).slice(0, 10) === cairoTodayStr;
                  return (
                    <div
                      key={item.id}
                      className={`rounded-2xl border transition-all p-4 flex flex-col justify-between ${
                        item.is_prepared
                          ? 'bg-emerald-50/40 border-emerald-200 shadow-xs'
                          : 'bg-white border-amber-200 shadow-xs'
                      }`}
                    >
                      <div>
                        {/* Header: Contract # and Pickup timing */}
                        <div className="flex items-center justify-between pb-2 border-b border-slate-100">
                          <span className="font-mono text-xs font-bold text-slate-500">
                            عقد #{item.branch_invoice_number || item.id}
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded-full text-[11px] font-black ${
                              isToday
                                ? 'bg-rose-100 text-rose-800 border border-rose-300 animate-pulse'
                                : 'bg-blue-50 text-blue-800 border border-blue-200'
                            }`}
                          >
                            {isToday ? '🔥 استلام اليوم!' : `استلام: ${new Date(item.pickup_date).toLocaleDateString('ar-EG')}`}
                          </span>
                        </div>

                        {/* Customer Info */}
                        <div className="mt-2.5">
                          <div className="text-sm font-black text-[#24221F]">{item.customer_name}</div>
                          <div className="text-xs text-[#777266] font-mono mt-0.5" dir="ltr">{item.customer_phone}</div>
                        </div>

                        {/* Suit / Multi-Items Details */}
                        <div className="mt-3 p-2.5 rounded-xl bg-slate-50 border border-slate-100 space-y-2">
                          {Array.isArray(item.items) && item.items.length > 0 ? (
                            item.items.map((it, idx) => {
                              const itName = it.name || it.product_name || item.suit_name || item.inventory_name || 'بدلة تأجير';
                              const itColor = it.color || '';
                              const itSize = it.size || it.size_cut || '';
                              const itBarcode = it.barcode || '';
                              return (
                                <div
                                  key={idx}
                                  className={idx > 0 ? 'pt-2 border-t border-slate-200/80' : ''}
                                >
                                  <div className="font-bold text-xs text-[#24221F] flex items-center justify-between gap-1.5">
                                    <span className="flex items-center gap-1.5">
                                      {item.items.length > 1 && (
                                        <span className="inline-flex items-center justify-center w-4 h-4 rounded-full bg-indigo-100 text-indigo-800 text-[10px] font-black shrink-0">
                                          {idx + 1}
                                        </span>
                                      )}
                                      <span>{itName}</span>
                                    </span>
                                    {itBarcode && (
                                      <span className="font-mono text-[10px] text-slate-500 bg-white px-1.5 py-0.5 rounded border border-slate-200 shrink-0">
                                        #{itBarcode}
                                      </span>
                                    )}
                                  </div>
                                  {(itColor || itSize || it.is_custom) && (
                                    <div className="flex flex-wrap gap-1.5 text-[11px] text-[#565147] font-bold mt-1">
                                      {itColor && (
                                        <span className="px-1.5 py-0.5 rounded bg-white border border-slate-200">
                                          اللون: {itColor}
                                        </span>
                                      )}
                                      {itSize && (
                                        <span className="px-1.5 py-0.5 rounded bg-white border border-slate-200">
                                          المقاس: {itSize}
                                        </span>
                                      )}
                                      {it.is_custom && (
                                        <span className="px-1.5 py-0.5 rounded bg-amber-50 border border-amber-200 text-amber-800 text-[10px]">
                                          ملحق إضافي
                                        </span>
                                      )}
                                    </div>
                                  )}
                                </div>
                              );
                            })
                          ) : (
                            <>
                              <div className="font-bold text-xs text-[#24221F] flex items-center justify-between">
                                <span>{item.suit_name || item.inventory_name || 'بدلة تأجير'}</span>
                                {item.inventory_barcode && (
                                  <span className="font-mono text-[10px] text-slate-500 bg-white px-1.5 py-0.5 rounded border border-slate-200">
                                    #{item.inventory_barcode}
                                  </span>
                                )}
                              </div>
                              <div className="flex flex-wrap gap-1.5 text-[11px] text-[#565147] font-bold mt-1.5">
                                {(item.color || item.inventory_color) && (
                                  <span className="px-1.5 py-0.5 rounded bg-white border border-slate-200">
                                    اللون: {item.color || item.inventory_color}
                                  </span>
                                )}
                                {(item.size || item.inventory_size) && (
                                  <span className="px-1.5 py-0.5 rounded bg-white border border-slate-200">
                                    المقاس: {item.size || item.inventory_size}
                                  </span>
                                )}
                                {item.fabric && (
                                  <span className="px-1.5 py-0.5 rounded bg-white border border-slate-200">
                                    الخامة: {item.fabric}
                                  </span>
                                )}
                              </div>
                            </>
                          )}
                        </div>

                        {/* Seller / Branch */}
                        <div className="flex items-center justify-between text-[11px] text-[#777266] font-bold mt-2 px-1">
                          {item.seller_name && <span>مسؤول الحجز: {item.seller_name}</span>}
                          {item.branch_name && <span>الفرع: {item.branch_name}</span>}
                        </div>
                      </div>

                      {/* Status & 1-Click Action Button */}
                      <div className="mt-4 pt-3 border-t border-slate-100">
                        {item.is_prepared ? (
                          <div className="space-y-2">
                            <div className="p-2 rounded-xl bg-emerald-100/70 border border-emerald-300 text-emerald-800 text-xs font-bold text-center">
                              ✨ جاهزة ومكوية بالجراب للاستلام
                              {item.prepared_by_name && (
                                <div className="text-[10px] text-emerald-700 font-normal mt-0.5">
                                  بواسطة: {item.prepared_by_name}
                                </div>
                              )}
                            </div>
                            <button
                              type="button"
                              onClick={() => handleTogglePrepare(item.id, true)}
                              className="w-full py-1.5 rounded-xl border border-slate-200 text-slate-500 hover:text-slate-800 hover:bg-slate-100 text-xs font-bold transition-all cursor-pointer"
                            >
                              إلغاء التجهيز ↩️
                            </button>
                          </div>
                        ) : (
                          <div className="space-y-2">
                            <div className="p-1.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-800 text-xs font-bold text-center">
                              ⏳ بانتظار الكيّ والجراب
                            </div>
                            <button
                              type="button"
                              onClick={() => handleTogglePrepare(item.id, false)}
                              className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black shadow-xs transition-all flex items-center justify-center gap-1.5 cursor-pointer"
                            >
                              <span>تم التجهيز والكيّ بالجراب 👔✅</span>
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : activeTab === 'ledger' ? (
          <div>
            {/* Ledger Filter Bar */}
            <div className="p-6 border-b border-[#E6DECD]/70 bg-white">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div>
                  <h3 className="text-base font-black text-[#24221F] flex items-center gap-2">
                    <span>📊 الأرشيف المالي للاستلامات والحسابات السابقة</span>
                  </h3>
                  <p className="text-xs text-[#777266] mt-1 font-bold">
                    سجل مالي تفصيلي لجميع عقود الإيجار المنفذة، الإيرادات النقدية والبنكية، متبقيات الديون، وغرامات التأخير
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  <div className="flex items-center gap-1 text-xs font-bold text-[#565147]">
                    <span>من:</span>
                    <input
                      type="date"
                      value={ledgerStartDate}
                      onChange={(e) => setLedgerStartDate(e.target.value)}
                      className="bg-[#FFFDF9] border border-[#E6DECD] rounded-xl px-2.5 py-1.5 text-xs font-bold text-[#24221F] outline-none"
                    />
                  </div>
                  <div className="flex items-center gap-1 text-xs font-bold text-[#565147]">
                    <span>إلى:</span>
                    <input
                      type="date"
                      value={ledgerEndDate}
                      onChange={(e) => setLedgerEndDate(e.target.value)}
                      className="bg-[#FFFDF9] border border-[#E6DECD] rounded-xl px-2.5 py-1.5 text-xs font-bold text-[#24221F] outline-none"
                    />
                  </div>
                  <select
                    value={ledgerStatusFilter}
                    onChange={(e) => setLedgerStatusFilter(e.target.value)}
                    className="bg-[#FFFDF9] border border-[#E6DECD] rounded-xl px-3 py-1.5 text-xs font-bold text-[#24221F] outline-none"
                  >
                    <option value="">كل الحالات</option>
                    <option value="returned">مُرجعة (خالص)</option>
                    <option value="returned_debt">مُرجعة (عليها متبقي)</option>
                    <option value="active">تم الاستلام (سارية)</option>
                    <option value="booked">محجوزة</option>
                    <option value="cancelled">ملغاة</option>
                  </select>
                  <Button variant="outline" size="sm" onClick={fetchLedger} icon={RotateCcw}>
                    تحديث
                  </Button>
                </div>
              </div>

              {/* 7 Financial KPI Summary Cards */}
              <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2.5 mt-5">
                <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                  <div className="text-[11px] font-bold text-slate-600">إجمالي العقود</div>
                  <div className="text-base font-black text-slate-800 mt-1">{ledgerSummary.total_count || 0}</div>
                </div>
                <div className="p-3 rounded-xl bg-indigo-50 border border-indigo-200">
                  <div className="text-[11px] font-bold text-indigo-700">قيمة العقود</div>
                  <div className="text-base font-black text-indigo-900 mt-1">{Number(ledgerSummary.total_contract_value || 0).toLocaleString()} ج.م</div>
                </div>
                <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200">
                  <div className="text-[11px] font-bold text-emerald-700">المحصل الفعلي</div>
                  <div className="text-base font-black text-emerald-800 mt-1">{Number(ledgerSummary.total_paid || 0).toLocaleString()} ج.م</div>
                </div>
                <div className="p-3 rounded-xl bg-blue-50 border border-blue-200">
                  <div className="text-[11px] font-bold text-blue-700">كاش بالدرج</div>
                  <div className="text-base font-black text-blue-800 mt-1">{Number(ledgerSummary.total_cash || 0).toLocaleString()} ج.م</div>
                </div>
                <div className="p-3 rounded-xl bg-purple-50 border border-purple-200">
                  <div className="text-[11px] font-bold text-purple-700">بنكي / فيزا / إنستا</div>
                  <div className="text-base font-black text-purple-800 mt-1">{Number(ledgerSummary.total_electronic || 0).toLocaleString()} ج.م</div>
                </div>
                <div className="p-3 rounded-xl bg-rose-50 border border-rose-200">
                  <div className="text-[11px] font-bold text-rose-700">متبقيات ديون</div>
                  <div className="text-base font-black text-rose-800 mt-1">{Number(ledgerSummary.total_remaining || 0).toLocaleString()} ج.م</div>
                </div>
                <div className="p-3 rounded-xl bg-amber-50 border border-amber-200">
                  <div className="text-[11px] font-bold text-amber-700">غرامات محصلة</div>
                  <div className="text-base font-black text-amber-800 mt-1">{Number(ledgerSummary.total_fines || 0).toLocaleString()} ج.م</div>
                </div>
              </div>
            </div>

            {/* Ledger Table */}
            {ledgerLoading ? (
              <div className="py-20 text-center text-[#777266] font-bold text-sm">
                جاري تحميل الأرشيف المالي...
              </div>
            ) : ledgerItems.length === 0 ? (
              <div className="py-20 text-center text-[#777266] font-bold text-sm">
                لا توجد سجلات مالية مطابقة للفترة المحددة
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-right text-xs">
                  <thead>
                    <tr className="border-b border-[#E6DECD] text-[#777266] font-black uppercase bg-[#FAF8F5]">
                      <th className="py-3 pr-4">رقم العقد</th>
                      <th className="py-3">العميل</th>
                      <th className="py-3">الموظف المسؤول</th>
                      <th className="py-3">البدلة / القطعة</th>
                      <th className="py-3">تاريخ الاستلام</th>
                      <th className="py-3">تاريخ الإرجاع</th>
                      <th className="py-3">قيمة العقد</th>
                      <th className="py-3">المدفوع</th>
                      <th className="py-3">طريقة الدفع</th>
                      <th className="py-3">المتبقي</th>
                      <th className="py-3">التأمين</th>
                      <th className="py-3">الغرامة</th>
                      <th className="py-3">الحالة</th>
                      <th className="py-3 pl-4">طباعة</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E6DECD]/70 font-medium">
                    {ledgerItems.map((item) => (
                      <tr key={item.id} className="hover:bg-[#FAF6ED]/70 transition-colors">
                        <td className="py-3 pr-4 font-bold text-[#24221F]">#{item.branch_invoice_number || item.id}</td>
                        <td className="py-3">
                          <div className="font-bold text-[#24221F]">{item.customer_name}</div>
                          <div className="text-[10px] text-[#777266] font-mono" dir="ltr">{item.customer_phone}</div>
                        </td>
                        <td className="py-3">
                          <span className="text-xs font-bold text-indigo-800 bg-indigo-50 px-2 py-0.5 rounded-md border border-indigo-200">
                            {item.seller_name || '-'}
                          </span>
                        </td>
                        <td className="py-3">
                          <div className="font-bold text-[#24221F]">{item.inventory_name || 'بدلة تأجير'}</div>
                          {item.inventory_barcode && (
                            <div className="text-[10px] font-mono text-slate-500">#{item.inventory_barcode}</div>
                          )}
                        </td>
                        <td className="py-3 text-[#565147]">
                          {item.pickup_date ? new Date(item.pickup_date).toLocaleDateString('ar-EG') : '-'}
                        </td>
                        <td className="py-3 text-[#565147]">
                          {item.return_date ? new Date(item.return_date).toLocaleDateString('ar-EG') : '-'}
                        </td>
                        <td className="py-3 font-bold text-[#24221F]">
                          {Number(item.total_price || 0).toLocaleString()} ج.م
                        </td>
                        <td className="py-3 font-bold text-emerald-700">
                          {Number(item.paid_amount || 0).toLocaleString()} ج.م
                        </td>
                        <td className="py-3">
                          <span className={`px-2 py-0.5 rounded-md text-[10px] font-bold ${
                            item.payment_method === 'cash'
                              ? 'bg-blue-50 text-blue-800 border border-blue-200'
                              : item.payment_method === 'split'
                                ? 'bg-purple-50 text-purple-800 border border-purple-200'
                                : 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                          }`}>
                            {item.payment_method === 'cash' ? 'كاش' : item.payment_method === 'bank_transfer' ? 'فيزا/إنستا' : item.payment_method === 'split' ? 'مجزأ' : item.payment_method}
                          </span>
                        </td>
                        <td className="py-3">
                          {Number(item.remaining || 0) > 0 ? (
                            <span className="text-rose-600 font-black">{Number(item.remaining).toLocaleString()} ج.م</span>
                          ) : (
                            <span className="text-emerald-700 font-bold">خالص</span>
                          )}
                        </td>
                        <td className="py-3 text-slate-600 font-bold">
                          {Number(item.deposit || 0).toLocaleString()} ج.م
                        </td>
                        <td className="py-3">
                          {Number(item.fine_amount || 0) > 0 ? (
                            <span className="text-rose-600 font-black">{Number(item.fine_amount).toLocaleString()} ج.م</span>
                          ) : (
                            <span className="text-slate-400">-</span>
                          )}
                        </td>
                        <td className="py-3">
                          <span className="text-xs font-bold">
                            {STATUS_MAP[item.status]?.label || item.status}
                          </span>
                        </td>
                        <td className="py-3 pl-4">
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedReceiptRental(item);
                              setShowReceiptModal(true);
                            }}
                            className="p-1 rounded-lg border border-slate-200 text-slate-500 hover:text-slate-800 hover:bg-slate-100"
                            title="طباعة إيصال"
                          >
                            <Printer className="w-3.5 h-3.5" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        ) : (
          <>
        <CardHeader
          title="سجل الحجوزات"
          subtitle="استعراض وتحديث حالات الإيجارات"
          action={
            <div className="flex flex-wrap items-center gap-2.5">
              {/* Dedicated Invoice Number Search */}
              <div className="relative w-36">
                <input
                  type="text"
                  value={invoiceSearch}
                  onChange={(e) => setInvoiceSearch(e.target.value)}
                  placeholder="رقم الفاتورة #"
                  className="w-full bg-[#FFFDF9] border border-[#E6DECD] rounded-xl px-3 py-2 text-xs font-black text-[#24221F] font-mono outline-none focus:border-[#151515] transition-colors"
                  title="بحث برقم فاتورة الإيجار فقط"
                />
                {invoiceSearch && (
                  <button
                    type="button"
                    onClick={() => setInvoiceSearch('')}
                    className="absolute left-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-rose-600"
                    title="مسح"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              {/* Search */}
              <div className="relative w-64">
                <Search className="w-4 h-4 absolute right-3 top-1/2 -translate-y-1/2 text-[#777266]" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="ابحث بالعميل، الهاتف، أو باركود البدلة..."
                  className="w-full bg-[#FFFDF9] border border-[#E6DECD] rounded-xl pr-9 pl-3 py-2 text-xs font-bold text-[#24221F] outline-none focus:border-[#151515] transition-colors"
                />
              </div>

              {/* Status Filter */}
              <select
                value={statusFilter}
                onChange={(e) => {
                  setStatusFilter(e.target.value);
                  setActiveTab(e.target.value);
                }}
                className="bg-[#FFFDF9] border border-[#E6DECD] rounded-xl px-3 py-2 text-xs font-bold text-[#24221F] outline-none focus:border-[#151515] cursor-pointer transition-colors"
              >
                <option value="all">كل الحالات</option>
                <option value="today_pickup">📦 استلام اليوم (خروج للعميل - {summary.today_pickups || 0})</option>
                <option value="today_return">↩️ تسليم اليوم (عودة للمحل - {summary.today_returns || 0})</option>
                <option value="upcoming">⏳ حجوزات قادمة ({summary.upcoming || 0})</option>
                <option value="booked">محجوزة (الكل - {summary.booked || 0})</option>
                <option value="active">تم الاستلام (مع العميل - {summary.active || 0})</option>
                <option value="returned">مُرجعة (الكل - {summary.returned || 0})</option>
                <option value="returned_debt">مرتجع (عليه متبقي - {summary.returned_debt || 0})</option>
                <option value="returned_settled">تم الإرجاع (خالص)</option>
                <option value="sold">محولة لبيع</option>
                <option value="cancelled">ملغي ({summary.cancelled || 0})</option>
              </select>

              {/* Date Range Filter */}
              <div className="flex flex-wrap items-center gap-1.5 bg-[#FFFDF9] border border-[#E6DECD] rounded-xl px-2.5 py-1.5">
                <Calendar className="w-3.5 h-3.5 text-[#777266]" />
                <select
                  value={dateField}
                  onChange={(e) => {
                    const nextField = e.target.value;
                    setDateField(nextField);
                    if (nextField === 'booking_date' && ['upcoming', 'today_pickup', 'today_return', 'today'].includes(statusFilter)) {
                      setStatusFilter('all');
                      setActiveTab('all');
                    }
                  }}
                  className="bg-transparent text-[11px] font-bold text-[#24221F] outline-none cursor-pointer"
                  title="نوع التاريخ المراد الفلترة به"
                >
                  <option value="pickup_date">تاريخ الاستلام</option>
                  <option value="return_date">تاريخ العودة</option>
                  <option value="booking_date">تاريخ الحجز</option>
                </select>
                <span className="text-[11px] text-[#777266] font-bold">من:</span>
                <input
                  type="date"
                  value={fromDate}
                  onChange={(e) => setFromDate(e.target.value)}
                  className="bg-white border border-[#E6DECD] rounded-lg px-2 py-1 text-[11px] font-bold text-[#24221F] outline-none focus:border-[#151515]"
                />
                <span className="text-[11px] text-[#777266] font-bold">إلى:</span>
                <input
                  type="date"
                  value={toDate}
                  onChange={(e) => setToDate(e.target.value)}
                  className="bg-white border border-[#E6DECD] rounded-lg px-2 py-1 text-[11px] font-bold text-[#24221F] outline-none focus:border-[#151515]"
                />
                {(fromDate || toDate) && (
                  <button
                    type="button"
                    onClick={() => { setFromDate(''); setToDate(''); }}
                    className="p-1 text-rose-600 hover:bg-rose-50 rounded-lg transition-colors"
                    title="مسح فلتر التاريخ"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              <Button variant="outline" size="sm" onClick={() => fetchRentals()} icon={RotateCcw}>
                تحديث
              </Button>
            </div>
          }
        />

        {loading ? (
          <div className="py-20 text-center text-[#777266] font-bold text-sm">
            جاري تحميل الحجوزات...
          </div>
        ) : rentals.length === 0 ? (
          <div className="py-20 text-center text-[#777266] font-bold text-sm">
            {statusFilter === 'today_pickup'
              ? 'لا توجد بدل بانتظار استلام العميل لها اليوم 🎉'
              : statusFilter === 'today_return'
                ? 'لا توجد بدل بانتظار تسليمها ورجوعها للمحل اليوم ✨'
                : statusFilter === 'upcoming'
                  ? 'لا توجد حجوزات مستقبلية قادمة'
                  : 'لا توجد حجوزات مسجلة مطابقة للبحث أو الفلتر المحدد'}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-right text-sm border-collapse">
              <thead>
                <tr className="bg-[#FAF6ED]/60 border-b border-[#E6DECD] text-[#777266] text-xs font-black">
                  <th className="py-3 pr-3 pl-2 whitespace-nowrap">رقم الحجز</th>
                  <th className="py-3 px-3 whitespace-nowrap min-w-[155px]">العميل</th>
                  <th className="py-3 px-3 whitespace-nowrap min-w-[230px]">القطعة المستأجرة</th>
                  <th className="py-3 px-3 whitespace-nowrap min-w-[175px]">تاريخ الحجز وفترة الإيجار</th>
                  <th className="py-3 px-3 whitespace-nowrap min-w-[125px]">الإجمالي والتأمين</th>
                  <th className="py-3 px-3 whitespace-nowrap min-w-[95px]">المتبقي</th>
                  <th className="py-3 px-3 whitespace-nowrap min-w-[115px]">الحالة</th>
                  <th className="py-3 px-3 whitespace-nowrap min-w-[240px]">إجراءات</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E6DECD]/70 font-medium">
                {rentals.map((r) => {
                  const isReturnedWithRemaining = r.status === 'returned' && Number(r.remaining || 0) > 0;
                  const statusInfo = isReturnedWithRemaining
                    ? {
                        label: 'مرتجع (غير خالص / عليه متبقي)',
                        variant: 'warning',
                      }
                    : (r.status === 'returned'
                        ? { label: 'تم الإرجاع (خالص)', variant: 'success' }
                        : (STATUS_MAP[r.status] || {
                            label: r.status,
                            variant: 'neutral',
                          }));
                  const isDelay = r.delay_days > 0 && r.status === 'active';
                  const hasSoldRemaining =
                    r.status === 'sold' && Number(r.sale_remaining_amount || 0) > 0 && Boolean(r.sale_order_id);
                  const hasPrimaryActions =
                    (canEditRental && r.status === 'booked') ||
                    (canReturnRental && r.status === 'active') ||
                    (canEditRental && Number(r.remaining || 0) > 0 && !['cancelled', 'sold'].includes(r.status)) ||
                    (canEditRental && hasSoldRemaining) ||
                    (canCancelRental && r.status === 'booked');

                  return (
                    <tr key={r.id} className="hover:bg-[#FAF6ED]/70 transition-colors">
                      <td className="py-3.5 pr-3 pl-2 font-bold text-[#24221F] whitespace-nowrap align-middle">
                        {r.status === 'sold' ? (
                          <div className="space-y-0.5">
                            <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-purple-50 border border-purple-200 text-purple-800 text-[11px] font-black font-mono" dir="ltr">
                              {`RENT#${r.sale_branch_invoice_number || r.branch_invoice_number || r.id}`}
                            </span>
                            {r.sale_branch_invoice_number &&
                              r.branch_invoice_number &&
                              String(r.sale_branch_invoice_number) !== String(r.branch_invoice_number) && (
                                <div className="text-[10px] text-[#777266] font-mono">
                                  #{r.branch_invoice_number}
                                </div>
                              )}
                          </div>
                        ) : (
                          `#${r.branch_invoice_number || r.id}`
                        )}
                      </td>
                      <td className="py-3.5 px-3 align-middle">
                        <div className="font-bold text-[#24221F] leading-snug">{r.customer_name}</div>
                        <div className="text-xs text-[#777266] font-mono mt-0.5 inline-block" dir="ltr">
                          {r.customer_phone}
                        </div>
                        {r.seller_name && (
                          <div className="text-[11px] text-indigo-700 font-bold mt-0.5 leading-snug">
                            مسؤول الحجز: {r.seller_name}
                          </div>
                        )}
                      </td>
                      <td className="py-3.5 px-3 align-middle">
                        {Array.isArray(r.items) && r.items.length > 1 ? (
                          <div className="flex flex-col gap-1.5">
                            {r.items.map((it, idx) => {
                              const itName = it.name || it.product_name || 'قطعة تأجير';
                              const itColor = it.color || '';
                              const itSize = it.size || it.size_cut || '';
                              const itBarcode = it.barcode || '';
                              return (
                                <div
                                  key={idx}
                                  className={`px-2.5 py-1.5 rounded-lg border ${
                                    it.is_custom
                                      ? 'bg-amber-50/70 border-amber-200'
                                      : 'bg-[#FAF6ED]/80 border-[#E6DECD]'
                                  }`}
                                >
                                  <div className="font-bold text-xs text-[#24221F] flex items-center gap-1.5">
                                    <span className="inline-flex items-center justify-center w-4 h-4 rounded-full bg-indigo-100 text-indigo-800 text-[10px] font-black shrink-0">
                                      {idx + 1}
                                    </span>
                                    <span>{itName}</span>
                                    {it.is_custom && (
                                      <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[9px] font-black whitespace-nowrap">
                                        ملحق
                                      </span>
                                    )}
                                  </div>
                                  {(itBarcode || itColor || itSize) && (
                                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[#777266] font-bold mt-1">
                                      {itBarcode && (
                                        <span className="font-mono text-[#777266] whitespace-nowrap">#{itBarcode}</span>
                                      )}
                                      {itColor && (
                                        <span className="px-1.5 py-0.5 rounded bg-white border border-[#E6DECD] text-[#24221F] whitespace-nowrap">
                                          {itColor}
                                        </span>
                                      )}
                                      {itSize && (
                                        <span className="px-1.5 py-0.5 rounded bg-white border border-[#E6DECD] text-[#24221F] whitespace-nowrap">
                                          {itSize}
                                        </span>
                                      )}
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        ) : (
                          <div className="px-2.5 py-1.5 rounded-lg bg-[#FAF6ED]/50 border border-[#E6DECD]/70">
                            <div className="font-bold text-xs text-[#24221F] flex items-center gap-1.5">
                              <span>{r.inventory_name || r.items?.[0]?.name || 'قطعة تأجير'}</span>
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[#777266] font-bold mt-1">
                              {r.rental_inventory_id && (
                                <span className="px-1.5 py-0.5 rounded bg-white border border-[#E6DECD] text-[#24221F] font-mono text-[10px] whitespace-nowrap">
                                  كود: #{r.rental_inventory_id}
                                </span>
                              )}
                              {r.inventory_barcode && (
                                <span className="font-mono text-[#777266] whitespace-nowrap">#{r.inventory_barcode}</span>
                              )}
                              {r.inventory_color && (
                                <span className="px-1.5 py-0.5 rounded bg-white border border-[#E6DECD] text-[#24221F] whitespace-nowrap">
                                  {r.inventory_color}
                                </span>
                              )}
                              {r.inventory_size && (
                                <span className="px-1.5 py-0.5 rounded bg-white border border-[#E6DECD] text-[#24221F] whitespace-nowrap">
                                  {r.inventory_size}
                                </span>
                              )}
                            </div>
                          </div>
                        )}
                      </td>
                      <td className="py-3.5 px-3 text-xs text-[#565147] whitespace-nowrap align-middle">
                        <div className="space-y-1">
                          <div className="flex items-center gap-1.5 text-[11px] text-indigo-800 font-bold">
                            <span>تاريخ الحجز:</span>
                            <span>{r.booking_date ? new Date(r.booking_date).toLocaleDateString('ar-EG') : '-'}</span>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <span className="text-[#777266] font-bold">من:</span>
                            <span>{new Date(r.pickup_date).toLocaleDateString('ar-EG')}</span>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <span className="text-[#777266] font-bold">إلى:</span>
                            <span className={isDelay ? 'text-rose-600 font-black' : ''}>
                              {new Date(r.return_date).toLocaleDateString('ar-EG')}
                            </span>
                          </div>
                          {isDelay && (
                            <div className="text-[11px] text-rose-600 font-black">
                              تأخير {r.delay_days} يوم!
                            </div>
                          )}
                          <div className="flex flex-wrap gap-1 pt-0.5">
                            {canEditRental && r.status === 'booked' && (
                              <span
                                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-black whitespace-nowrap ${
                                  r.is_prepared
                                    ? 'bg-emerald-50 border border-emerald-200 text-emerald-700'
                                    : 'bg-amber-50 border border-amber-200 text-amber-700'
                                }`}
                              >
                                {r.is_prepared ? '✨ جاهزة بالجراب' : '⏳ بانتظار التجهيز'}
                              </span>
                            )}
                            {r.status === 'booked' && r.pickup_date && String(r.pickup_date).slice(0, 10) === cairoTodayStr && (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-blue-50 border border-blue-200 text-blue-700 text-[10px] font-black whitespace-nowrap">
                                📦 موعد استلام العميل اليوم
                              </span>
                            )}
                            {r.status === 'active' && r.return_date && String(r.return_date).slice(0, 10) === cairoTodayStr && (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-50 border border-emerald-200 text-emerald-700 text-[10px] font-black whitespace-nowrap">
                                ↩️ موعد تسليم البدلة للمحل اليوم
                              </span>
                            )}
                          </div>
                        </div>
                      </td>
                      <td className="py-3.5 px-3 whitespace-nowrap align-middle">
                        <div className="font-black text-[#24221F] text-sm flex items-center gap-1.5">
                          <span>{Number(r.total_price || 0).toLocaleString()} ج.م</span>
                          {r.payment_method === 'split' && (
                            <span className="px-1.5 py-0.5 rounded bg-purple-50 border border-purple-200 text-purple-700 text-[10px] font-black">
                              دفع مجزأ
                            </span>
                          )}
                        </div>
                        <div className="text-xs text-[#777266] font-bold mt-1">
                          تأمين: {Number(r.deposit || 0).toLocaleString()} ج.م
                        </div>
                      </td>
                      <td className="py-3.5 px-3 whitespace-nowrap align-middle">
                        {r.status === 'sold' ? (
                          Number(r.sale_remaining_amount || 0) > 0 ? (
                            <div className="space-y-1">
                              <span className="inline-flex items-center px-2 py-0.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 font-black text-xs">
                                متبقي: {Number(r.sale_remaining_amount).toLocaleString()} ج.م
                              </span>
                              {Number(r.sale_total_amount || 0) > 0 && (
                                <div className="text-[10px] text-[#777266] font-bold">
                                  المدفوع: {Number(r.sale_paid_amount || 0).toLocaleString()} / {Number(r.sale_total_amount).toLocaleString()}
                                </div>
                              )}
                            </div>
                          ) : (
                            <span className="text-emerald-700 font-bold text-xs">مسدد بالكامل</span>
                          )
                        ) : Number(r.remaining || 0) > 0 ? (
                          <span className="text-rose-600 font-black text-xs">
                            {Number(r.remaining).toLocaleString()} ج.م
                          </span>
                        ) : (
                          <span className="text-emerald-700 font-bold text-xs">مسدد بالكامل</span>
                        )}
                      </td>
                      <td className="py-3.5 px-3 whitespace-nowrap align-middle">
                        <button
                          type="button"
                          onClick={() => r.status !== 'sold' && openStatusModal(r)}
                          disabled={r.status === 'sold'}
                          className={`${r.status === 'sold' ? 'cursor-default' : 'cursor-pointer group'} text-right block`}
                          title={r.status === 'sold' ? 'تم تحويل الحجز لبيع نهائي' : 'اضغط لتغيير حالة هذا الحجز'}
                        >
                          <Badge variant={statusInfo.variant} dot className="group-hover:ring-2 group-hover:ring-indigo-400 transition-all whitespace-nowrap">
                            {statusInfo.label}
                          </Badge>
                        </button>
                      </td>
                      <td className="py-3.5 px-3 align-middle">
                        <div className="flex flex-col gap-1.5">
                          {/* Primary Actions Row */}
                          {hasPrimaryActions && (
                            <div className="flex flex-wrap items-center gap-1.5">
                              {/* Pickup button if booked */}
                              {canEditRental && r.status === 'booked' && (
                                <Button
                                  variant="success"
                                  size="sm"
                                  onClick={() => handlePickup(r.id)}
                                  className="!px-3 !py-1 !rounded-xl text-xs"
                                >
                                  تسليم القطعة
                                </Button>
                              )}

                              {/* Return button if active */}
                              {canReturnRental && r.status === 'active' && (
                                <Button
                                  variant="primary"
                                  size="sm"
                                  onClick={() => openReturnModal(r)}
                                  className="!px-3 !py-1 !rounded-xl text-xs"
                                >
                                  إرجاع وتسوية
                                </Button>
                              )}

                              {/* Settle Remaining Payment if remaining > 0 (for returned, active, or booked) */}
                              {canEditRental && Number(r.remaining || 0) > 0 && !['cancelled', 'sold'].includes(r.status) && (
                                <Button
                                  variant="warning"
                                  size="sm"
                                  onClick={() => openSettlePaymentModal(r)}
                                  className="!bg-amber-500 hover:!bg-amber-600 text-white !px-3 !py-1 !rounded-xl font-bold text-xs"
                                  title="سداد المبلغ المتبقي على العميل"
                                >
                                  سداد متبقي
                                </Button>
                              )}

                              {/* Pay Remaining for Sold Rental with deferred sale balance */}
                              {canEditRental && hasSoldRemaining && (
                                <Button
                                  variant="warning"
                                  size="sm"
                                  onClick={() => openSalePayRemainingModal(r)}
                                  className="!bg-purple-600 hover:!bg-purple-700 text-white !px-3 !py-1 !rounded-xl font-bold text-xs"
                                  title="سداد المبلغ المتبقي من فاتورة البيع المحوّلة"
                                >
                                  سداد متبقي
                                </Button>
                              )}

                              {/* Cancel if booked */}
                              {canCancelRental && r.status === 'booked' && (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  onClick={() => openCancelModal(r)}
                                  className="text-rose-600 hover:bg-rose-50 !px-2.5 !py-1 !rounded-xl text-xs"
                                >
                                  إلغاء
                                </Button>
                              )}
                            </div>
                          )}

                          {/* Secondary / Utility Actions Row */}
                          <div className="flex flex-wrap items-center gap-1.5">
                            {/* Direct Edit Rental Invoice Button */}
                            {canEditRental && ['booked', 'active'].includes(r.status) && (
                              <button
                                type="button"
                                onClick={() => openEditRentalModal(r)}
                                className="px-2 py-1 rounded-lg border border-amber-300 text-amber-800 bg-amber-50 hover:bg-amber-100 transition-colors inline-flex items-center gap-1 text-[11px] font-bold whitespace-nowrap shrink-0"
                                title="تعديل الفاتورة (القطع، المواعيد، طريقة الدفع)"
                              >
                                <Edit3 className="w-3.5 h-3.5 shrink-0" />
                                <span>تعديل</span>
                              </button>
                            )}

                            {/* Add Items / Accessories Button */}
                            {canEditRental && ['booked', 'active'].includes(r.status) && (
                              <button
                                type="button"
                                onClick={() => openAddItemsModal(r)}
                                className="px-2 py-1 rounded-lg border border-indigo-200 text-indigo-600 bg-indigo-50/50 hover:bg-indigo-100 hover:border-indigo-400 transition-colors inline-flex items-center gap-1 text-[11px] font-bold whitespace-nowrap shrink-0"
                                title="إضافة قطع وملحقات إضافية لهذا الحجز"
                              >
                                <Shirt className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                                <span>+ إضافة قطع</span>
                              </button>
                            )}

                            {/* Change Status Button */}
                            {canEditRental && r.status !== 'sold' && (
                              <button
                                type="button"
                                onClick={() => openStatusModal(r)}
                                className="px-2 py-1 rounded-lg border border-slate-300 text-slate-700 bg-white hover:bg-indigo-50 hover:border-indigo-300 hover:text-indigo-700 transition-colors inline-flex items-center gap-1 text-[11px] font-bold whitespace-nowrap shrink-0 shadow-2xs"
                                title="تعديل وتغيير حالة الحجز"
                              >
                                <RefreshCw className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                                <span>تغيير الحالة</span>
                              </button>
                            )}

                            {/* Convert to Sale if booked or active */}
                            {canEditRental && ['booked', 'active'].includes(r.status) && (
                              <button
                                type="button"
                                onClick={() => openSaleConversionModal(r)}
                                className="p-1.5 rounded-lg border border-purple-200 text-purple-600 hover:bg-purple-50 transition-colors shrink-0"
                                title="تحويل التأجير إلى بيع نهائي"
                              >
                                <Tag className="w-3.5 h-3.5" />
                              </button>
                            )}

                            {/* Print Receipt */}
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedReceiptRental(r);
                                setShowReceiptModal(true);
                              }}
                              className="p-1.5 rounded-lg border border-slate-200 text-slate-500 hover:text-slate-800 hover:bg-slate-100 transition-colors shrink-0"
                              title="طباعة إيصال الحجز"
                            >
                              <Printer className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {totalPages > 1 && (
              <div className="flex items-center justify-between px-4 py-3 border-t border-[#E6DECD] bg-[#FAF8F5]">
                <span className="text-xs font-bold text-[#777266]">
                  صفحة {page} من {totalPages} (إجمالي {totalRentals} عقد)
                </span>
                <div className="flex items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={page <= 1}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                  >
                    السابق
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={page >= totalPages}
                    onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  >
                    التالي
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
          </>
        )}
      </Card>

      {/* CREATE NEW RENTAL BOOKING MODAL */}
      <Modal
        isOpen={showCreateModal}
        onClose={() => {
          setBookingDrafts((prev) => prev.map((d) => (d.id === activeDraftId ? snapshotCurrentForm(d) : d)));
          setShowCreateModal(false);
        }}
        title="تسجيل حجز تأجير جديد ✨"
        subtitle="حجز بدلة تأجير مع تحديد التواريخ والتأمين (يمكن فتح أكثر من فاتورة معاً)"
        maxWidth="max-w-2xl"
      >
        {/* Multi-Draft Switcher Bar ("فتح فاتورة كمان") */}
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3 mb-3 border-b border-slate-200">
          <div className="flex flex-wrap items-center gap-1.5">
            {bookingDrafts.map((draft, idx) => {
              const isActive = draft.id === activeDraftId;
              return (
                <div
                  key={draft.id}
                  onClick={() => handleSwitchDraftTab(draft.id)}
                  className={`flex items-center gap-1.5 px-2.5 py-1 rounded-xl text-xs font-bold cursor-pointer border transition-all ${
                    isActive
                      ? 'bg-indigo-600 text-white border-indigo-600 shadow-xs'
                      : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                  }`}
                >
                  <span>فاتورة #{idx + 1}{isActive && customerName.trim() ? `: ${customerName.trim().slice(0, 10)}` : (draft.customerName ? `: ${draft.customerName.slice(0, 10)}` : '')}</span>
                  {bookingDrafts.length > 1 && (
                    <button
                      type="button"
                      onClick={(e) => handleCloseDraftTab(draft.id, e)}
                      className={`rounded-full p-0.5 ${isActive ? 'hover:bg-indigo-700 text-white' : 'hover:bg-slate-200 text-slate-500'}`}
                      title="إغلاق المسودة"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
          {bookingDrafts.length < 4 && (
            <button
              type="button"
              onClick={handleAddDraftTab}
              className="px-2.5 py-1 rounded-xl bg-emerald-50 border border-emerald-300 text-emerald-800 hover:bg-emerald-100 text-xs font-black flex items-center gap-1 cursor-pointer transition-colors"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>فتح فاتورة كمان</span>
            </button>
          )}
        </div>
        <form onSubmit={handleCreateSubmit} className="space-y-4">
          {/* Customer Info */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="relative">
              <Input
                label="رقم هاتف العميل *"
                icon={Phone}
                value={customerPhone}
                onChange={(e) => {
                  setCustomerPhone(e.target.value);
                }}
                placeholder="01XXXXXXXXX"
                required
              />
              {/* Customer Auto-Suggestions */}
              {showSuggestions && customerSuggestions.length > 0 && (
                <div className="absolute top-full right-0 left-0 bg-white border border-slate-200 rounded-2xl shadow-xl z-50 mt-1 max-h-48 overflow-y-auto divide-y divide-slate-100">
                  {customerSuggestions.map((c) => (
                    <div
                      key={c.id}
                      onClick={() => {
                        setCustomerName(c.name);
                        setCustomerPhone(c.phone);
                        setSelectedCustomerWallet(Number(c.wallet_balance || 0));
                        if (c.national_id) setNationalId(c.national_id);
                        setShowSuggestions(false);
                      }}
                      className="p-3 hover:bg-indigo-50 cursor-pointer transition-colors flex items-center justify-between text-xs"
                    >
                      <div className="flex items-center gap-2">
                        <span className="font-bold text-slate-800">{c.name}</span>
                        {Number(c.wallet_balance || 0) > 0 && (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-black bg-emerald-50 text-emerald-700 border border-emerald-200">
                            محفظة: <MaskedBalance value={Number(c.wallet_balance)} category="customers" suffix="ج.م" showIcon={false} />
                          </span>
                        )}
                      </div>
                      <span className="font-mono text-slate-500">{c.phone}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <Input
              label="اسم العميل *"
              icon={User}
              value={customerName}
              onChange={(e) => setCustomerName(e.target.value)}
              placeholder="اسم العميل..."
              required
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Input
              label="الرقم القومي (اختياري)"
              value={nationalId}
              onChange={(e) => setNationalId(e.target.value)}
              placeholder="14 رقم..."
            />
            <div className="flex items-center gap-2 pt-6">
              <label className="flex items-center gap-2 cursor-pointer text-xs font-bold text-slate-700">
                <input
                  type="checkbox"
                  checked={hasIdGuarantee}
                  onChange={(e) => setHasIdGuarantee(e.target.checked)}
                  className="w-4 h-4 rounded text-indigo-600 focus:ring-indigo-500 accent-indigo-600"
                />
                <span>استلام وصل أمانة أو بطاقة شخصية كضمان</span>
              </label>
            </div>
          </div>

          {/* MULTI-ITEM RENTAL SELECTION & ACCESSORIES */}
          <div className="space-y-3 p-3.5 bg-slate-50/80 border-2 border-slate-200/80 rounded-2xl">
            <div className="flex items-center justify-between">
              <label className="text-xs font-black text-slate-800 flex items-center gap-1.5">
                <Sparkles className="w-4 h-4 text-indigo-600" />
                <span>قطع التأجير والملحقات المضافة للحجز *</span>
                {bookingItems.length > 0 && (
                  <span className="px-2 py-0.5 rounded-full bg-indigo-600 text-white text-[11px] font-bold">
                    {bookingItems.length} قطع
                  </span>
                )}
              </label>
              <span className="text-[11px] text-slate-500 font-medium">يمكنك حجز بدلة وإضافة قميص وإكسسوارات</span>
            </div>

            {/* Quick Barcode Scan for Suit / Rental Item */}
            <div className="flex gap-2 items-center bg-white p-2 rounded-xl border border-dashed border-indigo-300">
              <div className="relative flex-1">
                <Barcode className="w-4 h-4 absolute right-3 top-1/2 -translate-y-1/2 text-indigo-500" />
                <input
                  type="text"
                  value={barcodeScanInput}
                  onChange={(e) => setBarcodeScanInput(e.target.value)}
                  onKeyDown={handleBarcodeScanOrSearch}
                  placeholder="امسح باركود البدلة بالمسدس أو اكتب الكود واضغط Enter للإضافة السريعة..."
                  className="w-full bg-slate-50 border border-slate-200 rounded-lg pr-9 pl-3 py-1.5 text-xs font-bold text-slate-800 outline-none focus:border-indigo-600 focus:bg-white"
                />
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                icon={Search}
                onClick={() => handleBarcodeScanOrSearch({ key: 'Enter', preventDefault: () => {} })}
                className="text-xs font-bold shrink-0"
              >
                بحث وإضافة
              </Button>
            </div>

            {/* Selector from Rental Inventory */}
            <div className="flex gap-2 items-start">
              <div className="flex-1">
                <SearchableCombobox
                  value={selectedInventoryItemId}
                  onChange={(val) => {
                    setSelectedInventoryItemId(val);
                    if (val) handleAddInventoryItem(val);
                  }}
                  options={rentalInventoryOptions}
                  placeholder="اختر أو ابحث عن بدلة / قطعة من مخزون التأجير..."
                  searchPlaceholder="ابحث بالاسم أو الباركود أو المقاس أو اللون..."
                />
              </div>
              <Button
                type="button"
                variant="primary"
                size="sm"
                icon={Plus}
                onClick={() => handleAddInventoryItem()}
                disabled={!selectedInventoryItemId}
                className="!bg-indigo-600 hover:!bg-indigo-700 font-bold text-xs"
              >
                إضافة القطعة
              </Button>
            </div>

            {/* Quick Add Accessories Presets */}
            <div className="space-y-1.5 pt-1">
              <div className="text-[11px] font-bold text-slate-600 flex items-center justify-between">
                <span className="flex items-center gap-1">
                  <Shirt className="w-3.5 h-3.5 text-indigo-500" />
                  <span>إضافة ملحقات سريعة (إكسسوارات / قمصان):</span>
                </span>
                <button
                  type="button"
                  onClick={() => setShowCustomItemInput((prev) => !prev)}
                  className="text-indigo-600 hover:text-indigo-800 text-[11px] font-bold underline cursor-pointer"
                >
                  {showCustomItemInput ? 'إخفاء الإضافة المخصصة' : '+ إضافة ملحق باسم مخصص'}
                </button>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {[
                  { name: 'قميص أبيض كلاسيك', category: 'قميص', price: 150 },
                  { name: 'قميص أسود كلاسيك', category: 'قميص', price: 150 },
                  { name: 'بيبيون ستان أسود', category: 'بيبيون', price: 50 },
                  { name: 'كرافتة ستان كلاسيك', category: 'كرافت', price: 75 },
                  { name: 'حذاء كلاسيك أسود', category: 'حذاء', price: 200 },
                  { name: 'صدرية بدلة كلاسيك', category: 'صدرية', price: 150 },
                  { name: 'منديل جيب ستان', category: 'إكسسوار', price: 30 },
                ].map((acc, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => handleQuickAddAccessory(acc.name, acc.category, acc.price)}
                    className="px-2.5 py-1 rounded-lg bg-white border border-slate-200 hover:border-indigo-400 hover:bg-indigo-50/50 text-[11px] font-bold text-slate-700 transition-all flex items-center gap-1 shadow-2xs cursor-pointer"
                  >
                    <Plus className="w-3 h-3 text-indigo-600" />
                    <span>{acc.name}</span>
                    <span className="text-slate-400 font-normal">({acc.price} ج.م)</span>
                  </button>
                ))}
              </div>

              {/* Inline Custom Accessory Input */}
              {showCustomItemInput && (
                <div className="flex flex-wrap sm:flex-nowrap gap-2 p-2.5 bg-white border border-indigo-200 rounded-xl mt-2 animate-fadeIn">
                  <input
                    type="text"
                    value={customItemName}
                    onChange={(e) => setCustomItemName(e.target.value)}
                    placeholder="اسم الملحق (مثال: بروش، حزام جلد، كبك)..."
                    className="flex-1 border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs font-bold outline-none focus:border-indigo-600"
                  />
                  <select
                    value={customItemCategory}
                    onChange={(e) => setCustomItemCategory(e.target.value)}
                    className="border border-slate-200 rounded-lg px-2 py-1.5 text-xs font-bold outline-none focus:border-indigo-600"
                  >
                    <option value="قميص">قميص</option>
                    <option value="بيبيون">بيبيون</option>
                    <option value="كرافت">كرافت</option>
                    <option value="حذاء">حذاء</option>
                    <option value="صدرية">صدرية</option>
                    <option value="إكسسوار">إكسسوار</option>
                    <option value="أخرى">أخرى</option>
                  </select>
                  <input
                    type="number"
                    value={customItemPrice}
                    onChange={(e) => setCustomItemPrice(e.target.value)}
                    placeholder="السعر (ج.م)..."
                    className="w-24 border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs font-bold outline-none focus:border-indigo-600 font-mono"
                  />
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    onClick={handleAddCustomAccessory}
                    className="!bg-indigo-600 text-xs font-bold"
                  >
                    إضافة
                  </Button>
                </div>
              )}
            </div>

            {/* List of currently selected items */}
            {bookingItems.length === 0 ? (
              <div className="py-4 text-center text-slate-400 text-xs font-bold border border-dashed border-slate-300 rounded-xl bg-white/60">
                لم يتم إضافة أي قطع بعد. اختر بدلة تأجير أو أضف ملحقاً من الأزرار أعلاه.
              </div>
            ) : (
              <div className="space-y-1.5 max-h-48 overflow-y-auto divide-y divide-slate-100 bg-white border border-slate-200 rounded-xl p-1.5">
                {bookingItems.map((item, idx) => (
                  <div key={item.id || idx} className="flex items-center justify-between p-2 hover:bg-slate-50 rounded-lg transition-colors gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="w-5 h-5 rounded-full bg-indigo-50 text-indigo-700 flex items-center justify-center font-bold text-[10px]">
                        {idx + 1}
                      </span>
                      <div className="min-w-0">
                        <div className="text-xs font-bold text-slate-800 truncate flex items-center gap-1.5">
                          <span>{item.name}</span>
                          {item.is_custom ? (
                            <span className="px-1.5 py-0.2 rounded bg-amber-50 border border-amber-200 text-amber-700 text-[9px] font-bold">
                              ملحق إضافي
                            </span>
                          ) : (
                            <span className="px-1.5 py-0.2 rounded bg-indigo-50 border border-indigo-200 text-indigo-700 text-[9px] font-bold">
                              مخزون تأجير
                            </span>
                          )}
                        </div>
                        <div className="text-[10px] text-slate-500 font-medium flex items-center gap-1.5 mt-0.5">
                          <span>{item.category}</span>
                          {item.color && <span>• لون: {item.color}</span>}
                          {item.size_cut && <span>• مقاس: {item.size_cut}</span>}
                          {item.barcode && <span className="font-mono">#{item.barcode}</span>}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <div className="flex items-center gap-1">
                        <span className="text-[11px] text-slate-500 font-medium">سعر الإيجار:</span>
                        <input
                          type="number"
                          value={item.price}
                          onChange={(e) => handleUpdateItemPrice(idx, e.target.value)}
                          className="w-20 px-2 py-1 text-xs font-mono font-bold text-right border border-slate-200 rounded-lg outline-none focus:border-indigo-600 bg-slate-50"
                        />
                        <span className="text-[10px] text-slate-500">ج.م</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleRemoveBookingItem(idx)}
                        className="p-1 rounded-lg text-rose-500 hover:bg-rose-50 hover:text-rose-700 transition-colors cursor-pointer"
                        title="إزالة من الحجز"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Dates */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Input
              label="تاريخ الاستلام *"
              type="date"
              icon={Calendar}
              value={pickupDate}
              onChange={(e) => setPickupDate(e.target.value)}
              required
            />
            <Input
              label="تاريخ الإرجاع المتوقع *"
              type="date"
              icon={Calendar}
              value={returnDate}
              onChange={(e) => setReturnDate(e.target.value)}
              required
            />
          </div>

          {/* Financials */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <Input
              label="سعر التأجير الإجمالي (ج.م) *"
              type="number"
              value={totalPrice}
              onChange={(e) => setTotalPrice(e.target.value)}
              placeholder="0"
              required
            />
            <Input
              label="مبلغ التأمين المسترد (ج.م) *"
              type="number"
              value={deposit}
              onChange={(e) => setDeposit(e.target.value)}
              placeholder="500"
              required
            />
            <Input
              label="المدفوع مقدماً (ج.م)"
              type="number"
              value={paidAmount}
              onChange={(e) => {
                setPaidAmount(e.target.value);
                if (isSplitPayment) {
                  const p = Number(e.target.value) || 0;
                  const half = Math.round(p / 2);
                  setSplitMethod1('cash');
                  setSplitAmount1(half.toString());
                  setSplitMethod2('bank_transfer');
                  setSplitAmount2((p - half).toString());
                }
              }}
              placeholder="0"
            />
          </div>

          {/* SELLER & PAYMENT METHOD (WITH DUAL / SPLIT PAYMENT) */}
          <div className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-700">الموظف المسؤول *</label>
                <select
                  value={sellerId}
                  onChange={(e) => setSellerId(e.target.value)}
                  required
                  className="w-full bg-white border-2 border-slate-200 rounded-xl px-3.5 py-2 text-xs font-bold outline-none focus:border-indigo-600"
                >
                  <option value="">اختر الموظف المسؤول...</option>
                  {employees.map((emp) => (
                    <option key={emp.id} value={emp.id.toString()}>
                      {emp.name} {emp.position ? `(${emp.position})` : ''}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-bold text-slate-700">طريقة الدفع</label>
                  {/* Split Payment Toggle */}
                  <button
                    type="button"
                    onClick={() => {
                      const next = !isSplitPayment;
                      setIsSplitPayment(next);
                      if (next) {
                        const target = Number(paidAmount) || Number(totalPrice) || 0;
                        const half = Math.round(target / 2);
                        setSplitMethod1('cash');
                        setSplitAmount1(half > 0 ? half.toString() : '');
                        setSplitMethod2('bank_transfer');
                        setSplitAmount2((target - half) > 0 ? (target - half).toString() : '');
                        setPaidAmount(target > 0 ? target.toString() : '');
                      }
                    }}
                    className={`px-2.5 py-0.5 rounded-lg font-bold text-[11px] transition-all flex items-center gap-1 cursor-pointer ${
                      isSplitPayment
                        ? 'bg-purple-600 text-white shadow-xs'
                        : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                    }`}
                  >
                    <ArrowRightLeft className="w-3 h-3" />
                    <span>{isSplitPayment ? 'دفع مجزأ مفعل ✓' : 'دفع مجزأ بطريقتين (Split)'}</span>
                  </button>
                </div>

                {!isSplitPayment ? (
                  <select
                    value={paymentMethod}
                    onChange={(e) => setPaymentMethod(e.target.value)}
                    className="w-full bg-white border-2 border-slate-200 rounded-xl px-3.5 py-2 text-xs font-bold outline-none focus:border-indigo-600"
                  >
                    <option value="cash">نقدي (كاش بالدرج)</option>
                    <option value="bank_transfer">انستاباي / بنكي</option>
                    <option value="card">بطاقة (فيزا)</option>
                    <option value="wallet">فودافون كاش</option>
                    {selectedCustomerWallet > 0 && (
                      <option value="customer_credit">رصيد محفظة العميل ({isCategoryMasked('customers') ? '••••••' : `${selectedCustomerWallet.toLocaleString()} ج.م`})</option>
                    )}
                    <option value="debt">آجل / متبقي</option>
                  </select>
                ) : (
                  <div className="text-[11px] font-bold text-purple-700 bg-purple-50 px-3 py-2 rounded-xl border border-purple-200">
                    تم تفعيل الدفع المجزأ بين وسيلتين (حدد الوسائل والمبالغ بالأسفل)
                  </div>
                )}
              </div>
            </div>

            {/* Split Payment Breakdown Box */}
            {isSplitPayment && (
              <div className="p-3 bg-purple-50/70 border border-purple-200 rounded-2xl space-y-2.5 animate-fadeIn">
                <div className="text-xs font-black text-purple-950 flex items-center justify-between">
                  <span>توزيع الدفع المجزأ بين وسيلتين:</span>
                  <span className="text-[11px] font-bold text-purple-800 font-mono">
                    إجمالي المدفوع: {((Number(splitAmount1) || 0) + (Number(splitAmount2) || 0)).toLocaleString()} ج.م
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  {/* Method 1 */}
                  <div className="p-2.5 bg-white border border-purple-100 rounded-xl space-y-1.5 shadow-2xs">
                    <span className="text-xs font-bold text-slate-700">الوسيلة الأولى:</span>
                    <div className="grid grid-cols-2 gap-1">
                      {[
                        { id: 'cash', label: 'كاش' },
                        { id: 'bank_transfer', label: 'انستاباي' },
                        { id: 'card', label: 'فيزا' },
                        { id: 'wallet', label: 'فودافون كاش' },
                        ...(selectedCustomerWallet > 0 ? [{ id: 'customer_credit', label: `محفظة (${isCategoryMasked('customers') ? '••••••' : selectedCustomerWallet.toLocaleString()})` }] : []),
                      ].map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => {
                            setSplitMethod1(m.id);
                            if (splitMethod2 === m.id) {
                              setSplitMethod2(m.id === 'cash' ? 'bank_transfer' : 'cash');
                            }
                          }}
                          className={`px-2 py-1 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                            splitMethod1 === m.id
                              ? 'bg-purple-600 text-white'
                              : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                          }`}
                        >
                          {m.label}
                        </button>
                      ))}
                    </div>
                    <input
                      type="number"
                      value={splitAmount1}
                      onChange={(e) => handleSplitAmount1Change(e.target.value)}
                      placeholder="المبلغ (ج.م)..."
                      className="w-full bg-slate-50 border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs font-mono font-bold outline-none focus:border-purple-600"
                      required
                    />
                  </div>

                  {/* Method 2 */}
                  <div className="p-2.5 bg-white border border-purple-100 rounded-xl space-y-1.5 shadow-2xs">
                    <div className="flex items-center justify-between text-xs font-bold text-slate-700">
                      <span>الوسيلة الثانية:</span>
                      <button
                        type="button"
                        onClick={handleFillRemainderToSplit2}
                        className="text-[10px] text-purple-700 hover:underline font-bold cursor-pointer"
                      >
                        ملء باقي المبلغ
                      </button>
                    </div>
                    <div className="grid grid-cols-2 gap-1">
                      {[
                        { id: 'cash', label: 'كاش' },
                        { id: 'bank_transfer', label: 'انستاباي' },
                        { id: 'card', label: 'فيزا' },
                        { id: 'wallet', label: 'فودافون كاش' },
                        ...(selectedCustomerWallet > 0 ? [{ id: 'customer_credit', label: `محفظة (${isCategoryMasked('customers') ? '••••••' : selectedCustomerWallet.toLocaleString()})` }] : []),
                      ].map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => {
                            setSplitMethod2(m.id);
                            if (splitMethod1 === m.id) {
                              setSplitMethod1(m.id === 'cash' ? 'bank_transfer' : 'cash');
                            }
                          }}
                          className={`px-2 py-1 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                            splitMethod2 === m.id
                              ? 'bg-purple-600 text-white'
                              : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                          }`}
                        >
                          {m.label}
                        </button>
                      ))}
                    </div>
                    <input
                      type="number"
                      value={splitAmount2}
                      onChange={(e) => handleSplitAmount2Change(e.target.value)}
                      placeholder="المبلغ (ج.م)..."
                      className="w-full bg-slate-50 border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs font-mono font-bold outline-none focus:border-purple-600"
                      required
                    />
                  </div>
                </div>
              </div>
            )}
            {(() => {
              const effectivePaidNow = isSplitPayment
                ? ((Number(splitAmount1) || 0) + (Number(splitAmount2) || 0))
                : (Number(paidAmount) || 0);
              const extraPaid = Math.max(0, effectivePaidNow - (Number(totalPrice) || 0));
              if (extraPaid <= 0 || !customerPhone.trim()) return null;
              return (
                <label className="flex items-center gap-2.5 p-3 rounded-2xl bg-emerald-50 border border-emerald-200 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={saveChangeToWallet}
                    onChange={(e) => setSaveChangeToWallet(e.target.checked)}
                    className="w-4 h-4 accent-emerald-600 rounded"
                  />
                  <span className="text-xs font-black text-emerald-900">
                    ترحيل الباقي ({extraPaid.toLocaleString()} ج.م) إلى محفظة العميل
                  </span>
                </label>
              );
            })()}
          </div>

          {/* Notes */}
          <div className="space-y-1.5">
            <label className="text-xs font-bold text-slate-700">ملاحظات الحجز</label>
            <textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="أي ملاحظات خاصة بالمقاس أو المناسبة..."
              rows={2}
              className="w-full bg-white border-2 border-slate-200 rounded-xl p-3 text-xs font-bold outline-none focus:border-indigo-600"
            />
          </div>

          {/* Modal Buttons */}
          <div className="flex items-center gap-3 pt-3 border-t border-slate-100">
            <Button
              type="submit"
              variant="primary"
              size="lg"
              isLoading={submitting}
              className="flex-1 !bg-indigo-600 hover:!bg-indigo-700 font-black text-base"
            >
              تأكيد وحفظ الحجز
            </Button>
            <Button
              type="button"
              variant="outline"
              size="lg"
              onClick={() => setShowCreateModal(false)}
            >
              إلغاء
            </Button>
          </div>
        </form>
      </Modal>

      {/* RETURN & SETTLEMENT MODAL */}
      <Modal
        isOpen={showReturnModal}
        onClose={() => setShowReturnModal(false)}
        title="استرجاع القطعة وتسوية التأمين 📦"
        subtitle={`حجز رقم #${selectedRentalForReturn?.id || ''} - العميل: ${selectedRentalForReturn?.customer_name || ''}`}
        maxWidth="max-w-lg"
      >
        <form onSubmit={handleReturnSubmit} className="space-y-4">
          <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200 text-xs space-y-2">
            <div className="flex justify-between font-bold text-slate-700">
              <span>القطعة:</span>
              <span>{selectedRentalForReturn?.inventory_name || 'قطعة تأجير'}</span>
            </div>
            <div className="flex justify-between font-bold text-slate-700">
              <span>قيمة التأجير الأصلية:</span>
              <span className="font-black text-indigo-600">
                {Number(selectedRentalForReturn?.total_price || 0).toLocaleString()} ج.م
              </span>
            </div>
            <div className="flex justify-between font-bold text-slate-700">
              <span>مبلغ التأمين المحتجز (الضمان):</span>
              <span className="text-emerald-600 font-black">
                {Number(selectedRentalForReturn?.deposit || 0).toLocaleString()} ج.م
              </span>
            </div>
            {selectedRentalForReturn?.delay_days > 0 && (
              <div className="flex justify-between font-bold text-rose-600">
                <span>أيام التأخير:</span>
                <span>{selectedRentalForReturn.delay_days} يوم</span>
              </div>
            )}
          </div>

          <Input
            label="مبلغ الغرامة / الخصم من التأمين (ج.م)"
            type="number"
            value={fineAmount}
            onChange={(e) => setFineAmount(e.target.value)}
            helperText="في حال وجود تلف أو تأخير، يتم خصم هذا المبلغ من التأمين"
          />

          {/* Remaining Balance Settlement Section */}
          {Number(selectedRentalForReturn?.remaining || 0) > 0 ? (
            <div className="p-4 rounded-2xl bg-amber-50/90 border-2 border-amber-300 space-y-3">
              <div className="flex items-center gap-2 text-amber-950 font-black text-xs">
                <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                <span>
                  متبقي على العميل:{' '}
                  <span className="text-rose-600 text-sm font-black">
                    {Number(selectedRentalForReturn.remaining).toLocaleString()} ج.م
                  </span>
                </span>
              </div>
              <p className="text-[11px] text-amber-900 font-medium">
                يلزم تسوية المتبقي أولاً أو تسجيله كدين لإتمام الإرجاع:
              </p>

              <div className="space-y-2">
                {/* Option 1: Collect now */}
                <label
                  className={`flex items-start gap-2.5 p-2.5 rounded-xl border cursor-pointer transition-all ${
                    returnSettlementAction === 'collect'
                      ? 'bg-white border-indigo-600 shadow-sm'
                      : 'border-amber-200 hover:bg-white/60'
                  }`}
                >
                  <input
                    type="radio"
                    name="return_settlement_action"
                    value="collect"
                    checked={returnSettlementAction === 'collect'}
                    onChange={() => setReturnSettlementAction('collect')}
                    className="mt-0.5 text-indigo-600 focus:ring-indigo-500"
                  />
                  <div className="flex-1">
                    <div className="text-xs font-bold text-slate-900">
                      تحصيل وسداد المتبقي الآن (خالص)
                    </div>
                    <div className="text-[11px] text-slate-500">
                      يقوم العميل بسداد المتبقي حالياً نقداً أو إلكترونياً
                    </div>
                  </div>
                </label>

                {/* Option 2: Deduct from deposit if deposit > 0 */}
                {Number(selectedRentalForReturn?.deposit || 0) > 0 && (() => {
                  const availDep = Math.max(0, Number(selectedRentalForReturn.deposit || 0) - Number(fineAmount || 0));
                  const isDepZero = availDep <= 0;
                  return (
                    <label
                      className={`flex items-start gap-2.5 p-2.5 rounded-xl border transition-all ${
                        isDepZero
                          ? 'opacity-50 cursor-not-allowed border-slate-200 bg-slate-50'
                          : returnSettlementAction === 'deduct_deposit'
                          ? 'bg-white border-indigo-600 shadow-sm cursor-pointer'
                          : 'border-amber-200 hover:bg-white/60 cursor-pointer'
                      }`}
                    >
                      <input
                        type="radio"
                        name="return_settlement_action"
                        value="deduct_deposit"
                        disabled={isDepZero}
                        checked={returnSettlementAction === 'deduct_deposit'}
                        onChange={() => setReturnSettlementAction('deduct_deposit')}
                        className="mt-0.5 text-indigo-600 focus:ring-indigo-500"
                      />
                      <div className="flex-1">
                        <div className="text-xs font-bold text-slate-900">
                          خصم المتبقي من التأمين المحتجز
                        </div>
                        <div className="text-[11px] text-slate-500">
                          {isDepZero
                            ? 'لا يتوفر مبلغ تأمين متاح للخصم (تم استهلاك التأمين في الغرامات)'
                            : `خصم حتى ${Math.min(availDep, Number(selectedRentalForReturn.remaining || 0)).toLocaleString()} ج.م من التأمين وتصفية الحساب`}
                        </div>
                      </div>
                    </label>
                  );
                })()}

                {/* Option 3: Record as debt */}
                <label
                  className={`flex items-start gap-2.5 p-2.5 rounded-xl border cursor-pointer transition-all ${
                    returnSettlementAction === 'debt'
                      ? 'bg-white border-rose-500 shadow-sm'
                      : 'border-amber-200 hover:bg-white/60'
                  }`}
                >
                  <input
                    type="radio"
                    name="return_settlement_action"
                    value="debt"
                    checked={returnSettlementAction === 'debt'}
                    onChange={() => setReturnSettlementAction('debt')}
                    className="mt-0.5 text-rose-600 focus:ring-rose-500"
                  />
                  <div className="flex-1">
                    <div className="text-xs font-bold text-slate-900">
                      تسجيل المبلغ كدين خالص على العميل (آجل)
                    </div>
                    <div className="text-[11px] text-rose-600 font-medium">
                      إرجاع البدلة مع تثبيت دين قدره{' '}
                      {Number(selectedRentalForReturn.remaining).toLocaleString()} ج.م على العميل
                      (تظهر كمرتجع عليه متبقي)
                    </div>
                  </div>
                </label>
              </div>

              {/* If collect selected: show amount and payment method */}
              {returnSettlementAction === 'collect' && (
                <div className="grid grid-cols-2 gap-2 pt-2 border-t border-amber-200/80">
                  <div>
                    <label className="text-[11px] font-bold text-slate-700 block mb-1">
                      المبلغ المحصل (ج.م) *
                    </label>
                    <input
                      type="number"
                      required
                      value={returnPaidAmount}
                      onChange={(e) => setReturnPaidAmount(e.target.value)}
                      className="w-full bg-white border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs font-bold text-slate-900 outline-none focus:border-indigo-600"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] font-bold text-slate-700 block mb-1">
                      طريقة الدفع
                    </label>
                    <select
                      value={returnPaymentMethod}
                      onChange={(e) => setReturnPaymentMethod(e.target.value)}
                      className="w-full bg-white border border-slate-300 rounded-lg px-2 py-1.5 text-xs font-bold text-slate-900 outline-none focus:border-indigo-600"
                    >
                      <option value="cash">نقدي (كاش)</option>
                      <option value="bank_transfer">انستاباي / تحويل بنكي</option>
                      <option value="card">بطاقة (فيزا)</option>
                      <option value="wallet">فودافون كاش</option>
                    </select>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-600 flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-600" />
              <span>قيمة الإيجار مسددة بالكامل (لا يوجد متبقي على العميل).</span>
            </div>
          )}

          {/* Settlement Summary Calculations */}
          {(() => {
            const dep = Number(selectedRentalForReturn?.deposit || 0);
            const fine = Number(fineAmount || 0);
            const rem = Number(selectedRentalForReturn?.remaining || 0);

            let netRefund = Math.max(0, dep - fine);
            let finalRemaining = rem;

            if (rem > 0) {
              if (returnSettlementAction === 'deduct_deposit') {
                const avail = Math.max(0, dep - fine);
                const deduct = Math.min(avail, rem);
                netRefund = Math.max(0, avail - deduct);
                finalRemaining = Math.max(0, rem - deduct);
              } else if (returnSettlementAction === 'collect') {
                const paid = Number(returnPaidAmount || 0);
                finalRemaining = Math.max(0, rem - paid);
              }
            }

            return (
              <div className="space-y-2 p-3 bg-slate-100 rounded-xl text-xs font-bold">
                <div className="flex justify-between text-emerald-800">
                  <span>المبلغ المسترد للعميل من التأمين:</span>
                  <span className="font-black text-sm">{netRefund.toLocaleString()} ج.م</span>
                </div>
                {finalRemaining > 0 ? (
                  <div className="flex justify-between text-rose-600 pt-1 border-t border-slate-200">
                    <span>المتبقي المسجل على العميل:</span>
                    <span className="font-black text-sm">
                      {finalRemaining.toLocaleString()} ج.م (دين مؤجل)
                    </span>
                  </div>
                ) : (
                  <div className="flex justify-between text-emerald-700 pt-1 border-t border-slate-200">
                    <span>حالة الحساب بعد الإرجاع:</span>
                    <span className="font-black">خالص بالكامل (تم الإرجاع خالص) ✅</span>
                  </div>
                )}
              </div>
            );
          })()}

          {/* Notes */}
          <div>
            <label className="text-xs font-bold text-slate-700 block mb-1">
              ملاحظات تسوية الإرجاع (اختياري)
            </label>
            <input
              type="text"
              value={returnNotes}
              onChange={(e) => setReturnNotes(e.target.value)}
              placeholder="أي ملاحظات خاصة بالتسوية أو الاستلام..."
              className="w-full bg-white border border-slate-200 rounded-xl px-3 py-2 text-xs font-bold outline-none focus:border-indigo-600"
            />
          </div>

          <div className="flex items-center gap-3 pt-3 border-t border-slate-100">
            {(() => {
              const dep = Number(selectedRentalForReturn?.deposit || 0);
              const fine = Number(fineAmount || 0);
              const rem = Number(selectedRentalForReturn?.remaining || 0);
              let finalRemaining = rem;
              if (rem > 0) {
                if (returnSettlementAction === 'deduct_deposit') {
                  const avail = Math.max(0, dep - fine);
                  const deduct = Math.min(avail, rem);
                  finalRemaining = Math.max(0, rem - deduct);
                } else if (returnSettlementAction === 'collect') {
                  const paid = Number(returnPaidAmount || 0);
                  finalRemaining = Math.max(0, rem - paid);
                }
              }
              const hasDebt = finalRemaining > 0;
              return (
                <Button
                  type="submit"
                  variant="primary"
                  size="lg"
                  isLoading={returnSubmitting}
                  className={`flex-1 font-black ${
                    hasDebt
                      ? '!bg-amber-600 hover:!bg-amber-700 text-white'
                      : '!bg-emerald-600 hover:!bg-emerald-700 text-white'
                  }`}
                >
                  {hasDebt
                    ? 'تأكيد الاسترجاع وتسجيل المتبقي كدين'
                    : 'تأكيد الاسترجاع وتسوية الحساب (خالص) ✅'}
                </Button>
              );
            })()}
            <Button
              type="button"
              variant="outline"
              size="lg"
              onClick={() => setShowReturnModal(false)}
            >
              إلغاء
            </Button>
          </div>
        </form>
      </Modal>

      {/* ADD ITEMS & ACCESSORIES MODAL */}
      <Modal
        isOpen={showAddItemsModal}
        onClose={() => setShowAddItemsModal(false)}
        title="إضافة قطع وملحقات للحجز ✨"
        subtitle={`عقد رقم #${selectedRentalForAddItems?.id} - العميل: ${selectedRentalForAddItems?.customer_name}`}
        maxWidth="max-w-lg"
      >
        <form onSubmit={handleAddItemsSubmit} className="space-y-4">
          <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl text-xs space-y-1">
            <div className="font-bold text-slate-800">الصنف الأساسي: {selectedRentalForAddItems?.inventory_name || selectedRentalForAddItems?.suit_name || 'بدلة تأجير'}</div>
            <div className="flex justify-between text-slate-600">
              <span>الإجمالي الحالي: <b className="text-slate-900">{Number(selectedRentalForAddItems?.total_price || 0).toLocaleString()} ج.م</b></span>
              <span>المتبقي: <b className="text-rose-600">{Number(selectedRentalForAddItems?.remaining || 0).toLocaleString()} ج.م</b></span>
            </div>
          </div>

          {/* Quick presets */}
          <div className="space-y-2">
            <label className="text-xs font-bold text-slate-700 flex items-center gap-1">
              <Shirt className="w-4 h-4 text-indigo-600" />
              <span>إضافة ملحق سريع:</span>
            </label>
            <div className="flex flex-wrap gap-1.5">
              {[
                { name: 'قميص أبيض كلاسيك', category: 'قميص', price: 150 },
                { name: 'قميص أسود كلاسيك', category: 'قميص', price: 150 },
                { name: 'بيبيون ستان أسود', category: 'بيبيون', price: 50 },
                { name: 'كرافتة ستان كلاسيك', category: 'كرافت', price: 75 },
                { name: 'حذاء كلاسيك أسود', category: 'حذاء', price: 200 },
                { name: 'صدرية بدلة كلاسيك', category: 'صدرية', price: 150 },
                { name: 'منديل جيب ستان', category: 'إكسسوار', price: 30 },
              ].map((acc, idx) => (
                <button
                  key={idx}
                  type="button"
                  onClick={() => {
                    setExtraItemsToAdd((prev) => [
                      ...prev,
                      { id: `acc_${Date.now()}_${idx}`, name: acc.name, category: acc.category, price: acc.price, is_custom: true }
                    ]);
                  }}
                  className="px-2.5 py-1 rounded-lg bg-white border border-slate-200 hover:border-indigo-400 hover:bg-indigo-50 text-[11px] font-bold text-slate-700 transition-all flex items-center gap-1 shadow-2xs"
                >
                  <Plus className="w-3 h-3 text-indigo-600" />
                  <span>{acc.name}</span>
                  <span className="text-slate-400 font-normal">({acc.price} ج.م)</span>
                </button>
              ))}
            </div>
          </div>

          {/* Custom Accessory Input */}
          <div className="p-3 bg-indigo-50/50 border border-indigo-100 rounded-xl space-y-2">
            <label className="text-xs font-bold text-indigo-900">أو إضافة ملحق مخصص:</label>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <input
                type="text"
                value={extraCustomName}
                onChange={(e) => setExtraCustomName(e.target.value)}
                placeholder="اسم الملحق (مثال: بروش)..."
                className="col-span-1 sm:col-span-1.5 border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs font-bold outline-none focus:border-indigo-600 bg-white"
              />
              <select
                value={extraCustomCategory}
                onChange={(e) => setExtraCustomCategory(e.target.value)}
                className="border border-slate-200 rounded-lg px-2 py-1.5 text-xs font-bold outline-none focus:border-indigo-600 bg-white"
              >
                <option value="قميص">قميص</option>
                <option value="بيبيون">بيبيون</option>
                <option value="كرافت">كرافت</option>
                <option value="حذاء">حذاء</option>
                <option value="صدرية">صدرية</option>
                <option value="إكسسوار">إكسسوار</option>
                <option value="أخرى">أخرى</option>
              </select>
              <input
                type="number"
                value={extraCustomPrice}
                onChange={(e) => setExtraCustomPrice(e.target.value)}
                placeholder="السعر (ج.م)..."
                className="border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs font-bold outline-none focus:border-indigo-600 bg-white"
              />
            </div>
          </div>

          {/* Currently Added Extra Items */}
          {extraItemsToAdd.length > 0 && (
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700">الملحقات المختارة للإضافة:</label>
              <div className="space-y-1 max-h-32 overflow-y-auto">
                {extraItemsToAdd.map((it, idx) => (
                  <div key={idx} className="flex items-center justify-between p-2 bg-slate-50 border border-slate-200 rounded-lg text-xs">
                    <span className="font-bold text-slate-800">{it.name} ({it.category})</span>
                    <div className="flex items-center gap-2">
                      <span className="font-bold text-indigo-700">{it.price} ج.م</span>
                      <button
                        type="button"
                        onClick={() => setExtraItemsToAdd((prev) => prev.filter((_, i) => i !== idx))}
                        className="text-rose-600 hover:text-rose-800 font-bold"
                      >
                        ✕
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <Input
            label="ملاحظات حول الإضافة (اختياري)"
            value={extraNotes}
            onChange={(e) => setExtraNotes(e.target.value)}
            placeholder="ملاحظات حول القطع المضافة..."
          />

          <div className="flex items-center gap-2 pt-3 border-t border-slate-100">
            <Button
              type="submit"
              variant="primary"
              size="lg"
              isLoading={extraSubmitting}
              className="flex-1 !rounded-2xl !bg-indigo-600 hover:!bg-indigo-700 font-black text-white"
            >
              تأكيد إضافة القطع وتحديث الحجز
            </Button>
            <Button
              type="button"
              variant="outline"
              size="lg"
              onClick={() => setShowAddItemsModal(false)}
            >
              إلغاء
            </Button>
          </div>
        </form>
      </Modal>

      {/* SETTLE PAYMENT MODAL (سداد المتبقي) */}
      <Modal
        isOpen={showSettlePaymentModal}
        onClose={() => setShowSettlePaymentModal(false)}
        title="سداد المبلغ المتبقي على العميل 💰"
        subtitle={`حجز رقم #${selectedRentalForPayment?.id || ''} - العميل: ${selectedRentalForPayment?.customer_name || ''}`}
        maxWidth="max-w-md"
      >
        <form onSubmit={handleSettlePaymentSubmit} className="space-y-4">
          <div className="p-4 rounded-2xl bg-amber-50 border border-amber-200 text-xs space-y-2">
            <div className="flex justify-between font-bold text-slate-700">
              <span>القطعة:</span>
              <span>{selectedRentalForPayment?.inventory_name || 'قطعة تأجير'}</span>
            </div>
            <div className="flex justify-between font-bold text-slate-700">
              <span>إجمالي قيمة الحجز:</span>
              <span className="font-mono">
                {Number(selectedRentalForPayment?.total_price || 0).toLocaleString()} ج.م
              </span>
            </div>
            <div className="flex justify-between font-bold text-rose-600 pt-1 border-t border-amber-200">
              <span>المبلغ المتبقي المطلوب سداده:</span>
              <span className="text-sm font-black">
                {Number(selectedRentalForPayment?.remaining || 0).toLocaleString()} ج.م
              </span>
            </div>
          </div>

          <Input
            label="المبلغ المدفوع حالياً (ج.م) *"
            type="number"
            required
            value={paymentSettleAmount}
            onChange={(e) => setPaymentSettleAmount(e.target.value)}
            helperText={`الحد الأقصى للسداد: ${Number(selectedRentalForPayment?.remaining || 0).toLocaleString()} ج.م`}
          />

          <div className="space-y-1.5">
            <label className="text-xs font-bold text-slate-700">طريقة الدفع</label>
            <select
              value={paymentSettleMethod}
              onChange={(e) => setPaymentSettleMethod(e.target.value)}
              className="w-full bg-white border-2 border-slate-200 rounded-xl px-3 py-2 text-xs font-bold outline-none focus:border-indigo-600"
            >
              <option value="cash">نقدي (كاش)</option>
              <option value="bank_transfer">انستاباي / تحويل بنكي</option>
              <option value="card">بطاقة (فيزا)</option>
              <option value="wallet">فودافون كاش</option>
              <option value="customer_credit">رصيد محفظة العميل</option>
            </select>
          </div>

          <div>
            <label className="text-xs font-bold text-slate-700 block mb-1">
              ملاحظات السداد (اختياري)
            </label>
            <input
              type="text"
              value={paymentSettleNotes}
              onChange={(e) => setPaymentSettleNotes(e.target.value)}
              placeholder="رقم العملية أو ملاحظات خاصة..."
              className="w-full bg-white border border-slate-200 rounded-xl px-3 py-2 text-xs font-bold outline-none focus:border-indigo-600"
            />
          </div>

          <div className="flex items-center gap-3 pt-3 border-t border-slate-100">
            <Button
              type="submit"
              variant="primary"
              size="lg"
              isLoading={paymentSettleSubmitting}
              className="flex-1 !bg-emerald-600 hover:!bg-emerald-700 font-black text-white"
            >
              تأكيد سداد المبلغ وتحديث الحساب
            </Button>
            <Button
              type="button"
              variant="outline"
              size="lg"
              onClick={() => setShowSettlePaymentModal(false)}
            >
              إلغاء
            </Button>
          </div>
        </form>
      </Modal>

      {/* THERMAL RENTAL RECEIPT MODAL */}
      <Modal
        isOpen={showReceiptModal}
        onClose={() => setShowReceiptModal(false)}
        maxWidth="max-w-sm"
        hideHeader={true}
        plain={true}
        bodyClassName="p-2 sm:p-4 flex justify-center overflow-visible"
      >
        {selectedReceiptRental && (
          <ThermalReceipt
            id="printable-rental-receipt"
            type="rental"
            branchId={selectedReceiptRental.branch_id || activeBranchId}
            branchLogo={branches.find((b) => b.id?.toString() === (selectedReceiptRental.branch_id || activeBranchId)?.toString())?.logo_url}
            title="إيصال حجز وتأجير"
            orderNumber={`RNT-${selectedReceiptRental.branch_invoice_number || selectedReceiptRental.id}`}
            date={selectedReceiptRental.booking_date || selectedReceiptRental.created_at || new Date()}
            customerName={selectedReceiptRental.customer_name}
            customerPhone={selectedReceiptRental.customer_phone}
            sellerName={selectedReceiptRental.seller_name || 'مسؤول التأجير'}
            paymentMethod={selectedReceiptRental.payment_method || 'cash'}
            paymentSplits={selectedReceiptRental.payment_splits}
            cashAmount={Number(selectedReceiptRental.cash_amount || 0)}
            cardAmount={Number(selectedReceiptRental.card_amount || 0)}
            walletAmount={Number(selectedReceiptRental.wallet_amount || 0)}
            bankTransferAmount={Number(selectedReceiptRental.bank_transfer_amount || 0)}
            customerCreditAmount={Number(selectedReceiptRental.customer_credit_amount || 0)}
            walletOverpaymentAmount={Number(selectedReceiptRental.wallet_overpayment_amount || 0)}
            branchName={branches.find((b) => b.id?.toString() === (selectedReceiptRental.branch_id || activeBranchId)?.toString())?.name || 'الفرع الرئيسي'}
            storePhone={branches.find((b) => b.id?.toString() === (selectedReceiptRental.branch_id || activeBranchId)?.toString())?.phone || ''}
            storeAddress={branches.find((b) => b.id?.toString() === (selectedReceiptRental.branch_id || activeBranchId)?.toString())?.location || ''}
            items={
              Array.isArray(selectedReceiptRental.items) && selectedReceiptRental.items.length > 0
                ? selectedReceiptRental.items.map((it) => ({
                    name: `${it.item_type && it.item_type !== 'suit' ? `[${it.item_type}] ` : ''}${it.name || it.product_name || 'قطعة تأجير'}`,
                    category: it.category || it.product_category || '',
                    color: it.color || '',
                    size: it.size || it.size_cut || '',
                    quantity: 1,
                    price: Number(it.price || it.rental_price || 0),
                  }))
                : [
                    {
                      name: selectedReceiptRental.inventory_name || 'قطعة تأجير',
                      category: selectedReceiptRental.inventory_category || '',
                      color: selectedReceiptRental.inventory_color || '',
                      size: selectedReceiptRental.inventory_size || '',
                      quantity: 1,
                      price: Number(selectedReceiptRental.total_price || 0),
                    },
                  ]
            }
            subtotal={Number(selectedReceiptRental.total_price || 0)}
            deposit={Number(selectedReceiptRental.deposit || 0)}
            totalAmount={Number(selectedReceiptRental.total_price || 0)}
            paidAmount={Number(selectedReceiptRental.paid_amount || 0)}
            remainingAmount={Number(selectedReceiptRental.remaining || 0)}
            pickupDate={selectedReceiptRental.pickup_date}
            returnDate={selectedReceiptRental.return_date}
            footerMessage={
              branches.find((b) => b.id?.toString() === (selectedReceiptRental.branch_id || activeBranchId)?.toString())?.rental_footer ||
              rentalSettings.rental_footer ||
              'يرجى إحضار هذا الإيصال عند الاستلام والتسليم • شكراً لثقتكم بنا'
            }
            onPrint={() => printElement('printable-rental-receipt', `إيصال حجز تأجير #${selectedReceiptRental.branch_invoice_number || selectedReceiptRental.id}`)}
            onClose={() => setShowReceiptModal(false)}
          />
        )}
      </Modal>

      {/* STATUS CHANGE MODAL */}
      <Modal
        isOpen={showStatusModal}
        onClose={() => setShowStatusModal(false)}
        title="تغيير وتعديل حالة الحجز 🔄"
        subtitle={
          selectedRentalForStatus
            ? `حجز رقم #${selectedRentalForStatus.branch_invoice_number || selectedRentalForStatus.id} - العميل: ${selectedRentalForStatus.customer_name}`
            : ''
        }
        maxWidth="max-w-md"
      >
        <form onSubmit={handleUpdateStatus} className="space-y-4">
          <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl space-y-2 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-slate-500 font-bold">الصنف / البدلة:</span>
              <span className="font-black text-slate-800">{selectedRentalForStatus?.inventory_name || 'بدلة تأجير'}</span>
            </div>
            {selectedRentalForStatus?.inventory_barcode && (
              <div className="flex items-center justify-between">
                <span className="text-slate-500 font-bold">باركود القطعة:</span>
                <span className="font-mono font-bold bg-white px-2 py-0.5 rounded border border-slate-200 text-indigo-700">
                  {selectedRentalForStatus.inventory_barcode}
                </span>
              </div>
            )}
            <div className="flex items-center justify-between">
              <span className="text-slate-500 font-bold">فترة الحجز:</span>
              <span className="font-mono text-slate-700 font-bold">
                {selectedRentalForStatus?.pickup_date} ⬅ {selectedRentalForStatus?.return_date}
              </span>
            </div>
            <div className="flex items-center justify-between pt-1 border-t border-slate-200">
              <span className="text-slate-500 font-bold">الحالة الحالية:</span>
              <Badge variant={STATUS_MAP[selectedRentalForStatus?.status]?.variant || 'default'} dot>
                {STATUS_MAP[selectedRentalForStatus?.status]?.label || selectedRentalForStatus?.status}
              </Badge>
            </div>
          </div>

          <div className="space-y-2">
            <label className="text-xs font-bold text-slate-800">اختر الحالة الجديدة:</label>
            <div className="grid grid-cols-2 gap-2">
              {[
                { id: 'booked', label: 'محجوزة', desc: 'في المحل (بانتظار التسليم)', color: 'border-amber-300 bg-amber-50/60 text-amber-900', active: 'ring-2 ring-amber-500 bg-amber-100/80 font-black' },
                { id: 'active', label: 'تم الاستلام', desc: 'خارج المحل (مع العميل)', color: 'border-blue-300 bg-blue-50/60 text-blue-900', active: 'ring-2 ring-blue-500 bg-blue-100/80 font-black' },
                { id: 'returned', label: 'تم الإرجاع (خالص)', desc: 'عادت للمحل وانتهى الحجز', color: 'border-emerald-300 bg-emerald-50/60 text-emerald-900', active: 'ring-2 ring-emerald-500 bg-emerald-100/80 font-black' },
                { id: 'cancelled', label: 'ملغي', desc: 'إلغاء الحجز وإعادة القطعة', color: 'border-rose-300 bg-rose-50/60 text-rose-900', active: 'ring-2 ring-rose-500 bg-rose-100/80 font-black' },
              ].map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setStatusNewValue(opt.id)}
                  className={`p-2.5 rounded-xl border text-right transition-all cursor-pointer ${
                    statusNewValue === opt.id ? opt.active : `${opt.color} opacity-70 hover:opacity-100`
                  }`}
                >
                  <div className="font-bold text-xs">{opt.label}</div>
                  <div className="text-[10px] text-slate-500 mt-0.5">{opt.desc}</div>
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="text-xs font-bold text-slate-700 block mb-1">
              ملاحظات تغيير الحالة (اختياري)
            </label>
            <input
              type="text"
              value={statusNotes}
              onChange={(e) => setStatusNotes(e.target.value)}
              placeholder="سبب التعديل أو أي تفاصيل..."
              className="w-full bg-white border border-slate-200 rounded-xl px-3 py-2 text-xs font-bold outline-none focus:border-indigo-600"
            />
          </div>

          <div className="p-2.5 bg-amber-50/80 border border-amber-200 rounded-xl text-[11px] text-amber-800 font-medium leading-relaxed">
            💡 ملاحظة: تحديث الحالة إلى "تم الاستلام" يسجل خروج القطعة من المخزون، وتحديثها إلى "محجوزة" أو "تم الإرجاع" أو "ملغي" يضمن تواجد القطعة في مخزون الفرع.
          </div>

          <div className="flex items-center gap-2 pt-2 border-t border-slate-100">
            <Button
              type="submit"
              variant="primary"
              size="lg"
              isLoading={statusSubmitting}
              className="flex-1 !rounded-2xl !bg-indigo-600 hover:!bg-indigo-700 font-black text-white"
            >
              حفظ وتأكيد الحالة
            </Button>
            <Button
              type="button"
              variant="outline"
              size="lg"
              onClick={() => setShowStatusModal(false)}
            >
              إلغاء
            </Button>
          </div>
        </form>
      </Modal>

      {/* SALE CONVERSION MODAL */}
      <Modal
        isOpen={showSaleConversionModal}
        onClose={() => setShowSaleConversionModal(false)}
        title="تحويل التأجير إلى بيع نهائي 🏷️"
        subtitle={`حجز رقم #${selectedRentalForSale?.branch_invoice_number || selectedRentalForSale?.id || ''} - العميل: ${selectedRentalForSale?.customer_name || ''}`}
        maxWidth="max-w-lg"
      >
        {(() => {
          const allModalItems = Array.isArray(selectedRentalForSale?.items) ? selectedRentalForSale.items : [];
          const invItems = allModalItems.filter((it) => it && !it.is_custom && (it.rental_id || it.id));
          const customList = Array.isArray(selectedRentalForSale?.custom_items)
            ? selectedRentalForSale.custom_items
            : allModalItems.filter((it) => it && it.is_custom);
          const effectiveInvItems = invItems.length > 0
            ? invItems
            : (selectedRentalForSale ? [{
                rental_id: selectedRentalForSale.id,
                name: selectedRentalForSale.inventory_name || 'قطعة تأجير',
                size: selectedRentalForSale.inventory_size || '',
                color: selectedRentalForSale.inventory_color || '',
                barcode: selectedRentalForSale.inventory_barcode || '',
              }] : []);

          const totalSelectableCount = effectiveInvItems.length + customList.length;
          const selectedCount = saleSelectedRentalIds.length + saleSelectedCustomIndices.length;
          const isPartialSale = selectedCount > 0 && selectedCount < totalSelectableCount;
          const allSelected = selectedCount === totalSelectableCount && totalSelectableCount > 0;

          const numericPrice = Math.max(0, Number(salePrice || 0));
          const alreadyPaid = Math.max(0, Number(selectedRentalForSale?.paid_amount ?? selectedRentalForSale?.deposit ?? 0));
          const maxDeduct = Math.min(numericPrice, alreadyPaid);
          const deductedNow = Math.min(maxDeduct, Math.max(0, Number(saleDeductPaid || 0)));
          const netAmountDue = Math.max(0, Number((numericPrice - deductedNow).toFixed(2)));
          const effectivePaidNow = salePayMode === 'full' && !salePaidNowManual
            ? netAmountDue
            : Math.min(netAmountDue, Math.max(0, Number(salePaidNow === '' ? 0 : salePaidNow)));
          const remainingAfterSale = Math.max(0, Number((netAmountDue - effectivePaidNow).toFixed(2)));

          const rebalanceSplits = (targetAmount) => {
            const half = Math.round(targetAmount / 2);
            setSalePaymentSplits((prev) => [
              { method: prev[0]?.method || 'cash', amount: half > 0 ? String(half) : '' },
              { method: prev[1]?.method || 'bank_transfer', amount: targetAmount - half > 0 ? String(targetAmount - half) : '' },
            ]);
          };

          const recalcProportionalRemaining = (nextInvIds, nextCustomIdxs) => {
            const origTotal = Number(selectedRentalForSale?.total_price || 0);
            const remCount = (effectiveInvItems.length - nextInvIds.length) + (customList.length - nextCustomIdxs.length);
            const nextRemTotal = totalSelectableCount > 0
              ? Math.round(origTotal * (remCount / totalSelectableCount))
              : 0;
            setSaleRemainingRentalTotal(String(Math.max(0, nextRemTotal)));
            let nextDeduct = deductedNow;
            if (!saleDeductManualOverride) {
              const nextIsPartial = remCount > 0;
              nextDeduct = nextIsPartial ? 0 : Math.min(numericPrice, alreadyPaid);
              setSaleDeductPaid(String(nextDeduct));
            }
            const nextNet = Math.max(0, Number((numericPrice - nextDeduct).toFixed(2)));
            if (salePayMode === 'full' && !salePaidNowManual) {
              setSalePaidNow(String(nextNet));
              if (saleIsSplitPayment) rebalanceSplits(nextNet);
            } else if (Number(salePaidNow || 0) > nextNet) {
              setSalePaidNow(String(nextNet));
              if (saleIsSplitPayment) rebalanceSplits(nextNet);
            }
          };

          const toggleAllItems = () => {
            if (allSelected) {
              setSaleSelectedRentalIds([]);
              setSaleSelectedCustomIndices([]);
              recalcProportionalRemaining([], []);
            } else {
              const allIds = effectiveInvItems.map((it) => Number(it.rental_id || it.id));
              const allCIdxs = customList.map((_, i) => i);
              setSaleSelectedRentalIds(allIds);
              setSaleSelectedCustomIndices(allCIdxs);
              recalcProportionalRemaining(allIds, allCIdxs);
            }
          };

          const toggleInvItem = (rId) => {
            const numId = Number(rId);
            const next = saleSelectedRentalIds.includes(numId)
              ? saleSelectedRentalIds.filter((x) => x !== numId)
              : [...saleSelectedRentalIds, numId];
            setSaleSelectedRentalIds(next);
            recalcProportionalRemaining(next, saleSelectedCustomIndices);
          };

          const toggleCustomItem = (cIdx) => {
            const next = saleSelectedCustomIndices.includes(cIdx)
              ? saleSelectedCustomIndices.filter((x) => x !== cIdx)
              : [...saleSelectedCustomIndices, cIdx];
            setSaleSelectedCustomIndices(next);
            recalcProportionalRemaining(saleSelectedRentalIds, next);
          };

          return (
            <form onSubmit={handleSaleConversionSubmit} className="space-y-4">
              {/* Items Selection Checklist */}
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-800">
                    اختر القطع المراد بيعها ({selectedCount} من {totalSelectableCount}):
                  </span>
                  {totalSelectableCount > 1 && (
                    <button
                      type="button"
                      onClick={toggleAllItems}
                      className="text-[11px] font-black text-indigo-600 hover:text-indigo-800 underline cursor-pointer"
                    >
                      {allSelected ? 'إلغاء تحديد الكل' : 'تحديد الكل'}
                    </button>
                  )}
                </div>

                {isPartialSale && (
                  <div className="px-2.5 py-1.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-[11px] font-bold">
                    تحويل جزئي: القطع غير المحددة ستبقى كما هي في فاتورة التأجير
                  </div>
                )}

                <ul className="space-y-1.5 max-h-48 overflow-y-auto pr-0.5 text-slate-700">
                  {effectiveInvItems.map((it, idx) => {
                    const rId = Number(it.rental_id || it.id);
                    const checked = saleSelectedRentalIds.includes(rId);
                    return (
                      <li key={`inv-${rId}-${idx}`}>
                        <label
                          className={`flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border cursor-pointer transition-colors ${
                            checked
                              ? 'bg-purple-50/70 border-purple-300 text-purple-950'
                              : 'bg-white border-slate-200 text-slate-500 hover:bg-slate-100/60'
                          }`}
                        >
                          <div className="flex items-center gap-2">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleInvItem(rId)}
                              className="w-4 h-4 accent-purple-600 rounded cursor-pointer"
                            />
                            <span>{it.name || it.product_name || 'قطعة تأجير'}</span>
                          </div>
                          <span className="text-[11px] text-slate-500">
                            {[it.size || it.size_cut, it.color, it.barcode].filter(Boolean).join(' • ')}
                          </span>
                        </label>
                      </li>
                    );
                  })}
                  {customList.map((ci, cIdx) => {
                    const checked = saleSelectedCustomIndices.includes(cIdx);
                    return (
                      <li key={`cust-${cIdx}`}>
                        <label
                          className={`flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border cursor-pointer transition-colors ${
                            checked
                              ? 'bg-purple-50/70 border-purple-300 text-purple-950'
                              : 'bg-white border-slate-200 text-slate-500 hover:bg-slate-100/60'
                          }`}
                        >
                          <div className="flex items-center gap-2">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleCustomItem(cIdx)}
                              className="w-4 h-4 accent-purple-600 rounded cursor-pointer"
                            />
                            <span>{ci.name || ci.product_name || 'ملحق إضافي'}</span>
                            <span className="px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-700 text-[10px]">ملحق</span>
                          </div>
                          <span className="text-[11px] text-slate-500">
                            {Number(ci.price || 0).toLocaleString()} ج.م
                          </span>
                        </label>
                      </li>
                    );
                  })}
                </ul>

                <div className="flex items-center justify-between text-slate-500 pt-1.5 border-t border-slate-200/70">
                  <span>قيمة التأجير الأصلية: {Number(selectedRentalForSale?.total_price || 0).toLocaleString()} ج.م</span>
                  <span>المدفوع مسبقاً: {alreadyPaid.toLocaleString()} ج.م</span>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Input
                  label="سعر البيع الإجمالي للقطع المختارة (ج.م) *"
                  type="number"
                  min="1"
                  step="any"
                  required
                  value={salePrice}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setSalePrice(nextVal);
                    const nextPriceNum = Math.max(0, Number(nextVal || 0));
                    const nextMaxDeduct = Math.min(nextPriceNum, alreadyPaid);
                    const nextDeduct = !saleDeductManualOverride
                      ? (isPartialSale ? 0 : nextMaxDeduct)
                      : Math.min(nextMaxDeduct, Math.max(0, Number(saleDeductPaid || 0)));
                    if (!saleDeductManualOverride) {
                      setSaleDeductPaid(String(nextDeduct));
                    }
                    const nextNet = Math.max(0, Number((nextPriceNum - nextDeduct).toFixed(2)));
                    const nextPaidNow = (salePayMode === 'full' && !salePaidNowManual)
                      ? nextNet
                      : Math.min(nextNet, Math.max(0, Number(salePaidNow === '' ? 0 : salePaidNow)));
                    setSalePaidNow(String(nextPaidNow));
                    if (saleIsSplitPayment) {
                      rebalanceSplits(nextPaidNow);
                    }
                  }}
                />

                <Input
                  label={`خصم من المدفوع مسبقاً (الحد: ${maxDeduct.toLocaleString()} ج.م)`}
                  type="number"
                  min="0"
                  max={maxDeduct}
                  step="any"
                  value={saleDeductPaid}
                  onChange={(e) => {
                    setSaleDeductManualOverride(true);
                    const nextVal = e.target.value;
                    setSaleDeductPaid(nextVal);
                    const dNum = Math.min(maxDeduct, Math.max(0, Number(nextVal || 0)));
                    const nextNet = Math.max(0, Number((numericPrice - dNum).toFixed(2)));
                    const nextPaidNow = (salePayMode === 'full' && !salePaidNowManual)
                      ? nextNet
                      : Math.min(nextNet, Math.max(0, Number(salePaidNow === '' ? 0 : salePaidNow)));
                    setSalePaidNow(String(nextPaidNow));
                    if (saleIsSplitPayment) {
                      rebalanceSplits(nextPaidNow);
                    }
                  }}
                />
              </div>

              {isPartialSale && (
                <Input
                  label="قيمة الإيجار للقطع المتبقية (غير المباعة) ج.م"
                  type="number"
                  min="0"
                  step="any"
                  value={saleRemainingRentalTotal}
                  onChange={(e) => setSaleRemainingRentalTotal(e.target.value)}
                />
              )}

              {/* Payment Timing Toggle & Paid Now Input */}
              {netAmountDue > 0 && (
                <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-2.5">
                  <div className="grid grid-cols-2 gap-1.5 bg-white p-1 rounded-xl border border-slate-200">
                    <button
                      type="button"
                      onClick={() => {
                        setSalePayMode('full');
                        setSalePaidNowManual(false);
                        setSalePaidNow(String(netAmountDue));
                        if (saleIsSplitPayment) rebalanceSplits(netAmountDue);
                      }}
                      className={`py-1.5 px-2 rounded-lg text-[11px] font-black transition-all cursor-pointer ${
                        salePayMode === 'full' && remainingAfterSale <= 0
                          ? 'bg-emerald-600 text-white shadow-xs'
                          : 'text-slate-600 hover:bg-slate-100'
                      }`}
                    >
                      استلام فوري وسداد كامل
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setSalePayMode('partial');
                        setSalePaidNowManual(true);
                        if (Number(salePaidNow || 0) >= netAmountDue) {
                          setSalePaidNow('0');
                          if (saleIsSplitPayment) rebalanceSplits(0);
                        }
                      }}
                      className={`py-1.5 px-2 rounded-lg text-[11px] font-black transition-all cursor-pointer ${
                        salePayMode === 'partial' || remainingAfterSale > 0
                          ? 'bg-amber-500 text-white shadow-xs'
                          : 'text-slate-600 hover:bg-slate-100'
                      }`}
                    >
                      دفع جزء والباقي عند الاستلام
                    </button>
                  </div>

                  <Input
                    label={`المبلغ المدفوع الآن (ج.م) — من 0 إلى ${netAmountDue.toLocaleString()} ج.م`}
                    type="number"
                    min="0"
                    max={netAmountDue}
                    step="any"
                    value={salePayMode === 'full' && !salePaidNowManual ? String(netAmountDue) : salePaidNow}
                    onChange={(e) => {
                      const val = e.target.value;
                      setSalePaidNowManual(true);
                      setSalePaidNow(val);
                      const numVal = Math.min(netAmountDue, Math.max(0, Number(val === '' ? 0 : val)));
                      setSalePayMode(numVal < netAmountDue ? 'partial' : 'full');
                      if (saleIsSplitPayment) rebalanceSplits(numVal);
                    }}
                  />
                  {remainingAfterSale > 0 && (
                    <div className="text-[11px] font-bold text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">
                      سيتم تسجيل الفاتورة برقم{' '}
                      <span className="font-mono font-black" dir="ltr">
                        RENT#{selectedRentalForSale?.branch_invoice_number || selectedRentalForSale?.id}
                      </span>{' '}
                      ويمكن تحصيل المتبقي لاحقاً من جدول الإيجارات أو فواتير الآجل في الكاشير.
                    </div>
                  )}
                </div>
              )}

              {/* Live Summary Box */}
              <div className="p-3 rounded-xl bg-emerald-50/70 border border-emerald-200 text-xs space-y-1">
                <div className="flex items-center justify-between text-slate-600 font-bold">
                  <span>إجمالي سعر البيع:</span>
                  <span>{numericPrice.toLocaleString()} ج.م</span>
                </div>
                <div className="flex items-center justify-between text-slate-600 font-bold">
                  <span>مخصوم من مدفوعات الإيجار السابقة:</span>
                  <span>- {deductedNow.toLocaleString()} ج.م</span>
                </div>
                <div className="flex items-center justify-between text-slate-800 font-bold pt-1 border-t border-emerald-200/80">
                  <span>الصافي المطلوب:</span>
                  <span>{netAmountDue.toLocaleString()} ج.م</span>
                </div>
                <div className="flex items-center justify-between text-emerald-800 font-black text-sm">
                  <span>المدفوع الآن (بالخزينة):</span>
                  <span>{effectivePaidNow.toLocaleString()} ج.م</span>
                </div>
                <div className={`flex items-center justify-between font-black text-sm pt-1 border-t border-emerald-200/80 ${remainingAfterSale > 0 ? 'text-rose-700' : 'text-emerald-700'}`}>
                  <span>المتبقي على العميل:</span>
                  <span>{remainingAfterSale > 0 ? `${remainingAfterSale.toLocaleString()} ج.م` : '0 ج.م (خالص)'}</span>
                </div>
              </div>

              {/* Payment Method + Split Payment */}
              {effectivePaidNow > 0 && (
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between">
                    <label className="text-xs font-bold text-slate-700">طريقة الدفع للمبلغ المدفوع الآن</label>
                    <button
                      type="button"
                      onClick={() => {
                        const next = !saleIsSplitPayment;
                        setSaleIsSplitPayment(next);
                        if (next) {
                          rebalanceSplits(effectivePaidNow);
                        }
                      }}
                      className={`px-2.5 py-1 rounded-lg font-bold text-[11px] transition-all flex items-center gap-1 cursor-pointer ${
                        saleIsSplitPayment
                          ? 'bg-purple-600 text-white shadow-xs'
                          : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                      }`}
                    >
                      <ArrowRightLeft className="w-3 h-3" />
                      <span>{saleIsSplitPayment ? 'دفع مقسم مفعل ✓' : 'دفع مقسم (أكثر من طريقة)'}</span>
                    </button>
                  </div>

                  {!saleIsSplitPayment ? (
                    <select
                      value={salePaymentMethod}
                      onChange={(e) => setSalePaymentMethod(e.target.value)}
                      className="w-full bg-white border-2 border-slate-200 rounded-xl px-3 py-2 text-xs font-bold text-slate-800 outline-none focus:border-indigo-600"
                    >
                      <option value="cash">نقدي (كاش)</option>
                      <option value="bank_transfer">انستاباي / تحويل بنكي</option>
                      <option value="card">بطاقة (فيزا)</option>
                      <option value="wallet">فودافون كاش</option>
                      <option value="customer_credit">رصيد محفظة العميل</option>
                    </select>
                  ) : (
                    <div className="p-3 bg-purple-50/70 border border-purple-200 rounded-xl space-y-2">
                      <div className="flex items-center justify-between text-xs font-black text-purple-950">
                        <span>توزيع الدفع المقسم:</span>
                        <span className="font-mono text-[11px]">
                          المجموع: {salePaymentSplits.reduce((s, r) => s + (Number(r.amount) || 0), 0).toLocaleString()} / {effectivePaidNow.toLocaleString()} ج.م
                        </span>
                      </div>
                      {salePaymentSplits.map((row, rIdx) => (
                        <div key={rIdx} className="flex items-center gap-2">
                          <select
                            value={row.method}
                            onChange={(e) => {
                              const val = e.target.value;
                              setSalePaymentSplits((prev) => prev.map((x, idx) => (idx === rIdx ? { ...x, method: val } : x)));
                            }}
                            className="flex-1 bg-white border border-purple-200 rounded-lg px-2.5 py-1.5 text-xs font-bold text-slate-800 outline-none focus:border-purple-600"
                          >
                            <option value="cash">نقدي (كاش)</option>
                            <option value="bank_transfer">انستاباي / تحويل بنكي</option>
                            <option value="card">بطاقة (فيزا)</option>
                            <option value="wallet">فودافون كاش</option>
                            <option value="customer_credit">رصيد محفظة العميل</option>
                          </select>
                          <input
                            type="number"
                            min="0"
                            step="any"
                            placeholder="المبلغ"
                            value={row.amount}
                            onChange={(e) => {
                              const val = e.target.value;
                              setSalePaymentSplits((prev) => prev.map((x, idx) => (idx === rIdx ? { ...x, amount: val } : x)));
                            }}
                            className="w-28 bg-white border border-purple-200 rounded-lg px-2.5 py-1.5 text-xs font-bold text-slate-800 outline-none focus:border-purple-600"
                          />
                          {salePaymentSplits.length > 2 && (
                            <button
                              type="button"
                              onClick={() => setSalePaymentSplits((prev) => prev.filter((_, idx) => idx !== rIdx))}
                              className="p-1 text-rose-600 hover:bg-rose-50 rounded cursor-pointer"
                              title="حذف"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      ))}
                      <button
                        type="button"
                        onClick={() => setSalePaymentSplits((prev) => [...prev, { method: 'cash', amount: '' }])}
                        className="text-[11px] font-black text-purple-700 hover:text-purple-900 cursor-pointer"
                      >
                        + إضافة وسيلة دفع أخرى
                      </button>
                    </div>
                  )}
                </div>
              )}

              <div className="flex items-center gap-2 pt-3 border-t border-slate-100">
                <Button
                  type="submit"
                  variant="primary"
                  size="lg"
                  isLoading={saleConverting}
                  disabled={selectedCount === 0}
                  className="flex-1 !rounded-2xl !bg-purple-600 hover:!bg-purple-700 font-black text-white"
                >
                  {isPartialSale ? 'تأكيد بيع القطع المختارة' : 'تأكيد البيع النهائي'}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="lg"
                  onClick={() => setShowSaleConversionModal(false)}
                >
                  إلغاء
                </Button>
              </div>
            </form>
          );
        })()}
      </Modal>

      {/* SALE INVOICE RECEIPT MODAL */}
      <Modal
        isOpen={showSaleInvoiceModal}
        onClose={() => setShowSaleInvoiceModal(false)}
        maxWidth="max-w-sm"
        hideHeader={true}
        plain={true}
        bodyClassName="p-2 sm:p-4 flex justify-center overflow-visible"
      >
        {saleInvoiceData && (
          <ThermalReceipt
            id="printable-sale-receipt"
            type="rental-sale"
            branchId={saleInvoiceData.branch_id || activeBranchId}
            branchLogo={branches.find((b) => b.id?.toString() === (saleInvoiceData.branch_id || activeBranchId)?.toString())?.logo_url}
            title="فاتورة بيع (تحويل تأجير)"
            orderNumber={saleInvoiceData.order_number}
            date={saleInvoiceData.created_at || new Date()}
            customerName={saleInvoiceData.customer_name}
            customerPhone={saleInvoiceData.customer_phone}
            sellerName={saleInvoiceData.seller_name || employees?.find((e) => e.id?.toString() === (saleInvoiceData.seller_id || saleInvoiceData.sellerId)?.toString())?.name || 'مسؤول التأجير'}
            paymentMethod={saleInvoiceData.payment_method || 'كاش'}
            paymentSplits={saleInvoiceData.payment_splits}
            cashAmount={Number(saleInvoiceData.cash_amount || 0)}
            cardAmount={Number(saleInvoiceData.card_amount || 0)}
            walletAmount={Number(saleInvoiceData.wallet_amount || 0)}
            bankTransferAmount={Number(saleInvoiceData.bank_transfer_amount || 0)}
            customerCreditAmount={Number(saleInvoiceData.customer_credit_amount || 0)}
            branchName={branches.find((b) => b.id?.toString() === (saleInvoiceData.branch_id || activeBranchId)?.toString())?.name || 'الفرع الرئيسي'}
            storePhone={branches.find((b) => b.id?.toString() === (saleInvoiceData.branch_id || activeBranchId)?.toString())?.phone || ''}
            storeAddress={branches.find((b) => b.id?.toString() === (saleInvoiceData.branch_id || activeBranchId)?.toString())?.location || ''}
            items={
              Array.isArray(saleInvoiceData.items) && saleInvoiceData.items.length > 0
                ? saleInvoiceData.items.map((it) => ({
                    name: it.name || it.product_name || 'قطعة تأجير محولة لبيع',
                    category: it.category || '',
                    color: it.color || '',
                    size: it.size || it.size_cut || '',
                    quantity: Number(it.quantity || 1),
                    price: Number(it.price || 0),
                  }))
                : [
                    {
                      name: saleInvoiceData.inventory_name || 'قطعة تأجير محولة لبيع',
                      category: saleInvoiceData.inventory_category || '',
                      color: saleInvoiceData.inventory_color || '',
                      size: saleInvoiceData.inventory_size || '',
                      quantity: 1,
                      price: Number(saleInvoiceData.sell_price || 0),
                    },
                  ]
            }
            subtotal={Number(saleInvoiceData.sell_price || 0)}
            deposit={Number(saleInvoiceData.deducted_paid_amount || 0)}
            totalAmount={Number(saleInvoiceData.sell_price || 0)}
            paidAmount={Number(
              saleInvoiceData.paid_amount ??
                (Number(saleInvoiceData.deducted_paid_amount || 0) +
                  Number(saleInvoiceData.paid_now ?? saleInvoiceData.net_amount_due ?? 0))
            )}
            remainingAmount={Number(
              saleInvoiceData.remaining_amount ??
                Math.max(
                  0,
                  Number(saleInvoiceData.sell_price || 0) -
                    Number(
                      saleInvoiceData.paid_amount ??
                        (Number(saleInvoiceData.deducted_paid_amount || 0) +
                          Number(saleInvoiceData.paid_now ?? saleInvoiceData.net_amount_due ?? 0))
                    )
                )
            )}
            footerMessage={(() => {
              const deducted = Number(saleInvoiceData.deducted_paid_amount || 0);
              const paidNow = Number(saleInvoiceData.paid_now ?? saleInvoiceData.net_amount_due ?? 0);
              const remaining = Number(saleInvoiceData.remaining_amount || 0);
              const parts = [];
              if (deducted > 0) parts.push(`مخصوم ${deducted.toLocaleString()} ج.م مدفوعة سابقاً بالتأجير`);
              parts.push(`المدفوع الآن ${paidNow.toLocaleString()} ج.م`);
              if (remaining > 0) parts.push(`المتبقي على العميل ${remaining.toLocaleString()} ج.م`);
              return parts.length > 0
                ? parts.join(' • ')
                : 'تم تحويل الصنف إلى بيع نهائي ونقله من المخزون • شكراً لتعاملكم معنا';
            })()}
            onPrint={() => printElement('printable-sale-receipt', `فاتورة بيع تأجير ${saleInvoiceData.order_number}`)}
            onClose={() => setShowSaleInvoiceModal(false)}
          />
        )}
      </Modal>

      {/* SOLD RENTAL PAY REMAINING MODAL */}
      <Modal
        isOpen={showSalePayRemainingModal}
        onClose={() => setShowSalePayRemainingModal(false)}
        title="سداد المبلغ المتبقي لفاتورة البيع المحوّلة 💵"
        subtitle={`فاتورة ${selectedSoldRentalForPayment ? `RENT#${selectedSoldRentalForPayment.sale_branch_invoice_number || selectedSoldRentalForPayment.branch_invoice_number || selectedSoldRentalForPayment.id}` : ''} - العميل: ${selectedSoldRentalForPayment?.customer_name || ''}`}
        maxWidth="max-w-md"
      >
        <form onSubmit={handleSalePayRemainingSubmit} className="space-y-4">
          <div className="p-4 bg-slate-50 rounded-2xl border border-slate-200 space-y-1.5 text-xs font-bold">
            <div className="flex justify-between text-slate-600">
              <span>إجمالي فاتورة البيع:</span>
              <span>{Number(selectedSoldRentalForPayment?.sale_total_amount || 0).toLocaleString()} ج.م</span>
            </div>
            <div className="flex justify-between text-slate-600">
              <span>المدفوع سابقاً:</span>
              <span>{Number(selectedSoldRentalForPayment?.sale_paid_amount || 0).toLocaleString()} ج.م</span>
            </div>
            <div className="flex justify-between text-rose-700 pt-1.5 border-t border-slate-200 text-sm font-black">
              <span>المتبقي المستحق:</span>
              <span>{Math.max(0, Number(selectedSoldRentalForPayment?.sale_remaining_amount || 0)).toLocaleString()} ج.م</span>
            </div>
          </div>

          <Input
            label="مبلغ الدفعة الحالية (ج.م) *"
            type="number"
            min="0.01"
            max={Math.max(0.01, Number(selectedSoldRentalForPayment?.sale_remaining_amount || 0))}
            step="any"
            required
            value={salePayRemainingAmount}
            onChange={(e) => setSalePayRemainingAmount(e.target.value)}
          />

          <div className="space-y-1.5">
            <label className="text-xs font-bold text-slate-700">طريقة الدفع</label>
            <select
              value={salePayRemainingMethod}
              onChange={(e) => setSalePayRemainingMethod(e.target.value)}
              className="w-full bg-white border-2 border-slate-200 rounded-xl px-3 py-2 text-xs font-bold text-slate-800 outline-none focus:border-purple-600"
            >
              <option value="cash">نقدي (كاش بالدرج)</option>
              <option value="bank_transfer">انستاباي / تحويل بنكي</option>
              <option value="card">بطاقة (فيزا)</option>
              <option value="wallet">فودافون كاش</option>
              <option value="customer_credit">رصيد محفظة العميل</option>
            </select>
          </div>

          <div className="flex items-center gap-2 pt-3">
            <Button
              type="submit"
              variant="primary"
              size="lg"
              isLoading={salePayRemainingSubmitting}
              className="flex-1 !rounded-2xl !bg-purple-600 hover:!bg-purple-700"
            >
              تأكيد السداد
            </Button>
            <Button
              type="button"
              variant="outline"
              size="lg"
              onClick={() => setShowSalePayRemainingModal(false)}
            >
              إلغاء
            </Button>
          </div>
        </form>
      </Modal>

      {/* DIRECT EDIT RENTAL INVOICE MODAL */}
      <Modal
        isOpen={showEditModal}
        onClose={() => setShowEditModal(false)}
        title={`تعديل فاتورة الإيجار #${editingRental?.branch_invoice_number || editingRental?.id || ''}`}
        subtitle="تعديل القطع، مواعيد الاستلام والعودة، المبالغ، وطريقة الدفع مباشرة"
        maxWidth="max-w-2xl"
      >
        <form onSubmit={handleEditRentalSubmit} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Input
              label="اسم العميل *"
              value={editForm.customer_name}
              onChange={(e) => setEditForm((f) => ({ ...f, customer_name: e.target.value }))}
              required
            />
            <Input
              label="رقم هاتف العميل *"
              value={editForm.customer_phone}
              onChange={(e) => setEditForm((f) => ({ ...f, customer_phone: e.target.value }))}
              required
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Input
              label="تاريخ الاستلام *"
              type="date"
              value={editForm.pickup_date}
              onChange={(e) => setEditForm((f) => ({ ...f, pickup_date: e.target.value }))}
              required
            />
            <Input
              label="تاريخ العودة *"
              type="date"
              value={editForm.return_date}
              onChange={(e) => setEditForm((f) => ({ ...f, return_date: e.target.value }))}
              required
            />
          </div>

          {/* Suits / Items Management */}
          <div className="p-3.5 bg-[#FAF8F5] border border-[#E6DECD] rounded-2xl space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-black text-[#24221F]">
                البدل والقطع داخل الفاتورة ({editForm.items.length + editForm.custom_items.length})
              </span>
              {hasUnsavedEditChanges && (
                <span className="text-[10px] font-bold text-amber-700 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded-md">
                  توجد تعديلات غير محفوظة
                </span>
              )}
            </div>

            {/* Inventory Suits List */}
            {editForm.items.length > 0 ? (
              <div className="space-y-2">
                {editForm.items.map((it, idx) => {
                  const isReplacingThis = editReplacingItemIdx === idx;
                  return (
                    <div
                      key={`${it.rental_inventory_id}_${idx}`}
                      className="bg-white px-3 py-2 rounded-xl border border-[#E6DECD] space-y-2"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="text-xs font-bold text-[#24221F] flex flex-wrap items-center gap-1.5">
                          <span className="inline-flex items-center justify-center w-4 h-4 rounded-full bg-indigo-100 text-indigo-800 text-[10px] font-black shrink-0">
                            {idx + 1}
                          </span>
                          <span>{it.name}</span>
                          {it.color && (
                            <span className="px-1.5 py-0.5 rounded bg-[#FAF6ED] border border-[#E6DECD] text-[11px]">
                              {it.color}
                            </span>
                          )}
                          {it.size && (
                            <span className="px-1.5 py-0.5 rounded bg-[#FAF6ED] border border-[#E6DECD] text-[11px]">
                              مقاس {it.size}
                            </span>
                          )}
                          {it.barcode && (
                            <span className="font-mono text-[11px] text-[#777266]">#{it.barcode}</span>
                          )}
                          {it._replaced && (
                            <span className="px-1.5 py-0.5 rounded bg-blue-50 border border-blue-200 text-blue-700 text-[10px] font-black">
                              تم التبديل (احفظ لتحديث المخزن)
                            </span>
                          )}
                          {!it.rental_id && !it._replaced && (
                            <span className="px-1.5 py-0.5 rounded bg-emerald-50 border border-emerald-200 text-emerald-700 text-[10px] font-black">
                              جديدة
                            </span>
                          )}
                        </div>

                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            onClick={() => {
                              if (isReplacingThis) {
                                setEditReplacingItemIdx(null);
                                setEditReplaceItemId('');
                                setEditReplaceModelName('');
                                setEditReplaceColorFilter('');
                                setEditReplaceSizeFilter('');
                              } else {
                                const initModel = String(it.name || '').trim();
                                const initColor = String(it.color || '').trim() || 'بدون لون';
                                const details = getModelVariantDetails(initModel, '');
                                const hasColor = details.colors.some((c) => c.color === initColor);
                                setEditReplacingItemIdx(idx);
                                setEditReplaceModelName(details.variants.length > 0 ? initModel : '');
                                setEditReplaceColorFilter(hasColor ? initColor : (details.colors.length === 1 ? details.colors[0].color : ''));
                                setEditReplaceSizeFilter(String(it.size || '').trim());
                                setEditReplaceItemId(String(it.rental_inventory_id || ''));
                              }
                            }}
                            className={`px-2 py-1 rounded-lg border text-[11px] font-bold inline-flex items-center gap-1 transition-colors whitespace-nowrap ${
                              isReplacingThis
                                ? 'bg-blue-600 text-white border-blue-600'
                                : 'bg-blue-50 text-blue-700 border-blue-200 hover:bg-blue-100'
                            }`}
                            title="تبديل هذه القطعة بقطعة أخرى من المخزن (يتم إرجاع القديمة وسحب الجديدة عند الحفظ)"
                          >
                            <ArrowRightLeft className="w-3 h-3" />
                            <span>تبديل</span>
                          </button>

                          {editingRental && ['booked', 'active'].includes(editingRental.status) && (
                            <button
                              type="button"
                              onClick={() => handleConvertSingleItemFromEdit({ rentalId: it.rental_id })}
                              className="px-2 py-1 rounded-lg border border-purple-200 bg-purple-50 text-purple-700 hover:bg-purple-100 text-[11px] font-bold inline-flex items-center gap-1 transition-colors whitespace-nowrap"
                              title="تحويل هذه القطعة من الإيجار إلى بيع نهائي وإصدار فاتورة بيع جديدة لها"
                            >
                              <Tag className="w-3 h-3" />
                              <span>تحويل للبيع</span>
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() => {
                              if (editReplacingItemIdx === idx) {
                                setEditReplacingItemIdx(null);
                                setEditReplaceItemId('');
                              }
                              setEditForm((f) => ({ ...f, items: f.items.filter((_, i) => i !== idx) }));
                            }}
                            className="p-1.5 text-rose-600 hover:bg-rose-50 rounded-lg border border-transparent hover:border-rose-200 transition-colors"
                            title="إزالة هذه البدلة من الفاتورة"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>

                      {/* Inline Replace Piece Picker (Model -> Available Colors & Sizes) */}
                      {isReplacingThis && (() => {
                        const { colors: repColors, sizeVariants: repSizeVariants } = getModelVariantDetails(
                          editReplaceModelName,
                          editReplaceColorFilter
                        );
                        return (
                          <div className="pt-2.5 border-t border-dashed border-[#E6DECD] space-y-2.5">
                            <div className="text-[11px] font-black text-indigo-900">
                              1. اختر القطعة البديلة (تظهر لك ألوانها ومقاساتها المتاحة):
                            </div>
                            <SearchableCombobox
                              value={editReplaceModelName}
                              onChange={(modelVal) => {
                                setEditReplaceModelName(modelVal);
                                if (!modelVal) {
                                  setEditReplaceColorFilter('');
                                  setEditReplaceSizeFilter('');
                                  setEditReplaceItemId('');
                                  return;
                                }
                                const nextDetails = getModelVariantDetails(modelVal, '');
                                const autoColor = nextDetails.colors.length === 1 ? nextDetails.colors[0].color : '';
                                setEditReplaceColorFilter(autoColor);
                                const nextSizes = getModelVariantDetails(modelVal, autoColor).sizeVariants;
                                if (nextSizes.length === 1) {
                                  setEditReplaceSizeFilter(String(nextSizes[0].size_cut || '').trim());
                                  setEditReplaceItemId(String(nextSizes[0].id));
                                } else {
                                  setEditReplaceSizeFilter('');
                                  setEditReplaceItemId('');
                                }
                              }}
                              options={editModelOptions}
                              placeholder="ابحث واختر اسم القطعة / البدلة..."
                              searchPlaceholder="ابحث باسم البدلة أو القطعة..."
                            />

                            {editReplaceModelName && (
                              <div className="p-2.5 rounded-xl bg-[#FAF8F5] border border-[#E6DECD] space-y-2">
                                {repColors.length > 0 && (
                                  <div>
                                    <div className="text-[11px] font-bold text-[#777266] mb-1">
                                      2. الألوان المتاحة لـ «{editReplaceModelName}»:
                                    </div>
                                    <div className="flex flex-wrap gap-1.5">
                                      {repColors.map((c) => {
                                        const isSelected = editReplaceColorFilter === c.color;
                                        return (
                                          <button
                                            key={c.color}
                                            type="button"
                                            onClick={() => {
                                              setEditReplaceColorFilter(c.color);
                                              const nextSizes = getModelVariantDetails(editReplaceModelName, c.color).sizeVariants;
                                              if (nextSizes.length === 1) {
                                                setEditReplaceSizeFilter(String(nextSizes[0].size_cut || '').trim());
                                                setEditReplaceItemId(String(nextSizes[0].id));
                                              } else {
                                                setEditReplaceSizeFilter('');
                                                setEditReplaceItemId('');
                                              }
                                            }}
                                            className={`px-2.5 py-1 rounded-lg border text-xs font-bold transition-colors ${
                                              isSelected
                                                ? 'bg-indigo-600 text-white border-indigo-600'
                                                : 'bg-white text-[#24221F] border-[#E6DECD] hover:border-indigo-400'
                                            }`}
                                          >
                                            {c.color} <span className="opacity-75 text-[10px]">({c.stock})</span>
                                          </button>
                                        );
                                      })}
                                    </div>
                                  </div>
                                )}

                                <div>
                                  <div className="text-[11px] font-bold text-[#777266] mb-1">
                                    3. المقاسات المتاحة{editReplaceColorFilter ? ` (${editReplaceColorFilter})` : ''}:
                                  </div>
                                  {repSizeVariants.length > 0 ? (
                                    <div className="flex flex-wrap gap-1.5">
                                      {repSizeVariants.map((v) => {
                                        const isSelected = String(editReplaceItemId) === String(v.id);
                                        const stock = Number(v.stock_level ?? 0);
                                        return (
                                          <button
                                            key={v.id}
                                            type="button"
                                            onClick={() => {
                                              setEditReplaceItemId(String(v.id));
                                              setEditReplaceColorFilter(String(v.color || '').trim() || 'بدون لون');
                                              setEditReplaceSizeFilter(String(v.size_cut || '').trim());
                                            }}
                                            className={`px-2.5 py-1 rounded-lg border text-xs font-bold transition-colors flex items-center gap-1.5 ${
                                              isSelected
                                                ? 'bg-[#151515] text-white border-[#151515]'
                                                : stock > 0
                                                  ? 'bg-white text-[#24221F] border-[#E6DECD] hover:border-indigo-400'
                                                  : 'bg-rose-50/70 text-rose-700 border-rose-200 hover:border-rose-400'
                                            }`}
                                          >
                                            <span>{v.size_cut ? `مقاس ${v.size_cut}` : 'مقاس موحد'}</span>
                                            {!editReplaceColorFilter && v.color && (
                                              <span className="text-[10px] opacity-80">• {v.color}</span>
                                            )}
                                            <span className={`text-[10px] ${isSelected ? 'text-emerald-300' : stock > 0 ? 'text-emerald-700' : 'text-rose-600'}`}>
                                              (متاح: {stock})
                                            </span>
                                          </button>
                                        );
                                      })}
                                    </div>
                                  ) : (
                                    <p className="text-xs text-[#777266]">لا توجد مقاسات لهذا اللون</p>
                                  )}
                                </div>
                              </div>
                            )}

                            <div className="flex flex-wrap items-center justify-end gap-1.5 pt-0.5">
                              <Button
                                type="button"
                                variant="primary"
                                size="sm"
                                className="!px-3 !py-1.5 !rounded-xl text-xs"
                                onClick={() => {
                                  const found = rentalInventory.find((inv) => String(inv.id) === String(editReplaceItemId));
                                  if (!found) {
                                    toast.warning('يرجى اختيار القطعة واللون والمقاس أولاً');
                                    return;
                                  }
                                  if (Number(found.id) === Number(it.rental_inventory_id)) {
                                    setEditReplacingItemIdx(null);
                                    setEditReplaceItemId('');
                                    setEditReplaceModelName('');
                                    setEditReplaceColorFilter('');
                                    setEditReplaceSizeFilter('');
                                    return;
                                  }
                                  setEditForm((f) => ({
                                    ...f,
                                    items: f.items.map((row, i) =>
                                      i === idx
                                        ? {
                                            rental_id: null,
                                            rental_inventory_id: Number(found.id),
                                            name: found.name,
                                            color: found.color || '',
                                            size: found.size_cut || '',
                                            barcode: found.barcode || '',
                                            _replaced: true,
                                          }
                                        : row
                                    ),
                                  }));
                                  setEditReplacingItemIdx(null);
                                  setEditReplaceItemId('');
                                  setEditReplaceModelName('');
                                  setEditReplaceColorFilter('');
                                  setEditReplaceSizeFilter('');
                                }}
                              >
                                تأكيد التبديل
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="!px-2.5 !py-1.5 !rounded-xl text-xs"
                                onClick={() => {
                                  setEditReplacingItemIdx(null);
                                  setEditReplaceItemId('');
                                  setEditReplaceModelName('');
                                  setEditReplaceColorFilter('');
                                  setEditReplaceSizeFilter('');
                                }}
                              >
                                إلغاء
                              </Button>
                            </div>
                          </div>
                        );
                      })()}
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="text-xs text-[#777266]">لا توجد بدل مخزنية حالياً في الفاتورة</p>
            )}

            {/* Add Inventory Suit (Model -> Available Colors & Sizes) */}
            {(() => {
              const { colors: addColors, sizeVariants: addSizeVariants } = getModelVariantDetails(
                editAddModelName,
                editAddColorFilter
              );
              return (
                <div className="pt-1 space-y-2">
                  <div className="flex items-center gap-2">
                    <div className="flex-1 min-w-0">
                      <SearchableCombobox
                        value={editAddModelName}
                        onChange={(modelVal) => {
                          setEditAddModelName(modelVal);
                          if (!modelVal) {
                            setEditAddColorFilter('');
                            setEditAddSizeFilter('');
                            setEditAddItemId('');
                            return;
                          }
                          const nextDetails = getModelVariantDetails(modelVal, '');
                          const autoColor = nextDetails.colors.length === 1 ? nextDetails.colors[0].color : '';
                          setEditAddColorFilter(autoColor);
                          const nextSizes = getModelVariantDetails(modelVal, autoColor).sizeVariants;
                          if (nextSizes.length === 1) {
                            setEditAddSizeFilter(String(nextSizes[0].size_cut || '').trim());
                            setEditAddItemId(String(nextSizes[0].id));
                          } else {
                            setEditAddSizeFilter('');
                            setEditAddItemId('');
                          }
                        }}
                        options={editModelOptions}
                        placeholder="+ ابحث واختر بدلة لإضافتها للفاتورة..."
                        searchPlaceholder="ابحث باسم البدلة أو القطعة..."
                      />
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        const found = rentalInventory.find((inv) => String(inv.id) === String(editAddItemId));
                        if (!found) {
                          toast.warning('يرجى اختيار القطعة واللون والمقاس أولاً');
                          return;
                        }
                        setEditForm((f) => ({
                          ...f,
                          items: [...f.items, {
                            rental_id: null,
                            rental_inventory_id: Number(found.id),
                            name: found.name,
                            color: found.color || '',
                            size: found.size_cut || '',
                            barcode: found.barcode || '',
                          }],
                        }));
                        setEditAddItemId('');
                        setEditAddModelName('');
                        setEditAddColorFilter('');
                        setEditAddSizeFilter('');
                      }}
                    >
                      إضافة
                    </Button>
                  </div>

                  {editAddModelName && (
                    <div className="p-2.5 rounded-xl bg-white border border-[#E6DECD] space-y-2">
                      {addColors.length > 0 && (
                        <div>
                          <div className="text-[11px] font-bold text-[#777266] mb-1">
                            الألوان المتاحة لـ «{editAddModelName}»:
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            {addColors.map((c) => {
                              const isSelected = editAddColorFilter === c.color;
                              return (
                                <button
                                  key={c.color}
                                  type="button"
                                  onClick={() => {
                                    setEditAddColorFilter(c.color);
                                    const nextSizes = getModelVariantDetails(editAddModelName, c.color).sizeVariants;
                                    if (nextSizes.length === 1) {
                                      setEditAddSizeFilter(String(nextSizes[0].size_cut || '').trim());
                                      setEditAddItemId(String(nextSizes[0].id));
                                    } else {
                                      setEditAddSizeFilter('');
                                      setEditAddItemId('');
                                    }
                                  }}
                                  className={`px-2.5 py-1 rounded-lg border text-xs font-bold transition-colors ${
                                    isSelected
                                      ? 'bg-indigo-600 text-white border-indigo-600'
                                      : 'bg-[#FAF8F5] text-[#24221F] border-[#E6DECD] hover:border-indigo-400'
                                  }`}
                                >
                                  {c.color} <span className="opacity-75 text-[10px]">({c.stock})</span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      <div>
                        <div className="text-[11px] font-bold text-[#777266] mb-1">
                          المقاسات المتاحة{editAddColorFilter ? ` (${editAddColorFilter})` : ''}:
                        </div>
                        {addSizeVariants.length > 0 ? (
                          <div className="flex flex-wrap gap-1.5">
                            {addSizeVariants.map((v) => {
                              const isSelected = String(editAddItemId) === String(v.id);
                              const stock = Number(v.stock_level ?? 0);
                              return (
                                <button
                                  key={v.id}
                                  type="button"
                                  onClick={() => {
                                    setEditAddItemId(String(v.id));
                                    setEditAddColorFilter(String(v.color || '').trim() || 'بدون لون');
                                    setEditAddSizeFilter(String(v.size_cut || '').trim());
                                  }}
                                  className={`px-2.5 py-1 rounded-lg border text-xs font-bold transition-colors flex items-center gap-1.5 ${
                                    isSelected
                                      ? 'bg-[#151515] text-white border-[#151515]'
                                      : stock > 0
                                        ? 'bg-[#FAF8F5] text-[#24221F] border-[#E6DECD] hover:border-indigo-400'
                                        : 'bg-rose-50/70 text-rose-700 border-rose-200 hover:border-rose-400'
                                  }`}
                                >
                                  <span>{v.size_cut ? `مقاس ${v.size_cut}` : 'مقاس موحد'}</span>
                                  {!editAddColorFilter && v.color && (
                                    <span className="text-[10px] opacity-80">• {v.color}</span>
                                  )}
                                  <span className={`text-[10px] ${isSelected ? 'text-emerald-300' : stock > 0 ? 'text-emerald-700' : 'text-rose-600'}`}>
                                    (متاح: {stock})
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        ) : (
                          <p className="text-xs text-[#777266]">لا توجد مقاسات لهذا اللون</p>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })()}

            {/* Custom Items / Accessories Section */}
            <div className="pt-2.5 border-t border-[#E6DECD] space-y-2">
              <div className="text-[11px] font-black text-amber-900">
                الملحقات والقطع المخصصة ({editForm.custom_items.length})
              </div>
              {editForm.custom_items.length > 0 && (
                <div className="space-y-1.5">
                  {editForm.custom_items.map((cit, cIdx) => (
                    <div
                      key={`custom_${cIdx}`}
                      className="flex flex-wrap items-center gap-2 bg-amber-50/60 border border-amber-200 px-2.5 py-1.5 rounded-xl"
                    >
                      <input
                        type="text"
                        value={cit.name || ''}
                        onChange={(e) => {
                          const val = e.target.value;
                          setEditForm((f) => ({
                            ...f,
                            custom_items: f.custom_items.map((row, i) =>
                              i === cIdx ? { ...row, name: val } : row
                            ),
                          }));
                        }}
                        placeholder="اسم الملحق..."
                        className="flex-1 min-w-[130px] bg-white border border-amber-200 rounded-lg px-2 py-1 text-xs font-bold text-[#24221F] outline-none focus:border-amber-400"
                      />
                      <div className="flex items-center gap-1">
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          value={cit.price ?? ''}
                          onChange={(e) => {
                            const val = e.target.value;
                            setEditForm((f) => ({
                              ...f,
                              custom_items: f.custom_items.map((row, i) =>
                                i === cIdx ? { ...row, price: val === '' ? 0 : Number(val) } : row
                              ),
                            }));
                          }}
                          placeholder="السعر"
                          className="w-20 bg-white border border-amber-200 rounded-lg px-2 py-1 text-xs font-bold text-[#24221F] outline-none focus:border-amber-400"
                        />
                        <span className="text-[11px] font-bold text-[#777266]">ج.م</span>
                      </div>
                      {editingRental && ['booked', 'active'].includes(editingRental.status) && (
                        <button
                          type="button"
                          onClick={() => handleConvertSingleItemFromEdit({ customIndex: cIdx })}
                          className="px-2 py-1 rounded-lg border border-purple-200 bg-purple-50 text-purple-700 hover:bg-purple-100 text-[11px] font-bold inline-flex items-center gap-1 transition-colors whitespace-nowrap"
                          title="تحويل هذا الملحق إلى بيع نهائي وإصدار فاتورة بيع جديدة"
                        >
                          <Tag className="w-3 h-3" />
                          <span>تحويل للبيع</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          setEditForm((f) => ({
                            ...f,
                            custom_items: f.custom_items.filter((_, i) => i !== cIdx),
                          }))
                        }
                        className="p-1 text-rose-600 hover:bg-rose-50 rounded-lg"
                        title="حذف الملحق"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {/* Quick Add Custom Item */}
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={editNewCustomName}
                  onChange={(e) => setEditNewCustomName(e.target.value)}
                  placeholder="+ إضافة ملحق مخصص (مثلاً: كرافتة / قميص)..."
                  className="flex-1 min-w-[150px] bg-white border border-[#E6DECD] rounded-xl px-3 py-1.5 text-xs font-bold text-[#24221F] outline-none focus:border-amber-400"
                />
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={editNewCustomPrice}
                  onChange={(e) => setEditNewCustomPrice(e.target.value)}
                  placeholder="السعر (اختياري)"
                  className="w-28 bg-white border border-[#E6DECD] rounded-xl px-2.5 py-1.5 text-xs font-bold text-[#24221F] outline-none focus:border-amber-400"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    const cleanName = editNewCustomName.trim();
                    if (!cleanName) return;
                    setEditForm((f) => ({
                      ...f,
                      custom_items: [
                        ...f.custom_items,
                        {
                          name: cleanName,
                          price: Math.max(0, Number(editNewCustomPrice || 0)),
                          is_custom: true,
                        },
                      ],
                    }));
                    setEditNewCustomName('');
                    setEditNewCustomPrice('');
                  }}
                >
                  + ملحق
                </Button>
              </div>
            </div>
          </div>

          {/* Financials & Separated Deposit vs Pickup Settlement Payments */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Input
              label="إجمالي الإيجار (ج.م)"
              type="number"
              min="0"
              step="0.01"
              value={editForm.total_price}
              onChange={(e) => setEditForm((f) => ({ ...f, total_price: e.target.value }))}
            />
            <Input
              label="مبلغ التأمين المحتجز (ج.م)"
              type="number"
              min="0"
              step="0.01"
              value={editForm.insurance_deposit}
              onChange={(e) => setEditForm((f) => ({ ...f, insurance_deposit: e.target.value }))}
            />
          </div>

          {/* Separated Booking Deposit vs Pickup Settlement */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="p-3 rounded-xl bg-amber-50/70 border border-amber-200 space-y-2">
              <div className="text-xs font-black text-amber-900">1️⃣ مبلغ العربون (المدفوع في الحجز الأولي)</div>
              <Input
                label="قيمة العربون (ج.م)"
                type="number"
                min="0"
                step="0.01"
                value={editForm.deposit_amount}
                onChange={(e) => setEditForm((f) => ({ ...f, deposit_amount: e.target.value }))}
              />
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">طريقة دفع العربون</label>
                <select
                  value={editForm.deposit_payment_method}
                  onChange={(e) => {
                    const m = e.target.value;
                    setEditForm((f) => {
                      const amt = Number(f.deposit_amount || 0);
                      const half = Math.round(amt / 2);
                      return {
                        ...f,
                        deposit_payment_method: m,
                        ...(m === 'split' && (!f.deposit_splits || f.deposit_splits.length < 2)
                          ? {
                              deposit_splits: [
                                { method: 'cash', amount: half > 0 ? String(half) : '' },
                                { method: 'bank_transfer', amount: amt - half > 0 ? String(amt - half) : '' },
                              ],
                            }
                          : {}),
                      };
                    });
                  }}
                  className="w-full bg-white border border-amber-200 rounded-xl px-2.5 py-2 text-xs font-bold text-[#24221F] outline-none"
                >
                  <option value="cash">كاش (نقدي)</option>
                  <option value="bank_transfer">انستاباي / تحويل بنكي</option>
                  <option value="card">فيزا / بطاقة بنكية</option>
                  <option value="wallet">محفظة إلكترونية (فودافون كاش)</option>
                  <option value="split">دفع مجزأ (أكثر من طريقة)</option>
                </select>
              </div>
              {editForm.deposit_payment_method === 'split' && (
                <div className="pt-2 border-t border-amber-200/80 space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] font-bold text-amber-900">
                    <span>تفاصيل تقسيم العربون</span>
                    <span>
                      المجموع: {(editForm.deposit_splits || []).reduce((s, r) => s + Number(r.amount || 0), 0).toLocaleString()} / {Number(editForm.deposit_amount || 0).toLocaleString()} ج.م
                    </span>
                  </div>
                  {(editForm.deposit_splits || []).map((sp, sIdx) => (
                    <div key={`dep_sp_${sIdx}`} className="flex items-center gap-1.5">
                      <select
                        value={sp.method}
                        onChange={(e) =>
                          setEditForm((f) => ({
                            ...f,
                            deposit_splits: f.deposit_splits.map((row, i) =>
                              i === sIdx ? { ...row, method: e.target.value } : row
                            ),
                          }))
                        }
                        className="flex-1 min-w-0 bg-white border border-amber-200 rounded-lg px-2 py-1 text-[11px] font-bold text-[#24221F] outline-none"
                      >
                        <option value="cash">كاش</option>
                        <option value="bank_transfer">انستاباي</option>
                        <option value="card">فيزا</option>
                        <option value="wallet">محفظة</option>
                      </select>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={sp.amount}
                        onChange={(e) =>
                          setEditForm((f) => ({
                            ...f,
                            deposit_splits: f.deposit_splits.map((row, i) =>
                              i === sIdx ? { ...row, amount: e.target.value } : row
                            ),
                          }))
                        }
                        placeholder="المبلغ"
                        className="w-20 bg-white border border-amber-200 rounded-lg px-2 py-1 text-[11px] font-bold text-[#24221F] outline-none"
                      />
                      {(editForm.deposit_splits || []).length > 2 && (
                        <button
                          type="button"
                          onClick={() =>
                            setEditForm((f) => ({
                              ...f,
                              deposit_splits: f.deposit_splits.filter((_, i) => i !== sIdx),
                            }))
                          }
                          className="p-1 text-rose-600 hover:bg-rose-50 rounded"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  ))}
                  <button
                    type="button"
                    onClick={() =>
                      setEditForm((f) => ({
                        ...f,
                        deposit_splits: [...(f.deposit_splits || []), { method: 'card', amount: '' }],
                      }))
                    }
                    className="text-[11px] font-bold text-amber-800 hover:underline"
                  >
                    + إضافة طريقة دفع
                  </button>
                </div>
              )}
            </div>

            <div className="p-3 rounded-xl bg-blue-50/70 border border-blue-200 space-y-2">
              <div className="text-xs font-black text-blue-900">2️⃣ مبلغ الاستلام / سداد المتبقي</div>
              <Input
                label="قيمة دفعة الاستلام (ج.م)"
                type="number"
                min="0"
                step="0.01"
                value={editForm.pickup_paid_amount}
                onChange={(e) => setEditForm((f) => ({ ...f, pickup_paid_amount: e.target.value }))}
              />
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">طريقة دفع الاستلام</label>
                <select
                  value={editForm.pickup_payment_method}
                  onChange={(e) => {
                    const m = e.target.value;
                    setEditForm((f) => {
                      const amt = Number(f.pickup_paid_amount || 0);
                      const half = Math.round(amt / 2);
                      return {
                        ...f,
                        pickup_payment_method: m,
                        ...(m === 'split' && (!f.pickup_splits || f.pickup_splits.length < 2)
                          ? {
                              pickup_splits: [
                                { method: 'cash', amount: half > 0 ? String(half) : '' },
                                { method: 'bank_transfer', amount: amt - half > 0 ? String(amt - half) : '' },
                              ],
                            }
                          : {}),
                      };
                    });
                  }}
                  className="w-full bg-white border border-blue-200 rounded-xl px-2.5 py-2 text-xs font-bold text-[#24221F] outline-none"
                >
                  <option value="cash">كاش (نقدي)</option>
                  <option value="bank_transfer">انستاباي / تحويل بنكي</option>
                  <option value="card">فيزا / بطاقة بنكية</option>
                  <option value="wallet">محفظة إلكترونية (فودافون كاش)</option>
                  <option value="split">دفع مجزأ (أكثر من طريقة)</option>
                </select>
              </div>
              {editForm.pickup_payment_method === 'split' && (
                <div className="pt-2 border-t border-blue-200/80 space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] font-bold text-blue-900">
                    <span>تفاصيل تقسيم الاستلام</span>
                    <span>
                      المجموع: {(editForm.pickup_splits || []).reduce((s, r) => s + Number(r.amount || 0), 0).toLocaleString()} / {Number(editForm.pickup_paid_amount || 0).toLocaleString()} ج.م
                    </span>
                  </div>
                  {(editForm.pickup_splits || []).map((sp, sIdx) => (
                    <div key={`pick_sp_${sIdx}`} className="flex items-center gap-1.5">
                      <select
                        value={sp.method}
                        onChange={(e) =>
                          setEditForm((f) => ({
                            ...f,
                            pickup_splits: f.pickup_splits.map((row, i) =>
                              i === sIdx ? { ...row, method: e.target.value } : row
                            ),
                          }))
                        }
                        className="flex-1 min-w-0 bg-white border border-blue-200 rounded-lg px-2 py-1 text-[11px] font-bold text-[#24221F] outline-none"
                      >
                        <option value="cash">كاش</option>
                        <option value="bank_transfer">انستاباي</option>
                        <option value="card">فيزا</option>
                        <option value="wallet">محفظة</option>
                      </select>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={sp.amount}
                        onChange={(e) =>
                          setEditForm((f) => ({
                            ...f,
                            pickup_splits: f.pickup_splits.map((row, i) =>
                              i === sIdx ? { ...row, amount: e.target.value } : row
                            ),
                          }))
                        }
                        placeholder="المبلغ"
                        className="w-20 bg-white border border-blue-200 rounded-lg px-2 py-1 text-[11px] font-bold text-[#24221F] outline-none"
                      />
                      {(editForm.pickup_splits || []).length > 2 && (
                        <button
                          type="button"
                          onClick={() =>
                            setEditForm((f) => ({
                              ...f,
                              pickup_splits: f.pickup_splits.filter((_, i) => i !== sIdx),
                            }))
                          }
                          className="p-1 text-rose-600 hover:bg-rose-50 rounded"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  ))}
                  <button
                    type="button"
                    onClick={() =>
                      setEditForm((f) => ({
                        ...f,
                        pickup_splits: [...(f.pickup_splits || []), { method: 'card', amount: '' }],
                      }))
                    }
                    className="text-[11px] font-bold text-blue-800 hover:underline"
                  >
                    + إضافة طريقة دفع
                  </button>
                </div>
              )}
            </div>
          </div>

          <div>
            <label className="block text-xs font-black text-[#24221F] mb-1.5">البائع المسؤول</label>
            <select
              value={editForm.seller_id}
              onChange={(e) => setEditForm((f) => ({ ...f, seller_id: e.target.value }))}
              className="w-full bg-[#FFFDF9] border border-[#E6DECD] rounded-xl px-3 py-2.5 text-xs font-bold text-[#24221F] outline-none"
            >
              <option value="">بدون تحديد</option>
              {employees.map((emp) => (
                <option key={emp.id} value={emp.id}>{emp.name}</option>
              ))}
            </select>
          </div>

          <Input
            label="ملاحظات"
            value={editForm.notes}
            onChange={(e) => setEditForm((f) => ({ ...f, notes: e.target.value }))}
          />

          {(() => {
            const totalPriceN = Number(editForm.total_price || 0);
            const totalPaidN = Number(editForm.deposit_amount || 0) + Number(editForm.pickup_paid_amount || 0);
            const remAfter = Math.max(0, totalPriceN - totalPaidN);
            return (
              <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[#E6DECD]">
                <div className="flex items-center gap-3 text-xs font-black">
                  <span className="text-emerald-700">إجمالي المدفوع: {totalPaidN.toLocaleString()} ج.م</span>
                  <span className="text-rose-700">المتبقي: {remAfter.toLocaleString()} ج.م</span>
                </div>
                <div className="flex items-center gap-2">
                  <Button type="button" variant="outline" onClick={() => setShowEditModal(false)}>إلغاء</Button>
                  <Button type="submit" variant="primary" disabled={editSubmitting}>
                    {editSubmitting ? 'جاري الحفظ...' : 'حفظ التعديلات'}
                  </Button>
                </div>
              </div>
            );
          })()}
        </form>
      </Modal>

      {/* PASSWORD PROMPT FOR RENTAL EDIT */}
      <Modal
        isOpen={showEditPasswordModal}
        onClose={() => setShowEditPasswordModal(false)}
        title="كلمة مرور تعديل فاتورة الإيجار 🔒"
        subtitle={`حجز #${pendingEditRental?.branch_invoice_number || pendingEditRental?.id || ''}`}
        maxWidth="max-w-sm"
      >
        <form onSubmit={handleVerifyRentalEditPassword} className="space-y-4">
          <Input
            label="أدخل كلمة مرور تعديل الفواتير *"
            type="password"
            value={editPasswordInput}
            onChange={(e) => setEditPasswordInput(e.target.value)}
            autoFocus
            required
          />
          {editPasswordError && (
            <div className="p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-xs font-bold text-rose-700">
              {editPasswordError}
            </div>
          )}
          <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
            <Button type="button" variant="outline" onClick={() => setShowEditPasswordModal(false)}>إلغاء</Button>
            <Button type="submit" variant="primary" isLoading={editPasswordChecking}>تأكيد وفتح التعديل</Button>
          </div>
        </form>
      </Modal>

      {/* CANCEL RENTAL & REFUND MODAL */}
      <Modal
        isOpen={showCancelModal}
        onClose={() => setShowCancelModal(false)}
        title="إلغاء حجز الإيجار واسترداد المدفوعات ❌"
        subtitle={`عقد #${selectedRentalForCancel?.branch_invoice_number || selectedRentalForCancel?.id || ''} - العميل: ${selectedRentalForCancel?.customer_name || ''}`}
        maxWidth="max-w-md"
      >
        <form onSubmit={handleCancelSubmit} className="space-y-4">
          <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs font-bold text-rose-900 space-y-1">
            <div>إجمالي المدفوع بالحجز: {Number(selectedRentalForCancel?.paid_amount ?? selectedRentalForCancel?.deposit ?? 0).toLocaleString()} ج.م</div>
            <div className="text-[11px] font-medium text-rose-700">سيتم إلغاء الحجز وتسجيل مبلغ الاسترداد كمرتجع بالسالب في التقرير اليومي دون مسح الفاتورة الأصلية.</div>
          </div>
          <Input
            label="المبلغ المسترد للعميل (ج.م)"
            type="number"
            min="0"
            step="0.01"
            value={cancelRefundAmount}
            onChange={(e) => setCancelRefundAmount(e.target.value)}
          />
          <div>
            <label className="block text-xs font-black text-[#24221F] mb-1.5">طريقة رد المبلغ</label>
            <select
              value={cancelRefundMethod}
              onChange={(e) => setCancelRefundMethod(e.target.value)}
              className="w-full bg-[#FFFDF9] border border-[#E6DECD] rounded-xl px-3 py-2 text-xs font-bold text-[#24221F] outline-none"
            >
              <option value="cash">كاش من الدرج (نقدي)</option>
              <option value="bank_transfer">انستاباي / تحويل بنكي</option>
              <option value="card">فيزا / بطاقة</option>
              <option value="wallet">فودافون كاش</option>
            </select>
          </div>
          <Input
            label="سبب الإلغاء / ملاحظات"
            value={cancelNotes}
            onChange={(e) => setCancelNotes(e.target.value)}
            placeholder="سبب إلغاء الحجز..."
          />
          <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
            <Button type="button" variant="outline" onClick={() => setShowCancelModal(false)}>تراجع</Button>
            <Button type="submit" variant="danger" isLoading={cancelSubmitting}>تأكيد الإلغاء والاسترداد</Button>
          </div>
        </form>
      </Modal>

      {/* RESET RENTAL INVOICE COUNTER MODAL (ADMIN ONLY - NON-DESTRUCTIVE) */}
      <Modal
        isOpen={showResetCounterModal}
        onClose={() => setShowResetCounterModal(false)}
        title="تصفير عداد فواتير الإيجار 🔄"
        subtitle="إعادة ترقيم الفواتير الجديدة ليبدأ من 1 دون حذف أي فاتورة سابقة"
        maxWidth="max-w-md"
      >
        <div className="space-y-4">
          <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-xs font-bold text-amber-900 leading-relaxed">
            سيتم بدء ترقيم فواتير الإيجار الجديدة من رقم (1) اعتباراً من الآن. جميع العقود والفواتير السابقة والتقارير المالية ستبقى محفوظة بالكامل ولن يتم حذف أي بيانات.
          </div>
          <div className="space-y-2">
            <label className="flex items-center gap-2 text-xs font-bold text-[#24221F] cursor-pointer">
              <input
                type="radio"
                name="rentalResetScope"
                checked={resetCounterScope === 'branch'}
                onChange={() => setResetCounterScope('branch')}
              />
              <span>الفرع الحالي فقط</span>
            </label>
            <label className="flex items-center gap-2 text-xs font-bold text-[#24221F] cursor-pointer">
              <input
                type="radio"
                name="rentalResetScope"
                checked={resetCounterScope === 'all'}
                onChange={() => setResetCounterScope('all')}
              />
              <span>جميع الفروع</span>
            </label>
          </div>
          <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#E6DECD]">
            <Button variant="outline" onClick={() => setShowResetCounterModal(false)}>إلغاء</Button>
            <Button variant="primary" onClick={handleResetRentalCounter} disabled={resettingCounter}>
              {resettingCounter ? 'جاري التصفير...' : 'تأكيد التصفير'}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

export default Rentals;
