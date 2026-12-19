import React, { useState, useEffect, useRef, useCallback, useMemo, useTransition } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  ShoppingCart,
  Search,
  Plus,
  Minus,
  Trash2,
  X,
  Printer,
  Check,
  User,
  Phone,
  Building2,
  DollarSign,
  CreditCard,
  Clock,
  RotateCcw,
  Receipt,
  Tag,
  AlertCircle,
  Scissors,
  CheckCircle2,
  Calendar,
  Layers,
  Sparkles,
  ArrowRightLeft,
  KeyRound,
  FileText,
  Lock,
  Info,
  Undo2,
  Filter,
  Wallet,
  ArrowUpDown,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
} from 'lucide-react';
import ExpensesManager from '../../components/expenses/ExpensesManager';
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
import { printElement } from '../../utils/print';
import { ThermalReceipt } from '../../components/receipts';
import { getPaymentMethodArabic } from '../../utils/receiptHelpers';
import SmartStockRequestModal from '../../components/inventory/SmartStockRequestModal';
import ImageLightboxModal from '../../components/modals/ImageLightboxModal';
import POSBarcodeSearchBar from './POSBarcodeSearchBar';
import POSProductGrid from './POSProductGrid';

const AR_COLLATOR = new Intl.Collator('ar');

let sharedAudioCtx = null;
function getSharedAudioContext() {
  if (typeof window === 'undefined') return null;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;
  if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
    sharedAudioCtx = new AudioCtx();
  }
  if (sharedAudioCtx.state === 'suspended') {
    sharedAudioCtx.resume().catch(() => {});
  }
  return sharedAudioCtx;
}

function yieldToMain() {
  if (typeof window !== 'undefined' && window.scheduler && typeof window.scheduler.yield === 'function') {
    return window.scheduler.yield();
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function readPosCatalogCache(branchKey) {
  try {
    const cached = sessionStorage.getItem(`pos_catalog_${branchKey || 'all'}`);
    if (!cached) return [];
    const parsed = JSON.parse(cached);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function playBeep() {
  try {
    const ctx = getSharedAudioContext();
    if (!ctx) return;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(1200, ctx.currentTime);
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.08);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.08);
  } catch {}
}

function playErrorSound() {
  try {
    const ctx = getSharedAudioContext();
    if (!ctx) return;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(280, ctx.currentTime);
    osc.frequency.setValueAtTime(180, ctx.currentTime + 0.08);
    gain.gain.setValueAtTime(0.12, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.22);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.22);
  } catch {}
}

const CATEGORY_DISPLAY_MAP = {
  'الكل': 'كل التصنيفات',
  'بدل': 'بدل (جميع الأنواع)',
  'FORMAL SUIT': 'بدل رسمية (FORMAL SUIT)',
  'TUXEDO SUIT': 'بدل سموكن (TUXEDO SUIT)',
  'SUIT': 'بدل عادية (SUIT)',
  'CASUAL SUIT': 'بدل كاجوال (CASUAL SUIT)',
  'KIDS': 'أطفال (KIDS)',
  'بنطلون': 'بنطلون',
  'قميص': 'قميص',
  'تيشيرت': 'تيشيرت',
  'ترنج': 'ترنج',
  'WALLET': 'محافظ (WALLET)',
  'أخرى': 'بدون تصنيف / أخرى',
};

export function POS() {
  const { user, isAdmin, hasPermission } = useAuth();
  const { activeBranchId, branches, allBranches, activeBranch } = useBranch();
  const transferBranches = Array.isArray(allBranches) && allBranches.length > 0 ? allBranches : branches;
  const toast = useToast();
  const { isCategoryMasked } = useBalancesLock();
  const [searchParams] = useSearchParams();
  const [lightboxState, setLightboxState] = useState({ open: false, items: [], index: 0 });
  const openPosProductLightbox = useCallback((clickedProduct) => {
    if (!clickedProduct?.image_url) return;
    setLightboxState({
      open: true,
      items: [{
        src: clickedProduct.image_url,
        title: clickedProduct.name,
        subtitle: [clickedProduct.category, clickedProduct.barcode ? `باركود: ${clickedProduct.barcode}` : null, clickedProduct.price ? `${Number(clickedProduct.price).toLocaleString()} ج.م` : null].filter(Boolean).join(' | '),
      }],
      index: 0,
    });
  }, []);

  // Granular Tab Permissions Gating
  const canAccessSales = Boolean(isAdmin || hasPermission('pos.sales.view') || hasPermission('pos.sales.create'));
  const canAccessHistory = Boolean(isAdmin || hasPermission('pos.invoices.view'));
  const canAccessReturns = Boolean(isAdmin || hasPermission('pos.returns.view'));
  const canAccessExpenses = Boolean(isAdmin || hasPermission('expenses.list.view') || hasPermission('expenses.create'));
  const canRequestBranchStock = Boolean(
    isAdmin ||
    hasPermission('inventory_admin') ||
    hasPermission('inventory.transfers.request') ||
    hasPermission('pos.sales.create')
  );

  const accessibleTabs = useMemo(() => {
    const list = [];
    if (canAccessSales) list.push('pos');
    if (canAccessHistory) list.push('history');
    if (canAccessReturns) list.push('returns');
    if (canAccessExpenses) list.push('expenses');
    return list;
  }, [canAccessSales, canAccessHistory, canAccessReturns, canAccessExpenses]);

  // Top Tabs: 'pos' | 'history' | 'returns' | 'expenses'
  const initialPosTab = useMemo(() => {
    const paramTab = searchParams.get('tab');
    if (paramTab && accessibleTabs.includes(paramTab)) return paramTab;
    if (searchParams.get('orderId') && canAccessHistory) return 'history';
    return accessibleTabs[0] || 'pos';
  }, [searchParams, accessibleTabs, canAccessHistory]);

  const [activeTab, setActiveTab] = useState(initialPosTab);

  // Tab switching & redirect guards
  useEffect(() => {
    if (!accessibleTabs.length) return;
    if (!accessibleTabs.includes(activeTab)) {
      setActiveTab(accessibleTabs[0]);
    }
  }, [activeTab, accessibleTabs]);

  useEffect(() => {
    const requested = searchParams.get('tab');
    if (requested && accessibleTabs.includes(requested) && activeTab !== requested) {
      setActiveTab(requested);
    }
  }, [searchParams, accessibleTabs, activeTab]);

  const [categoriesList, setCategoriesList] = useState(['الكل']);
  const [categoryCounts, setCategoryCounts] = useState({});

  // Multi-cart tabs
  const [cartTabs, setCartTabs] = useState(() => {
    try {
      const saved = localStorage.getItem('pos_cart_tabs');
      return saved ? JSON.parse(saved) : [{ id: 1, name: 'عميل 1' }];
    } catch {
      return [{ id: 1, name: 'عميل 1' }];
    }
  });
  const [activeCartId, setActiveCartId] = useState(1);
  const activeCartIdRef = useRef(activeCartId);
  useEffect(() => {
    activeCartIdRef.current = activeCartId;
  }, [activeCartId]);

  // Cart items per cartId: { [cartId]: items[] }
  const [carts, setCarts] = useState(() => {
    try {
      const saved = localStorage.getItem('pos_carts_data');
      return saved ? JSON.parse(saved) : { 1: [] };
    } catch {
      return { 1: [] };
    }
  });

  const currentCart = useMemo(() => carts[activeCartId] || [], [carts, activeCartId]);

  // Overall invoice discount per cartId: { [cartId]: { value: 0, type: 'amount' } }
  const [invoiceDiscounts, setInvoiceDiscounts] = useState({});
  const currentDiscount = invoiceDiscounts[activeCartId] || { value: 0, type: 'amount' };
  const [activeDiscountItemId, setActiveDiscountItemId] = useState(null);

  // Data & State (Cached for instant load over WAN/Network)
  const mountedBranchCacheRef = useRef(activeBranchId || 'all');
  const [inventory, setInventory] = useState(() => readPosCatalogCache(activeBranchId || 'all'));
  const [employees, setEmployees] = useState([]);
  const hasInventoryRef = useRef(inventory.length > 0);

  // Load Metadata categories, colors, sizes
  const [metadataColors, setMetadataColors] = useState([]);
  const [metadataSizes, setMetadataSizes] = useState([]);

  useEffect(() => {
    const branchParam = activeBranchId && activeBranchId !== 'all' ? `?branch_id=${activeBranchId}` : '';
    api.get(`/inventory/metadata${branchParam}`)
      .then((meta) => {
        if (meta?.categories && Array.isArray(meta.categories)) {
          const counts = meta?.categoryCounts || {};
          const active = meta.categories.filter((c) => {
            if (!c || c === 'الكل') return false;
            if (typeof counts[c] === 'number') {
              return counts[c] > 0;
            }
            return true;
          });
          setCategoriesList((prev) => Array.from(new Set(['الكل', ...active, ...prev.filter((c) => c !== 'الكل')])));
          setCategoryCounts(counts);
        }
        if (meta?.colors && Array.isArray(meta.colors)) {
          setMetadataColors(meta.colors);
        }
        if (meta?.sizes && Array.isArray(meta.sizes)) {
          setMetadataSizes(meta.sizes);
        }
      })
      .catch(() => {});
  }, [activeBranchId]);
  const [settings, setSettings] = useState({
    store_name: 'Bebyoon Center',
    store_phone: '',
    store_address: '',
    cashier_footer: 'شكراً لزيارتكم',
  });
  const [nextOrderId, setNextOrderId] = useState('...');
  const [loadingInventory, setLoadingInventory] = useState(false);

  // Determine the effective branch for cashier checkout & invoice generation
  const effectiveBranchId = useMemo(() => {
    if (activeBranchId && activeBranchId !== 'all') {
      return activeBranchId.toString();
    }
    if (user?.branch_id) {
      return user.branch_id.toString();
    }
    const defaultRetailBranch = branches.find((b) => !b.is_main_warehouse) || branches[0];
    return defaultRetailBranch ? defaultRetailBranch.id.toString() : '1';
  }, [activeBranchId, user?.branch_id, branches]);
  const isAllBranches = !activeBranchId || activeBranchId === 'all';
  const activeBranchIdStr = activeBranchId != null ? activeBranchId.toString() : '';
  const activeBranchName = useMemo(() => {
    if (activeBranch?.name) return activeBranch.name;
    if (isAllBranches) return 'فرعك';
    return branches.find((b) => String(b.id) === activeBranchIdStr)?.name || 'فرعك';
  }, [activeBranch?.name, isAllBranches, branches, activeBranchIdStr]);
  const [searchQuery, setSearchQuery] = useState('');
  const [, startTransition] = useTransition();
  const handleSearchDebouncedChange = useCallback((val) => {
    startTransition(() => {
      setSearchQuery(val);
    });
  }, []);
  const [selectedCategory, setSelectedCategory] = useState('الكل');
  const defaultStockFilter = activeBranchId && activeBranchId !== 'all' ? 'in_branch' : 'all';
  const [stockFilter, setStockFilter] = useState(() => (activeBranchId && activeBranchId !== 'all' ? 'in_branch' : 'all'));

  // Sync stockFilter when activeBranchId changes
  useEffect(() => {
    if (activeBranchId && activeBranchId !== 'all') {
      setStockFilter('in_branch');
    } else {
      setStockFilter(defaultStockFilter);
    }
  }, [activeBranchId]);
  const [selectedSize, setSelectedSize] = useState('all');
  const [selectedColor, setSelectedColor] = useState('all');
  const [sortBy, setSortBy] = useState('default'); // 'default' | 'stock_desc' | 'stock_asc' | 'price_asc' | 'price_desc' | 'name_asc'

  // Checkout Modal State
  const [showCheckoutModal, setShowCheckoutModal] = useState(false);
  const [checkoutBranchId, setCheckoutBranchId] = useState('');
  const [checkoutSubmitting, setCheckoutSubmitting] = useState(false);
  const [customerName, setCustomerName] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [selectedCustomerWallet, setSelectedCustomerWallet] = useState(0);
  const [saveChangeToWallet, setSaveChangeToWallet] = useState(false);
  const debouncedCustomerPhone = useDebounce(customerPhone, 300);
  const [sellerId, setSellerId] = useState('');
  const [paymentMethod, setPaymentMethod] = useState('cash'); // 'cash' | 'bank_transfer' | 'card' | 'wallet' | 'debt'
  const [paidAmount, setPaidAmount] = useState('');
  const [isSplitPayment, setIsSplitPayment] = useState(false);
  const [splitCalcMode, setSplitCalcMode] = useState('auto'); // 'auto' | 'manual'
  const [splitMethod1, setSplitMethod1] = useState('cash');
  const [splitAmount1, setSplitAmount1] = useState('');
  const [splitMethod2, setSplitMethod2] = useState('bank_transfer');
  const [splitAmount2, setSplitAmount2] = useState('');
  const [needsAlteration, setNeedsAlteration] = useState(false);
  const [alterationDueDate, setAlterationDueDate] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() + 2);
    return d.toISOString().split('T')[0];
  });

  // Size selection modal state for products with multiple sizes
  const [showSizeModal, setShowSizeModal] = useState(false);
  const [pendingProduct, setPendingProduct] = useState(null);
  const [sizeBranchAvail, setSizeBranchAvail] = useState(null);
  const [sizeBranchLoading, setSizeBranchLoading] = useState(false);

  useEffect(() => {
    if (!showSizeModal || !pendingProduct?.id) {
      setSizeBranchAvail(null);
      return;
    }
    let cancelled = false;
    setSizeBranchLoading(true);
    api.get(`/inventory/${pendingProduct.id}/branch-availability`)
      .then((res) => {
        if (!cancelled) setSizeBranchAvail(res?.data || res || null);
      })
      .catch(() => {
        if (!cancelled) setSizeBranchAvail(null);
      })
      .finally(() => {
        if (!cancelled) setSizeBranchLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [showSizeModal, pendingProduct?.id]);

  // Customer suggestions
  const [customerSuggestions, setCustomerSuggestions] = useState([]);
  const [showSuggestions, setShowSuggestions] = useState(false);

  // Invoice Receipt Modal State
  const [showInvoiceModal, setShowInvoiceModal] = useState(false);
  const [completedOrder, setCompletedOrder] = useState(null);

  // History Tab State
  const [historyOrders, setHistoryOrders] = useState([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyFilters, setHistoryFilters] = useState({
    id: searchParams.get('orderId') || '',
    customer: searchParams.get('customer') || '',
    phone: searchParams.get('phone') || '',
    date: '',
    status: '',
  });
  const [historyPagination, setHistoryPagination] = useState({
    page: 1,
    limit: 30,
    total: 0,
    totalPages: 1,
  });

  // Sync searchParams when navigating from Header search
  useEffect(() => {
    const tabParam = searchParams.get('tab');
    const orderIdParam = searchParams.get('orderId');
    const searchParam = searchParams.get('search');
    if (orderIdParam) {
      setActiveTab('history');
      setHistoryFilters((prev) => ({ ...prev, id: orderIdParam }));
    } else if (tabParam) {
      setActiveTab(tabParam);
    }
    if (searchParam) {
      setSearchQuery(searchParam);
    }
  }, [searchParams]);

  // Pay Remaining Modal State
  const [showPayRemainingModal, setShowPayRemainingModal] = useState(false);
  const [selectedOrderForPayment, setSelectedOrderForPayment] = useState(null);
  const [payRemainingAmount, setPayRemainingAmount] = useState('');
  const [payRemainingMethod, setPayRemainingMethod] = useState('cash');
  const [payRemainingSubmitting, setPayRemainingSubmitting] = useState(false);

  // Edit Invoice Password & Modal State
  const [showEditPasswordModal, setShowEditPasswordModal] = useState(false);
  const [editPasswordInput, setEditPasswordInput] = useState('');
  const [editPasswordError, setEditPasswordError] = useState('');
  const [editPasswordChecking, setEditPasswordChecking] = useState(false);
  const [showEditInvoiceModal, setShowEditInvoiceModal] = useState(false);
  const [selectedOrderForEdit, setSelectedOrderForEdit] = useState(null);
  const [editOrderData, setEditOrderData] = useState({
    customer_name: '',
    customer_phone: '',
    seller_id: '',
    payment_method: 'cash',
    paid_amount: 0,
    invoice_discount: 0,
    invoice_discount_type: 'amount',
    items: [],
  });
  const [editItemSearchQuery, setEditItemSearchQuery] = useState('');
  const [editItemSearchResults, setEditItemSearchResults] = useState([]);
  const [editPendingProduct, setEditPendingProduct] = useState(null);
  const [editSubmitting, setEditSubmitting] = useState(false);

  // Returns Tab State
  const [returnsList, setReturnsList] = useState([]);
  const [loadingReturns, setLoadingReturns] = useState(false);
  const [returnFilters, setReturnFilters] = useState({
    returnId: '',
    orderId: '',
    customer: '',
    phone: '',
    date: '',
  });
  const [returnsPagination, setReturnsPagination] = useState({
    page: 1,
    limit: 30,
    total: 0,
    totalPages: 1,
  });

  // Invoice Counter Reset State (Admin Only)
  const [showResetCounterConfirm, setShowResetCounterConfirm] = useState(false);
  const [resettingInvoiceCounter, setResettingInvoiceCounter] = useState(false);

  // Process Return Modal State
  const [showProcessReturnModal, setShowProcessReturnModal] = useState(false);
  const [returnOrderSearchQuery, setReturnOrderSearchQuery] = useState('');
  const [returnFoundOrders, setReturnFoundOrders] = useState([]);
  const [searchingReturnOrders, setSearchingReturnOrders] = useState(false);
  const [selectedReturnOrder, setSelectedReturnOrder] = useState(null);
  const [returnSelection, setReturnSelection] = useState({}); // { [itemId]: boolean }
  const [returnQuantities, setReturnQuantities] = useState({}); // { [itemId]: number }
  const [manualReturnAmount, setManualReturnAmount] = useState('');
  const [returnRefundMethod, setReturnRefundMethod] = useState('cash');
  const [returnPassword, setReturnPassword] = useState('');
  const [processReturnSubmitting, setProcessReturnSubmitting] = useState(false);

  // Return Details Modal & Return Receipt State
  const [showReturnDetailsModal, setShowReturnDetailsModal] = useState(false);
  const [selectedReturnDetails, setSelectedReturnDetails] = useState(null);
  const [showReturnReceiptModal, setShowReturnReceiptModal] = useState(false);
  const [completedReturn, setCompletedReturn] = useState(null);

  // Inter-branch Stock Request Modal
  const [showStockRequestModal, setShowStockRequestModal] = useState(false);
  const [requestProduct, setRequestProduct] = useState(null);
  const [requestPreselectedSize, setRequestPreselectedSize] = useState(null);

  // Refs
  const searchInputRef = useRef(null);
  const customerSearchTimeoutRef = useRef(null);
  const returnSearchTimeoutRef = useRef(null);

  // Clean up search debounce timers on unmount
  useEffect(() => {
    return () => {
      if (customerSearchTimeoutRef.current) clearTimeout(customerSearchTimeoutRef.current);
      if (returnSearchTimeoutRef.current) clearTimeout(returnSearchTimeoutRef.current);
    };
  }, []);

  // Save carts to localStorage
  useEffect(() => {
    try {
      localStorage.setItem('pos_cart_tabs', JSON.stringify(cartTabs));
      localStorage.setItem('pos_carts_data', JSON.stringify(carts));
    } catch {}
  }, [cartTabs, carts]);

  // Fetch initial lookups: settings, employees, next-order-id
  useEffect(() => {
    async function loadMetadata() {
      try {
        const nextIdUrl = `/next-order-id${effectiveBranchId ? `?branch_id=${effectiveBranchId}` : ''}`;
        const [settingsRes, nextIdRes] = await Promise.all([
          api.get('/public/settings').catch(() => null),
          api.get(nextIdUrl).catch(() => null),
        ]);
        if (settingsRes) {
          setSettings((prev) => ({ ...prev, ...settingsRes }));
        }
        if (nextIdRes?.next_id) {
          setNextOrderId(nextIdRes.next_id);
        }
      } catch {}
    }
    loadMetadata();
  }, [effectiveBranchId]);

  // Filter employees for checkout based on chosen checkout branch
  const checkoutEmployees = useMemo(() => {
    const targetBranch = checkoutBranchId || (activeBranchId !== 'all' ? activeBranchId : null);
    if (!targetBranch) return employees;
    const filtered = employees.filter((e) => !e.branch_id || e.branch_id.toString() === targetBranch.toString());
    return filtered.length > 0 ? filtered : employees;
  }, [employees, checkoutBranchId, activeBranchId]);

  // Fetch active checked-in employees for branch
  useEffect(() => {
    async function loadEmployees() {
      try {
        const branchParam = activeBranchId && activeBranchId !== 'all' ? `?branch_id=${activeBranchId}` : '';
        const data = await api.get(`/employees/active-sellers${branchParam}`);
        const list = Array.isArray(data) ? data : data?.employees || data?.data || [];
        setEmployees(list);
        if (list.length > 0) {
          setSellerId((prev) => (prev && list.some((e) => e.id.toString() === prev) ? prev : list[0].id.toString()));
        } else {
          setSellerId('');
        }
      } catch (err) {
        console.error('Failed to load active sellers:', err);
      }
    }
    loadEmployees();
  }, [activeBranchId]);

  useEffect(() => {
    hasInventoryRef.current = Array.isArray(inventory) && inventory.length > 0;
  }, [inventory]);

  // Fetch Inventory items with background revalidation & caching
  const fetchInventory = useCallback(async () => {
    try {
      if (!hasInventoryRef.current) {
        setLoadingInventory(true);
      }
      const query = new URLSearchParams();
      if (activeBranchId && activeBranchId !== 'all') {
        query.append('branch_id', activeBranchId);
      }
      // Always fetch full catalog for cashier to ensure instant offline-grade search and complete categories
      query.append('all', 'true');
      query.append('include_zero', 'true');
      const data = await api.get(`/inventory?${query.toString()}`);
      const items = Array.isArray(data) ? data : (data?.items || []);
      if (Array.isArray(items)) {
        setInventory(items);
        const cacheKey = `pos_catalog_${activeBranchId || 'all'}`;
        (async () => {
          await yieldToMain();
          try {
            sessionStorage.setItem(cacheKey, JSON.stringify(items));
          } catch {}
        })();
      }
    } catch (err) {
      console.error('Failed to load inventory:', err);
    } finally {
      setLoadingInventory(false);
    }
  }, [activeBranchId]);

  useEffect(() => {
    const branchKey = activeBranchId || 'all';
    if (mountedBranchCacheRef.current === branchKey) {
      return;
    }
    mountedBranchCacheRef.current = branchKey;
    const parsed = readPosCatalogCache(branchKey);
    if (parsed.length > 0) {
      setInventory(parsed);
      setLoadingInventory(false);
    } else {
      setInventory([]);
    }
  }, [activeBranchId]);

  useEffect(() => {
    fetchInventory();
    const handleSyncCompleted = () => {
      try {
        for (let idx = sessionStorage.length - 1; idx >= 0; idx--) {
          const k = sessionStorage.key(idx);
          if (k && k.startsWith('pos_catalog_')) sessionStorage.removeItem(k);
        }
      } catch {}
      fetchInventory();
    };
    window.addEventListener('elwazeer:sync-completed', handleSyncCompleted);
    return () => {
      window.removeEventListener('elwazeer:sync-completed', handleSyncCompleted);
    };
  }, [fetchInventory]);

  // Keep categories list up to date with active categories present in inventory
  useEffect(() => {
    if (inventory && Array.isArray(inventory)) {
      const activeCats = Array.from(
        new Set(
          inventory
            .filter((i) => !i.is_deleted)
            .map((i) => i.category && i.category.trim())
            .filter(Boolean)
        )
      ).sort();
      const hasSuits = activeCats.some((c) => c.toLowerCase().includes('suit') || c.includes('بدل'));
      const combined = ['الكل'];
      if (hasSuits) combined.push('بدل');
      combined.push(...activeCats.filter((c) => c !== 'بدل'));
      setCategoriesList(Array.from(new Set(combined)));
    }
  }, [inventory]);

  // Fallback selectedCategory if it no longer exists
  useEffect(() => {
    if (selectedCategory !== 'الكل' && !categoriesList.includes(selectedCategory)) {
      setSelectedCategory('الكل');
    }
  }, [categoriesList, selectedCategory]);

  // Extract all available sizes dynamically from inventory and metadata
  const availableSizes = useMemo(() => {
    const sizeSet = new Set();
    inventory.forEach((item) => {
      if (item.size_cut) sizeSet.add(String(item.size_cut).trim());
      if (item.size) sizeSet.add(String(item.size).trim());
      if (Array.isArray(item.sizes)) {
        item.sizes.forEach((s) => {
          if (s?.size_name) sizeSet.add(String(s.size_name).trim());
        });
      }
    });
    if (Array.isArray(metadataSizes)) {
      metadataSizes.forEach((s) => {
        if (s) sizeSet.add(String(s).trim());
      });
    }
    const cleanList = Array.from(sizeSet).filter(
      (s) => s && s !== '-' && s !== 'null' && s !== 'undefined'
    );
    return cleanList.sort((a, b) => {
      const numA = parseFloat(a);
      const numB = parseFloat(b);
      const isNumA = !isNaN(numA) && /^\d+(\.\d+)?$/.test(a);
      const isNumB = !isNaN(numB) && /^\d+(\.\d+)?$/.test(b);
      if (isNumA && isNumB) return numA - numB;
      if (isNumA && !isNumB) return -1;
      if (!isNumA && isNumB) return 1;
      return AR_COLLATOR.compare(a, b);
    });
  }, [inventory, metadataSizes]);

  // Extract all available colors dynamically from inventory and metadata
  const availableColors = useMemo(() => {
    const colorSet = new Set();
    inventory.forEach((item) => {
      if (item.color) colorSet.add(String(item.color).trim());
      if (Array.isArray(item.sizes)) {
        item.sizes.forEach((s) => {
          if (s?.color_name) colorSet.add(String(s.color_name).trim());
        });
      }
    });
    if (Array.isArray(metadataColors)) {
      metadataColors.forEach((c) => {
        if (c) colorSet.add(String(c).trim());
      });
    }
    const cleanList = Array.from(colorSet).filter(
      (c) => c && c !== '-' && c !== 'null' && c !== 'undefined'
    );
    return cleanList.sort((a, b) => AR_COLLATOR.compare(a, b));
  }, [inventory, metadataColors]);

  // O(1) lookup index for barcodes, product IDs, size row IDs, and exact names
  const inventoryIndex = useMemo(() => {
    const byId = new Map();
    const bySizeRowId = new Map();
    const byExactBarcode = new Map();
    const byExactName = new Map();

    for (const item of inventory) {
      if (!item) continue;
      const itemIdNum = Number(item.id);
      if (!Number.isNaN(itemIdNum) && !byId.has(itemIdNum)) {
        byId.set(itemIdNum, item);
      }
      const itemStock = Number(item.stock_level ?? item.total_stock ?? 0);

      if (item.name) {
        const nameKey = String(item.name).trim().toLowerCase();
        if (nameKey) {
          const existingByName = byExactName.get(nameKey);
          if (
            !existingByName ||
            (Number(existingByName.stock_level ?? existingByName.total_stock ?? 0) <= 0 && itemStock > 0)
          ) {
            byExactName.set(nameKey, item);
          }
        }
      }

      const sizes = Array.isArray(item.sizes) ? item.sizes : [];
      for (const s of sizes) {
        if (!s) continue;
        const sizeRowIdNum = Number(s.id);
        if (!Number.isNaN(sizeRowIdNum) && !bySizeRowId.has(sizeRowIdNum)) {
          bySizeRowId.set(sizeRowIdNum, item);
        }
        if (s.barcode) {
          const bKey = String(s.barcode).trim().toLowerCase();
          if (bKey) {
            const existing = byExactBarcode.get(bKey);
            if (!existing || (Number(existing.specificSize?.stock_level ?? 0) <= 0 && Number(s.stock_level ?? 0) > 0)) {
              byExactBarcode.set(bKey, { product: item, specificSize: s });
            }
          }
        }
      }

      const directCodes = [item.barcode, item.code];
      for (const rawCode of directCodes) {
        if (!rawCode) continue;
        const bKey = String(rawCode).trim().toLowerCase();
        if (!bKey) continue;
        const matchingSize = sizes.find((s) => s?.barcode && String(s.barcode).trim().toLowerCase() === bKey) || null;
        const existing = byExactBarcode.get(bKey);
        if (!existing || (!existing.specificSize && Number(existing.product.stock_level ?? 0) <= 0 && itemStock > 0)) {
          byExactBarcode.set(bKey, { product: item, specificSize: matchingSize });
        }
      }
    }

    return { byId, bySizeRowId, byExactBarcode, byExactName };
  }, [inventory]);

  // Pre-group models and precompute normalized search/filter metadata (runs ONLY on inventory/branch change)
  const groupedCatalog = useMemo(() => {
    const map = new Map();
    for (const item of inventory) {
      const nameKey = (item.name || '').trim().toLowerCase();
      const colorKey = (item.color || '').trim().toLowerCase();
      const catKey = (item.category || '').trim().toLowerCase();
      const priceKey = String(item.price || 0);
      const groupKey = `${nameKey}___${colorKey}___${catKey}___${priceKey}`;

      const itemSizes = Array.isArray(item.sizes) && item.sizes.length > 0 ? item.sizes : [];
      const baseSizeName = itemSizes[0]?.size_name || item.size_cut || item.size || null;

      const itemBranchStock = (() => {
        if (isAllBranches) {
          return Number(item.total_stock ?? item.stock_level ?? 0);
        }
        if (Array.isArray(item.available_branches)) {
          const match = item.available_branches.find((b) => String(b.branch_id) === activeBranchIdStr);
          if (match) return Number(match.stock_level || 0);
          return 0;
        }
        return Number(item.stock_level ?? 0);
      })();

      if (!map.has(groupKey)) {
        map.set(groupKey, {
          ...item,
          isGrouped: true,
          originalItems: [item],
          sizes:
            itemSizes.length > 1
              ? itemSizes.map((s) => ({
                  id: s.id || item.id,
                  inventory_id: item.id,
                  size_name: s.size_name,
                  stock_level: isAllBranches
                    ? Number(s.stock_level ?? 0)
                    : s.branch_id && String(s.branch_id) !== activeBranchIdStr
                    ? 0
                    : Number(s.stock_level ?? 0),
                  barcode: s.barcode || item.barcode,
                  color_name: s.color_name || item.color || '',
                }))
              : baseSizeName
              ? [
                  {
                    id: itemSizes[0]?.id || item.id,
                    inventory_id: item.id,
                    size_name: baseSizeName,
                    stock_level:
                      itemSizes[0] && itemSizes[0].stock_level !== undefined
                        ? Number(itemSizes[0].stock_level)
                        : itemBranchStock,
                    barcode: itemSizes[0]?.barcode || item.barcode,
                    color_name: itemSizes[0]?.color_name || item.color || '',
                  },
                ]
              : [],
          total_stock: Number(item.total_stock ?? item.stock_level ?? 0),
          stock_level: itemBranchStock,
          available_branches: Array.isArray(item.available_branches)
            ? item.available_branches.map((b) => ({ ...b, stock_level: Number(b.stock_level || 0) }))
            : [],
        });
      } else {
        const grouped = map.get(groupKey);
        grouped.originalItems.push(item);
        grouped.total_stock += Number(item.total_stock ?? item.stock_level ?? 0);
        grouped.stock_level += itemBranchStock;

        // Merge available branches cleanly without mutating source inventory objects
        if (Array.isArray(item.available_branches)) {
          for (const ab of item.available_branches) {
            const existingB = grouped.available_branches.find((b) => b.branch_id === ab.branch_id);
            if (existingB) {
              existingB.stock_level += Number(ab.stock_level || 0);
            } else {
              grouped.available_branches.push({ ...ab, stock_level: Number(ab.stock_level || 0) });
            }
          }
        }

        // Add sizes from merged item while preserving exact inventory_id
        const sizesToMerge =
          itemSizes.length > 0
            ? itemSizes.map((s) => ({
                id: s.id || item.id,
                inventory_id: item.id,
                size_name: s.size_name,
                stock_level: isAllBranches
                  ? Number(s.stock_level ?? 0)
                  : s.branch_id && String(s.branch_id) !== activeBranchIdStr
                  ? 0
                  : Number(s.stock_level ?? 0),
                barcode: s.barcode || item.barcode,
                color_name: s.color_name || item.color || '',
              }))
            : baseSizeName
            ? [
                {
                  id: item.id,
                  inventory_id: item.id,
                  size_name: baseSizeName,
                  stock_level: itemBranchStock,
                  barcode: item.barcode,
                  color_name: item.color || '',
                },
              ]
            : [];

        for (const sz of sizesToMerge) {
          if (!sz.size_name) continue;
          const szNameLower = String(sz.size_name || '').trim().toLowerCase();
          const szColorLower = String(sz.color_name || '').trim().toLowerCase();
          const existingSize = grouped.sizes.find(
            (s) =>
              String(s.size_name || '').trim().toLowerCase() === szNameLower &&
              String(s.color_name || '').trim().toLowerCase() === szColorLower
          );
          if (!existingSize) {
            grouped.sizes.push(sz);
          } else {
            if (Number(existingSize.stock_level || 0) <= 0 && Number(sz.stock_level || 0) > 0) {
              existingSize.inventory_id = sz.inventory_id;
              existingSize.id = sz.id;
              existingSize.barcode = sz.barcode || existingSize.barcode;
            }
            existingSize.stock_level += Number(sz.stock_level || 0);
          }
        }
      }
    }

    const result = Array.from(map.values());
    for (const prod of result) {
      if (Array.isArray(prod.sizes) && prod.sizes.length > 1) {
        prod.sizes.sort((a, b) => {
          const numA = parseFloat(a.size_name);
          const numB = parseFloat(b.size_name);
          if (!isNaN(numA) && !isNaN(numB)) return numA - numB;
          return AR_COLLATOR.compare(String(a.size_name), String(b.size_name));
        });
        prod._displaySizes = [...prod.sizes].sort((a, b) => {
          const aStock = Number(a.stock_level || 0) > 0 ? 1 : 0;
          const bStock = Number(b.stock_level || 0) > 0 ? 1 : 0;
          return bStock - aStock;
        });
      } else {
        prod._displaySizes = prod.sizes;
      }

      prod._catLower = (prod.category || '').trim().toLowerCase();
      prod._colorLower = (prod.color || '').trim().toLowerCase();
      prod._sizeLower = (prod.size_cut || prod.size || '').trim().toLowerCase();
      prod._branchStock = isAllBranches
        ? Number(prod.total_stock ?? prod.stock_level ?? 0)
        : Number(prod.stock_level ?? 0);

      const colorNamesSet = new Set();
      if (prod._colorLower) colorNamesSet.add(prod._colorLower);
      const sizeNamesSet = new Set();
      if (prod._sizeLower) sizeNamesSet.add(prod._sizeLower);
      const sizeStockMap = new Map();
      const searchTokens = new Set();

      if (prod.name) searchTokens.add(String(prod.name).toLowerCase());
      if (prod.category) searchTokens.add(String(prod.category).toLowerCase());
      if (prod.color) searchTokens.add(String(prod.color).toLowerCase());
      if (prod.size_cut) searchTokens.add(String(prod.size_cut).toLowerCase());
      if (prod.size) searchTokens.add(String(prod.size).toLowerCase());

      for (const orig of prod.originalItems) {
        if (orig.id != null) searchTokens.add(String(orig.id).toLowerCase());
        if (orig.barcode) searchTokens.add(String(orig.barcode).toLowerCase());
        if (orig.code) searchTokens.add(String(orig.code).toLowerCase());
      }

      if (Array.isArray(prod.sizes)) {
        for (const s of prod.sizes) {
          const sn = String(s.size_name || '').trim().toLowerCase();
          if (sn) {
            sizeNamesSet.add(sn);
            sizeStockMap.set(sn, (sizeStockMap.get(sn) || 0) + Number(s.stock_level ?? 0));
          }
          const cn = String(s.color_name || '').trim().toLowerCase();
          if (cn) colorNamesSet.add(cn);

          if (s.size_name) searchTokens.add(String(s.size_name).toLowerCase());
          if (s.color_name) searchTokens.add(String(s.color_name).toLowerCase());
          if (s.barcode) searchTokens.add(String(s.barcode).toLowerCase());
        }
      }

      prod._colorNamesSet = colorNamesSet;
      prod._sizeNamesSet = sizeNamesSet;
      prod._sizeStockMap = sizeStockMap;
      prod._searchBlob = Array.from(searchTokens).join('\n');
    }

    return result;
  }, [inventory, isAllBranches, activeBranchIdStr]);

  // Filter & sort pre-grouped catalog cleanly in O(N)
  const filteredProducts = useMemo(() => {
    const queryTerm = (searchQuery || '').trim().toLowerCase();
    const selCategory = (selectedCategory || 'الكل').trim().toLowerCase();
    const hasCategoryFilter = selCategory !== 'الكل' && selCategory !== 'all';
    const targetColor = selectedColor && selectedColor !== 'all' ? selectedColor.trim().toLowerCase() : '';
    const targetSize = selectedSize && selectedSize !== 'all' ? selectedSize.trim().toLowerCase() : '';

    const filteredList = groupedCatalog.filter((prod) => {
      // 1. Category Filter
      if (hasCategoryFilter) {
        const cat = prod._catLower;
        if (selCategory === 'بدل') {
          if (!cat.includes('suit') && !cat.includes('بدل')) return false;
        } else if (selCategory === 'formal suit' || selCategory === 'بدل رسمية') {
          if (cat !== 'formal suit' && !cat.includes('بدل رسمية')) return false;
        } else if (selCategory === 'tuxedo suit' || selCategory === 'بدل سموكن') {
          if (cat !== 'tuxedo suit' && !cat.includes('بدل سموكن')) return false;
        } else if (selCategory === 'casual suit' || selCategory === 'بدل كاجوال') {
          if (cat !== 'casual suit' && !cat.includes('بدل كاجوال')) return false;
        } else if (selCategory === 'suit' || selCategory === 'بدل عادية') {
          if (cat !== 'suit' && !cat.includes('بدل عادية')) return false;
        } else if (selCategory === 'kids' || selCategory === 'أطفال' || selCategory === 'اطفال') {
          if (cat !== 'kids' && !cat.includes('أطفال') && !cat.includes('اطفال')) return false;
        } else if (selCategory === 'wallet' || selCategory === 'محافظ') {
          if (cat !== 'wallet' && !cat.includes('محافظ') && !cat.includes('محفظ')) return false;
        } else if (selCategory === 'أخرى' || selCategory === 'اخري') {
          if (cat && !['أخرى', 'اخري', 'other', 'uncategorized'].includes(cat)) return false;
        } else if (cat !== selCategory) {
          return false;
        }
      }

      // 2. Search Query Filter
      if (queryTerm && !prod._searchBlob.includes(queryTerm)) {
        return false;
      }

      // 3. Color Filter
      if (targetColor && prod._colorLower !== targetColor && !prod._colorNamesSet.has(targetColor)) {
        return false;
      }

      // 4. Size Filter
      if (targetSize && prod._sizeLower !== targetSize && !prod._sizeNamesSet.has(targetSize)) {
        return false;
      }

      // 5. Stock Filter
      const branchStock = prod._branchStock;
      if (stockFilter === 'in_branch') {
        if (targetSize && prod._sizeStockMap.has(targetSize)) {
          if (prod._sizeStockMap.get(targetSize) > 0) return true;
          if (queryTerm && Number(prod.total_stock ?? 0) > 0) return true;
          return false;
        }
        if (branchStock > 0) return true;
        if (queryTerm && Number(prod.total_stock ?? 0) > 0) return true;
        return false;
      }

      if (stockFilter === 'in_any_branch') {
        return Number(prod.total_stock ?? prod.stock_level ?? 0) > 0;
      }

      if (stockFilter === 'out_of_stock') {
        if (targetSize && prod._sizeStockMap.has(targetSize)) {
          return prod._sizeStockMap.get(targetSize) <= 0;
        }
        return branchStock <= 0;
      }

      if (stockFilter === 'low_stock') {
        const minLevel = Number(prod.min_stock_level ?? 5);
        return branchStock > 0 && branchStock <= minLevel;
      }

      return true;
    });

    // 6. Sorting (copy only when sorting so groupedCatalog isn't mutated)
    if (sortBy === 'default') return filteredList;

    const sorted = [...filteredList];
    if (sortBy === 'stock_desc') {
      sorted.sort((a, b) => b._branchStock - a._branchStock);
    } else if (sortBy === 'stock_asc') {
      sorted.sort((a, b) => a._branchStock - b._branchStock);
    } else if (sortBy === 'price_asc') {
      sorted.sort((a, b) => Number(a.price || 0) - Number(b.price || 0));
    } else if (sortBy === 'price_desc') {
      sorted.sort((a, b) => Number(b.price || 0) - Number(a.price || 0));
    } else if (sortBy === 'name_asc') {
      sorted.sort((a, b) => AR_COLLATOR.compare(String(a.name || ''), String(b.name || '')));
    }

    return sorted;
  }, [groupedCatalog, selectedCategory, searchQuery, selectedColor, selectedSize, stockFilter, sortBy]);

  const gridResetKey = useMemo(
    () => `${searchQuery}\0${selectedCategory}\0${stockFilter}\0${selectedSize}\0${selectedColor}\0${sortBy}\0${activeBranchId || 'all'}`,
    [searchQuery, selectedCategory, stockFilter, selectedSize, selectedColor, sortBy, activeBranchId]
  );

  const hasActiveFilters = useMemo(() => {
    return (
      (selectedCategory && selectedCategory !== 'الكل' && selectedCategory !== 'all') ||
      stockFilter !== defaultStockFilter ||
      selectedSize !== 'all' ||
      selectedColor !== 'all' ||
      sortBy !== 'default' ||
      searchQuery.trim() !== ''
    );
  }, [selectedCategory, stockFilter, defaultStockFilter, selectedSize, selectedColor, sortBy, searchQuery]);

  const resetAllFilters = useCallback(() => {
    setSelectedCategory('الكل');
    setStockFilter(defaultStockFilter);
    setSelectedSize('all');
    setSelectedColor('all');
    setSortBy('default');
    setSearchQuery('');
  }, [defaultStockFilter]);

  const totalMatchingPieces = useMemo(() => {
    return filteredProducts.reduce((sum, p) => {
      const stock = isAllBranches ? Number(p.total_stock ?? p.stock_level ?? 0) : Number(p.stock_level ?? 0);
      return sum + Math.max(0, stock);
    }, 0);
  }, [filteredProducts, isAllBranches]);

  // Helper to resolve inventory product for any cart item (O(1) via inventoryIndex)
  const findProductForCartItem = useCallback(
    (item) => {
      if (!item) return null;
      const targetId = Number(item.productId || item.id);
      const direct = inventoryIndex.byId.get(targetId);
      if (direct) return direct;
      const bySize = inventoryIndex.bySizeRowId.get(Number(item.id));
      if (bySize) return bySize;
      if (item.barcode) {
        const byBarcode = inventoryIndex.byExactBarcode.get(String(item.barcode).trim().toLowerCase());
        if (byBarcode?.product) return byBarcode.product;
      }
      if (item.name) {
        const byName = inventoryIndex.byExactName.get(String(item.name).trim().toLowerCase());
        if (byName) return byName;
      }
      return null;
    },
    [inventoryIndex]
  );

  // Helper to get available stock for current branch or globally with color awareness
  const getProductAvailableStock = useCallback(
    (product, sizeName = null, colorName = null) => {
      if (!product) return 0;

      if (Array.isArray(product.sizes) && product.sizes.length > 0) {
        if (sizeName) {
          const cleanSize = String(sizeName).trim().toLowerCase();
          const cleanColor = colorName ? String(colorName).trim().toLowerCase() : null;

          // 1. Try exact match on size + color
          if (cleanColor) {
            const matchBoth = product.sizes.find(
              (s) =>
                String(s.size_name || '').trim().toLowerCase() === cleanSize &&
                String(s.color_name || '').trim().toLowerCase() === cleanColor
            );
            if (matchBoth && matchBoth.stock_level !== undefined) {
              return Number(matchBoth.stock_level || 0);
            }
          }

          // 2. Try match on size name alone
          const matchingSizes = product.sizes.filter(
            (s) => String(s.size_name || '').trim().toLowerCase() === cleanSize
          );
          if (matchingSizes.length > 0) {
            const sumStock = matchingSizes.reduce((sum, s) => sum + Number(s.stock_level || 0), 0);
            if (sumStock > 0) return sumStock;
            // If branch stock exists on the product itself and no size rows carry stock, use branch stock
            const isAllB = !activeBranchId || activeBranchId === 'all';
            const totalSizesStock = product.sizes.reduce((sum, s) => sum + Number(s.stock_level || 0), 0);
            const fallbackBranch = isAllB
              ? Number(product.total_stock ?? product.stock_level ?? 0)
              : Number(product.stock_level ?? 0);
            if (totalSizesStock === 0 && fallbackBranch > 0) return fallbackBranch;
            return sumStock;
          }
        }
      }

      const isAll = !activeBranchId || activeBranchId === 'all';
      const baseStock = isAll
        ? Number(product.total_stock ?? product.stock_level ?? 0)
        : Number(product.stock_level ?? 0);

      if (baseStock > 0) return baseStock;

      if (Array.isArray(product.sizes) && product.sizes.length > 0) {
        const sizesSum = product.sizes.reduce((sum, s) => sum + Number(s.stock_level || 0), 0);
        if (sizesSum > 0) return sizesSum;
      }

      return 0;
    },
    [activeBranchId]
  );

  // Stock Transfer Request
  const openStockRequestModal = useCallback((product, preselectedSize = null) => {
    setRequestProduct(product);
    setRequestPreselectedSize(preselectedSize);
    setShowStockRequestModal(true);
  }, []);

  // Add Item to Current Cart with optional selectedSize
  const addToCart = useCallback(
    (product, selectedSize = null, selectedSizeObj = null) => {
      let itemSize = selectedSize;
      let chosenBarcode = product.barcode;

      if (selectedSizeObj) {
        itemSize = selectedSizeObj.size_name;
        if (selectedSizeObj.barcode) chosenBarcode = selectedSizeObj.barcode;
      } else if (itemSize && Array.isArray(product.sizes)) {
        const foundSize = product.sizes.find(
          (s) => String(s.size_name || '').trim().toLowerCase() === String(itemSize).trim().toLowerCase()
        );
        if (foundSize && foundSize.barcode) {
          chosenBarcode = foundSize.barcode;
        }
      }

      if (!itemSize) {
        if (product.sizes && Array.isArray(product.sizes) && product.sizes.length === 1) {
          itemSize = product.sizes[0].size_name;
          if (product.sizes[0].barcode) chosenBarcode = product.sizes[0].barcode;
        } else {
          itemSize = product.size_cut || product.size || '';
        }
      }

      const itemColor = selectedSizeObj?.color_name || product.color || '';
      let targetInventoryId = Number(selectedSizeObj?.inventory_id || product.id);
      if (Array.isArray(product.originalItems) && product.originalItems.length > 1 && !selectedSizeObj?.inventory_id) {
        const firstInStock = product.originalItems.find((orig) => Number(orig.stock_level || 0) > 0);
        if (firstInStock) targetInventoryId = Number(firstInStock.id);
      }
      const availableStock = getProductAvailableStock(product, itemSize, itemColor);
      if (availableStock <= 0) {
        playErrorSound();
        const branchName = activeBranchName || 'فرعك';
        toast.error(
          `عفواً، الصنف "${product.name}"${itemSize ? ` مقاس (${itemSize})` : ''} غير متوفر في ${branchName} (0) ولا يمكن ضربه بالفاتورة.`
        );
        return;
      }

      const cartItemId = `${targetInventoryId}_${itemSize || 'default'}_${itemColor}`;
      const targetCartId = activeCartIdRef.current;

      setCarts((prev) => {
        const items = prev[targetCartId] || [];
        const existingIndex = items.findIndex((i) =>
          i.cartItemId
            ? i.cartItemId === cartItemId
            : Number(i.productId || i.id) === Number(product.id) &&
              (i.size || '') === (itemSize || '') &&
              (i.color || '') === itemColor
        );

        if (existingIndex > -1) {
          const currentQty = items[existingIndex].quantity;
          if (currentQty + 1 > availableStock) {
            playErrorSound();
            toast.warning(`الكمية المتاحة في المخزون لهذا الصنف هي ${availableStock} قطعة فقط.`);
            return prev;
          }
          const updated = [...items];
          updated[existingIndex] = {
            ...updated[existingIndex],
            quantity: currentQty + 1,
          };
          playBeep();
          return { ...prev, [targetCartId]: updated };
        } else {
          const newItem = {
            cartItemId,
            id: targetInventoryId,
            productId: targetInventoryId,
            size_row_id: selectedSizeObj?.id || null,
            name: product.name,
            category: product.category || '',
            barcode: chosenBarcode || product.barcode,
            price: Number(product.price || 0),
            color: itemColor,
            size: itemSize,
            image_url: product.image_url || '',
            quantity: 1,
            discount: 0,
            discount_type: 'amount',
            maxStock: availableStock,
          };
          playBeep();
          return { ...prev, [targetCartId]: [...items, newItem] };
        }
      });
    },
    [activeBranchName, getProductAvailableStock, toast]
  );

  // Barcode Scan / Exact Match on Enter (O(1) local index + fast server fallback)
  const handleBarcodeSubmit = useCallback(
    async (rawCode) => {
      const code = String(rawCode || '').trim();
      if (!code) return false;
      const codeLower = code.toLowerCase();

      const indexedHit = inventoryIndex.byExactBarcode.get(codeLower);
      let matched = indexedHit?.product || inventoryIndex.byExactName.get(codeLower) || null;
      let specificSize = indexedHit?.specificSize || null;

      if (!matched) {
        try {
          const directRes = await api.get(
            `/inventory?barcode=${encodeURIComponent(code)}&exact_barcode=true&limit=5&branch_id=${activeBranchId || 'all'}&include_zero=true`
          );
          const found = Array.isArray(directRes) ? directRes[0] : directRes?.items?.[0];
          if (found) {
            matched = found;
            specificSize = Array.isArray(found.sizes)
              ? found.sizes.find((s) => s.barcode && String(s.barcode).trim().toLowerCase() === codeLower) || null
              : null;
          }
        } catch {}
      } else if (!specificSize && Array.isArray(matched.sizes)) {
        specificSize =
          matched.sizes.find((s) => s.barcode && String(s.barcode).trim().toLowerCase() === codeLower) || null;
      }

      if (matched) {
        const availableStock = getProductAvailableStock(matched);
        if (availableStock <= 0) {
          playErrorSound();
          const branchName = activeBranchName || 'فرعك';
          if (transferBranches.length > 1 && canRequestBranchStock) {
            toast.info(`غير متوفر في ${branchName} (0) — تم فتح نافذة طلبه من الفروع الأخرى 🚚`);
            openStockRequestModal(matched, specificSize || null);
            return true;
          }
          toast.error(`عفواً، الصنف "${matched.name}" غير متوفر في ${branchName} (0) ولا يمكن ضربه بالفاتورة.`);
          return false;
        }

        if (specificSize) {
          const sizeStock = Number(specificSize.stock_level ?? 0);
          if (sizeStock <= 0) {
            playErrorSound();
            if (transferBranches.length > 1 && canRequestBranchStock) {
              toast.info(`المقاس "${specificSize.size_name}" غير متوفر بفرعك — تم فتح نافذة طلبه من الفروع الأخرى 🚚`);
              openStockRequestModal(matched, specificSize);
              return true;
            }
            toast.error(`عفواً، المقاس "${specificSize.size_name}" (${specificSize.color_name || ''}) نفد من المخزون.`);
            return false;
          }
          addToCart(matched, specificSize.size_name, specificSize);
          return true;
        }

        if (matched.sizes && Array.isArray(matched.sizes) && matched.sizes.length > 1) {
          const hasAnyInStock = matched.sizes.some((s) => Number(s.stock_level || 0) > 0);
          if (!hasAnyInStock) {
            playErrorSound();
            if (transferBranches.length > 1 && canRequestBranchStock) {
              toast.info(`جميع مقاسات "${matched.name}" نفدت بفرعك — تم فتح نافذة طلبها من الفروع الأخرى 🚚`);
              openStockRequestModal(matched, null);
              return true;
            }
            toast.error(`عفواً، جميع مقاسات الصنف "${matched.name}" نفدت من المخزون.`);
            return false;
          }
          setPendingProduct(matched);
          setShowSizeModal(true);
          return true;
        } else {
          addToCart(matched);
          return true;
        }
      } else {
        playErrorSound();
        toast.warning(`لم يتم العثور على منتج بهذا الباركود: ${code}`);
        return false;
      }
    },
    [
      inventoryIndex,
      activeBranchId,
      activeBranchName,
      transferBranches.length,
      canRequestBranchStock,
      getProductAvailableStock,
      openStockRequestModal,
      addToCart,
      toast,
    ]
  );

  // Handler when clicking a product card in POS
  const handleProductCardClick = useCallback(
    (product) => {
      const availableStock = getProductAvailableStock(product);
      const hasInOtherBranch =
        Array.isArray(product.available_branches) &&
        product.available_branches.some(
          (b) => String(b.branch_id) !== activeBranchIdStr && Number(b.stock_level || 0) > 0
        );
      if (availableStock <= 0) {
        if (transferBranches.length > 1 && canRequestBranchStock && hasInOtherBranch) {
          openStockRequestModal(product);
          return;
        }
        playErrorSound();
        const branchName = activeBranchName || 'فرعك';
        toast.error(`عفواً، الصنف "${product.name}" غير متوفر في ${branchName} (0) ولا يمكن ضربه بالفاتورة.`);
        return;
      }

      if (product.sizes && Array.isArray(product.sizes) && product.sizes.length > 1) {
        const hasAnyInStock = product.sizes.some((s) => Number(s.stock_level || 0) > 0);
        if (!hasAnyInStock) {
          if (transferBranches.length > 1 && canRequestBranchStock && hasInOtherBranch) {
            openStockRequestModal(product);
            return;
          }
          playErrorSound();
          toast.error(`عفواً، جميع مقاسات الصنف "${product.name}" نفدت من المخزون ولا يمكن ضربه بالفاتورة.`);
          return;
        }
        setPendingProduct(product);
        setShowSizeModal(true);
      } else {
        addToCart(product);
      }
    },
    [
      activeBranchIdStr,
      activeBranchName,
      transferBranches.length,
      canRequestBranchStock,
      getProductAvailableStock,
      openStockRequestModal,
      addToCart,
      toast,
    ]
  );

  const handleProductSizeClick = useCallback(
    (product, sizeObj) => {
      if (Number(sizeObj?.stock_level || 0) > 0) {
        addToCart(product, sizeObj.size_name, sizeObj);
      } else {
        playErrorSound();
        toast.warning(`المقاس ${sizeObj?.size_name || ''} غير متوفر بالفرع حالياً`);
      }
    },
    [addToCart, toast]
  );

  const handleShowAllSizes = useCallback((product) => {
    setPendingProduct(product);
    setShowSizeModal(true);
  }, []);

  const updateQuantity = (cartKey, delta) => {
    setCarts((prev) => {
      const items = prev[activeCartId] || [];
      const updated = items
        .map((item) => {
          const matches =
            (item.cartItemId && item.cartItemId === cartKey) ||
            (!item.cartItemId && (item.id === cartKey || item.productId === cartKey));
          if (matches) {
            if (delta > 0) {
              const prod = findProductForCartItem(item);
              const maxStock = getProductAvailableStock(prod, item.size, item.color) || item.maxStock || Infinity;
              if (item.quantity + delta > maxStock) {
                playErrorSound();
                toast.warning(`الكمية المتاحة في المخزون هي ${maxStock} قطعة فقط.`);
                return item;
              }
            }
            const newQty = item.quantity + delta;
            return newQty > 0 ? { ...item, quantity: newQty } : null;
          }
          return item;
        })
        .filter(Boolean);
      return { ...prev, [activeCartId]: updated };
    });
  };

  const removeFromCart = (cartKey) => {
    setCarts((prev) => ({
      ...prev,
      [activeCartId]: (prev[activeCartId] || []).filter(
        (i) =>
          !(
            (i.cartItemId && i.cartItemId === cartKey) ||
            (!i.cartItemId && (i.id === cartKey || i.productId === cartKey))
          )
      ),
    }));
  };

  const updateItemDiscount = (cartKey, discountVal, discountType = 'amount') => {
    setCarts((prev) => {
      const items = prev[activeCartId] || [];
      const updated = items.map((item) => {
        const matches = (item.cartItemId && item.cartItemId === cartKey) || (!item.cartItemId && item.id === cartKey);
        if (matches) {
          const val = Math.max(0, Number(discountVal) || 0);
          return { ...item, discount: val, discount_type: discountType };
        }
        return item;
      });
      return { ...prev, [activeCartId]: updated };
    });
  };

  const clearCurrentCart = () => {
    if (currentCart.length === 0) return;
    setCarts((prev) => ({ ...prev, [activeCartId]: [] }));
    setInvoiceDiscounts((prev) => ({
      ...prev,
      [activeCartId]: { value: 0, type: 'amount' },
    }));
  };

  // Add / Switch / Remove Cart Tabs
  const addCartTab = () => {
    const nextId = Math.max(...cartTabs.map((t) => t.id), 0) + 1;
    const newTab = { id: nextId, name: `عميل ${nextId}` };
    setCartTabs((prev) => [...prev, newTab]);
    setActiveCartId(nextId);
  };

  const removeCartTab = (tabId, e) => {
    e.stopPropagation();
    if (cartTabs.length <= 1) return;
    const nextTabs = cartTabs.filter((t) => t.id !== tabId);
    setCartTabs(nextTabs);
    if (activeCartId === tabId) {
      setActiveCartId(nextTabs[0].id);
    }
    setCarts((prev) => {
      const copy = { ...prev };
      delete copy[tabId];
      return copy;
    });
  };

  // Calculations
  const subtotal = useMemo(() => {
    return currentCart.reduce((sum, item) => sum + item.price * item.quantity, 0);
  }, [currentCart]);

  const itemsDiscountTotal = useMemo(() => {
    return currentCart.reduce((sum, item) => {
      const disc = Number(item.discount || 0);
      if (item.discount_type === 'percent') {
        return sum + (item.price * item.quantity * disc) / 100;
      }
      return sum + disc;
    }, 0);
  }, [currentCart]);

  const invoiceDiscountTotal = useMemo(() => {
    const val = Number(currentDiscount.value || 0);
    if (currentDiscount.type === 'percent') {
      return ((subtotal - itemsDiscountTotal) * val) / 100;
    }
    return val;
  }, [subtotal, itemsDiscountTotal, currentDiscount]);

  const totalDiscount = itemsDiscountTotal + invoiceDiscountTotal;
  const grandTotal = Math.max(0, subtotal - totalDiscount);

  // Customer Search suggestions (debounced)
  const searchCustomers = (phoneOrName) => {
    if (customerSearchTimeoutRef.current) {
      clearTimeout(customerSearchTimeoutRef.current);
    }
    if (!phoneOrName || phoneOrName.length < 2) {
      setCustomerSuggestions([]);
      setShowSuggestions(false);
      return;
    }
    customerSearchTimeoutRef.current = setTimeout(async () => {
      try {
        const branchParam = activeBranchId && activeBranchId !== 'all' ? `&branch_id=${activeBranchId}` : '';
        const data = await api.get(`/customers?search=${encodeURIComponent(phoneOrName)}${branchParam}`);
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
      setSelectedCustomerWallet(0);
      return;
    }
    let isCurrent = true;
    const fetchCustomers = async () => {
      try {
        const branchParam = activeBranchId && activeBranchId !== 'all' ? `&branch_id=${activeBranchId}` : '';
        const data = await api.get(`/customers?search=${encodeURIComponent(debouncedCustomerPhone)}${branchParam}`);
        if (!isCurrent) return;
        const list = Array.isArray(data) ? data : (data?.customers || data?.data || data?.items || []);
        setCustomerSuggestions(list);
        setShowSuggestions(list.length > 0);
        const exact = list.find((c) => String(c.phone || '').trim() === debouncedCustomerPhone.trim());
        setSelectedCustomerWallet(exact ? Number(exact.wallet_balance || 0) : 0);
      } catch {
        if (isCurrent) setCustomerSuggestions([]);
      }
    };
    fetchCustomers();
    return () => {
      isCurrent = false;
    };
  }, [debouncedCustomerPhone, activeBranchId]);

  // Open Checkout Modal
  const openCheckout = () => {
    if (!isAdmin && !hasPermission('pos.sales.create')) {
      toast.error('غير مصرح لك بإنشاء فواتير مبيعات');
      return;
    }
    if (currentCart.length === 0) {
      toast.warning('السلة فارغة! برجاء إضافة منتجات أولاً');
      return;
    }

    for (const item of currentCart) {
      const prod = findProductForCartItem(item);
      const available = getProductAvailableStock(prod, item.size, item.color);
      if (available <= 0) {
        playErrorSound();
        const branchName = branches.find((b) => b.id.toString() === activeBranchId?.toString())?.name || 'فرعك الحالي';
        const otherWithStock = (prod?.available_branches || [])
          .filter((b) => Number(b.stock_level || 0) > 0 && b.branch_id.toString() !== activeBranchId?.toString())
          .map((b) => `${b.branch_name} (${b.stock_level} قطعة)`)
          .join('، ');

        const errorMsg = otherWithStock
          ? `لا يمكن المتابعة: الصنف "${item.name}" غير متوفر في ${branchName} حالياً، ولكنه متوفر في: ${otherWithStock}. يرجى التبديل للفرع المتوفر به الصنف.`
          : `لا يمكن المتابعة: الصنف "${item.name}" غير متوفر بالمخزون حالياً`;

        toast.error(errorMsg);
        return;
      }
      if (item.quantity > available) {
        playErrorSound();
        toast.error(`لا يمكن المتابعة: كمية الصنف "${item.name}" (${item.quantity}) تتجاوز المتاح بالمخزون (${available})`);
        return;
      }
    }

    let targetBranch = activeBranchId && activeBranchId !== 'all' ? activeBranchId : effectiveBranchId;
    if (!activeBranchId || activeBranchId === 'all') {
      for (const item of currentCart) {
        const prod = findProductForCartItem(item);
        const branchWithStock = prod?.available_branches?.find((b) => Number(b.stock_level || 0) >= item.quantity);
        if (branchWithStock) {
          targetBranch = branchWithStock.branch_id.toString();
          break;
        }
      }
    }
    setCheckoutBranchId(targetBranch ? targetBranch.toString() : '1');

    setPaidAmount(paymentMethod === 'debt' ? '0' : grandTotal.toString());
    setIsSplitPayment(false);
    setSplitCalcMode('auto');
    setSplitMethod1('cash');
    setSplitAmount1('');
    setSplitMethod2('bank_transfer');
    setSplitAmount2('');
    setShowCheckoutModal(true);
  };

  // Submit Order / Checkout
  const handleCheckoutSubmit = async (e) => {
    e.preventDefault();
    if (!customerName.trim() || !customerPhone.trim()) {
      toast.error('الرجاء إدخال اسم ورقم هاتف العميل');
      return;
    }
    if (!sellerId) {
      toast.error('الرجاء اختيار الموظف البائع');
      return;
    }

    for (const item of currentCart) {
      const prod = findProductForCartItem(item);
      const available = getProductAvailableStock(prod, item.size, item.color);
      if (available <= 0 || item.quantity > available) {
        playErrorSound();
        toast.error(`لا يمكن إتمام الفاتورة: الصنف "${item.name}" غير متوفر بالكمية المطلوبة (المتاح: ${available})`);
        return;
      }
    }

    let finalPaid = Number(paidAmount) || 0;
    let finalMethod = paymentMethod;
    let splitsJson = null;
    let pCash = 0;
    let pBank = 0;
    let pCard = 0;
    let pWallet = 0;
    let pCustomerCredit = 0;

    if (isSplitPayment) {
      const a1 = Math.max(0, Number(splitAmount1) || 0);
      const a2 = Math.max(0, Number(splitAmount2) || 0);
      if (a1 <= 0 && a2 <= 0) {
        toast.error('يرجى إدخال مبلغ واحد على الأقل أكبر من صفر في الدفع المجزأ');
        return;
      }
      if (splitMethod1 === splitMethod2) {
        toast.error('لا يمكن اختيار نفس طريقة الدفع مرتين في الدفع المجزأ');
        return;
      }

      if (splitMethod1 === 'cash') pCash += a1;
      else if (splitMethod1 === 'bank_transfer') pBank += a1;
      else if (splitMethod1 === 'card') pCard += a1;
      else if (splitMethod1 === 'wallet') pWallet += a1;
      else if (splitMethod1 === 'customer_credit') pCustomerCredit += a1;

      if (splitMethod2 === 'cash') pCash += a2;
      else if (splitMethod2 === 'bank_transfer') pBank += a2;
      else if (splitMethod2 === 'card') pCard += a2;
      else if (splitMethod2 === 'wallet') pWallet += a2;
      else if (splitMethod2 === 'customer_credit') pCustomerCredit += a2;

      finalPaid = pCash + pBank + pCard + pWallet + pCustomerCredit;
      const splitsArray = [];
      if (a1 > 0) splitsArray.push({ method: splitMethod1, amount: a1 });
      if (a2 > 0) splitsArray.push({ method: splitMethod2, amount: a2 });
      const remainingAfterSplit = Math.max(0, grandTotal - finalPaid);
      if (remainingAfterSplit > 0 && splitMethod1 !== 'debt' && splitMethod2 !== 'debt') {
        splitsArray.push({ method: 'debt', amount: remainingAfterSplit });
      }
      finalMethod = splitsArray.length > 1 ? 'split' : (splitsArray[0]?.method || 'debt');
      splitsJson = splitsArray.length > 0 ? JSON.stringify(splitsArray) : null;
    } else {
      if (paymentMethod === 'cash') pCash = finalPaid;
      else if (paymentMethod === 'bank_transfer') pBank = finalPaid;
      else if (paymentMethod === 'card') pCard = finalPaid;
      else if (paymentMethod === 'wallet') pWallet = finalPaid;
      else if (paymentMethod === 'customer_credit') pCustomerCredit = finalPaid;
      else if (paymentMethod === 'debt' && finalPaid > 0) {
        // Any upfront deposit on a deferred invoice goes into drawer cash
        pCash = finalPaid;
      }
    }

    if (pCustomerCredit > 0 && pCustomerCredit > selectedCustomerWallet + 0.01) {
      toast.error(`رصيد محفظة العميل غير كافٍ (المتاح: ${selectedCustomerWallet.toLocaleString()} ج.م)`);
      return;
    }

    const change = Math.max(0, finalPaid - grandTotal);
    const shouldSaveChangeToWallet = Boolean(saveChangeToWallet && change > 0 && customerPhone.trim());
    if (!shouldSaveChangeToWallet) {
      if (isSplitPayment) {
        if (change > 0 && change > pCash) {
          toast.error('لا يمكن صرف باقي نقدي يتجاوز المبلغ النقدي المستلم من العميل');
          return;
        }
      } else if (paymentMethod !== 'cash' && change > 0) {
        toast.error('لا يمكن صرف باقي نقدي لعمليات الدفع غير النقدية');
        return;
      }
    }
    const sellerObj = employees.find((e) => e.id.toString() === sellerId?.toString());
    const chosenBranchId =
      checkoutBranchId && checkoutBranchId !== 'all'
        ? Number(checkoutBranchId)
        : activeBranchId && activeBranchId !== 'all'
        ? Number(activeBranchId)
        : Number(sellerObj?.branch_id || effectiveBranchId || 1);

    setCheckoutSubmitting(true);
    try {
      const payload = {
        customer_name: customerName.trim(),
        customer_phone: customerPhone.trim(),
        branch_id: chosenBranchId,
        seller_id: Number(sellerId),
        payment_method: finalMethod,
        payment_splits: splitsJson,
        cash_amount: pCash,
        bank_transfer_amount: pBank,
        card_amount: pCard,
        wallet_amount: pWallet,
        total_amount: grandTotal,
        paid_amount: finalPaid,
        change_amount: shouldSaveChangeToWallet ? 0 : change,
        save_change_to_wallet: shouldSaveChangeToWallet,
        invoice_discount: invoiceDiscountTotal,
        invoice_discount_type: currentDiscount.type,
        items: currentCart.map((i) => {
          const prod = findProductForCartItem(i);
          return {
            id: Number(i.productId || i.id || prod?.id),
            size: i.size || null,
            color: i.color || null,
            quantity: i.quantity,
            price: i.price,
            discount: i.discount || 0,
            discount_type: i.discount_type || 'amount',
          };
        }),
        needs_alteration: needsAlteration,
        alteration_due_date: needsAlteration ? alterationDueDate : null,
      };

      const res = await api.post('/orders', payload);

      if (shouldSaveChangeToWallet && Number(res?.wallet_credit_added || 0) > 0) {
        toast.success(`تم حفظ الفاتورة وترحيل ${Number(res.wallet_credit_added).toLocaleString()} ج.م لمحفظة العميل! 👛`);
      } else {
        toast.success('تم تسجيل وحفظ الفاتورة بنجاح! 🎉');
      }
      setSaveChangeToWallet(false);
      setSelectedCustomerWallet(0);
      setShowCheckoutModal(false);

      const actualBranchId = res.branchId || res.branch_id || chosenBranchId || user?.branch_id;
      const chosenBranchObj = branches.find((b) => b.id?.toString() === actualBranchId?.toString());
      setCompletedOrder({
        order_number: res.branchInvoiceNumber || res.branch_invoice_number || res.order_number || res.orderId || res.id || nextOrderId,
        created_at: new Date().toISOString(),
        customer_name: customerName.trim(),
        customer_phone: customerPhone.trim(),
        seller_name: employees.find((e) => e.id.toString() === sellerId)?.name || 'الكاشير',
        branch_id: actualBranchId,
        branch_name:
          chosenBranchObj?.name ||
          (activeBranchId && activeBranchId !== 'all'
            ? branches.find((b) => b.id.toString() === activeBranchId.toString())?.name
            : '') ||
          settings.store_name ||
          '',
        branch_logo: chosenBranchObj?.logo_url,
        subtotal,
        discount: totalDiscount,
        total_amount: grandTotal,
        paid_amount: finalPaid,
        change_amount: shouldSaveChangeToWallet ? 0 : change,
        payment_method: finalMethod,
        payment_splits: splitsJson,
        cash_amount: pCash,
        bank_transfer_amount: pBank,
        card_amount: pCard,
        wallet_amount: pWallet,
        customer_credit_amount: pCustomerCredit,
        wallet_overpayment_amount: res?.wallet_credit_added || 0,
        customer_wallet_balance: res?.customer_wallet_balance ?? null,
        items: currentCart.map((i) => ({
          name: i.name,
          category: i.category,
          barcode: i.barcode || '',
          color: i.color || '',
          size: i.size,
          quantity: i.quantity,
          price: i.price,
          price_at_time: i.price,
          discount: i.discount || 0,
          discount_type: i.discount_type || 'amount',
        })),
      });

      clearCurrentCart();

      const nextIdUrl = `/next-order-id${effectiveBranchId ? `?branch_id=${effectiveBranchId}` : ''}`;
      try {
        for (let idx = sessionStorage.length - 1; idx >= 0; idx--) {
          const k = sessionStorage.key(idx);
          if (k && k.startsWith('pos_catalog_')) sessionStorage.removeItem(k);
        }
      } catch {}
      const nextIdRes = await api.get(nextIdUrl).catch(() => null);
      if (nextIdRes?.next_id) setNextOrderId(nextIdRes.next_id);
      fetchInventory();

      setShowInvoiceModal(true);
    } catch (err) {
      toast.error(err.message || 'فشل إتمام الطلب، يرجى المحاولة مرة أخرى');
    } finally {
      setCheckoutSubmitting(false);
    }
  };

  // Helpers to update filters and reset pagination to page 1
  const updateHistoryFilter = (key, value) => {
    setHistoryFilters((prev) => ({ ...prev, [key]: value }));
    setHistoryPagination((prev) => ({ ...prev, page: 1 }));
  };

  const updateReturnFilter = (key, value) => {
    setReturnFilters((prev) => ({ ...prev, [key]: value }));
    setReturnsPagination((prev) => ({ ...prev, page: 1 }));
  };

  // Load Sales History with multi-filters
  const fetchHistory = useCallback(async (silent = false) => {
    try {
      if (!silent) setHistoryLoading(true);
      const query = new URLSearchParams();
      if (activeBranchId && activeBranchId !== 'all') {
        query.append('branch_id', activeBranchId);
      }
      if (historyFilters.id) query.append('id', historyFilters.id);
      if (historyFilters.customer) query.append('customer', historyFilters.customer);
      if (historyFilters.phone) query.append('phone', historyFilters.phone);
      if (historyFilters.date) query.append('date', historyFilters.date);
      if (historyFilters.status) query.append('status', historyFilters.status);

      query.append('page', historyPagination.page.toString());
      query.append('limit', historyPagination.limit.toString());

      const data = await api.get(`/orders?${query.toString()}`);
      const list = Array.isArray(data) ? data : (data?.orders || data?.items || data?.data || []);
      setHistoryOrders(list);

      if (data?.pagination) {
        setHistoryPagination((prev) => ({
          ...prev,
          total: data.pagination.total ?? prev.total,
          totalPages: data.pagination.totalPages || 1,
        }));
      } else if (typeof data?.total === 'number') {
        setHistoryPagination((prev) => ({
          ...prev,
          total: data.total,
          totalPages: Math.max(1, Math.ceil(data.total / (prev.limit || 30))),
        }));
      }
    } catch (err) {
      console.error('Failed to load history:', err);
    } finally {
      if (!silent) setHistoryLoading(false);
    }
  }, [activeBranchId, historyFilters, historyPagination.page, historyPagination.limit]);

  useEffect(() => {
    if (activeTab !== 'history') return;
    fetchHistory();
    const handleSyncCompleted = () => {
      fetchHistory(true);
    };
    window.addEventListener('elwazeer:sync-completed', handleSyncCompleted);
    return () => window.removeEventListener('elwazeer:sync-completed', handleSyncCompleted);
  }, [activeTab, fetchHistory]);

  // Load Returns History
  const fetchReturns = useCallback(async (silent = false) => {
    try {
      if (!silent) setLoadingReturns(true);
      const query = new URLSearchParams();
      if (activeBranchId && activeBranchId !== 'all') {
        query.append('branch_id', activeBranchId);
      }
      if (returnFilters.returnId) {
        query.append('returnId', returnFilters.returnId);
        query.append('return_id', returnFilters.returnId);
      }
      if (returnFilters.orderId) {
        query.append('orderId', returnFilters.orderId);
        query.append('order_id', returnFilters.orderId);
      }
      if (returnFilters.customer) query.append('customer', returnFilters.customer);
      if (returnFilters.phone) query.append('phone', returnFilters.phone);
      if (returnFilters.date) query.append('date', returnFilters.date);

      query.append('page', returnsPagination.page.toString());
      query.append('limit', returnsPagination.limit.toString());

      const data = await api.get(`/returns?${query.toString()}`);
      const list = Array.isArray(data) ? data : (data?.returns || data?.items || data?.data || []);
      setReturnsList(list);

      if (data?.pagination) {
        setReturnsPagination((prev) => ({
          ...prev,
          total: data.pagination.total ?? prev.total,
          totalPages: data.pagination.totalPages || 1,
        }));
      } else if (typeof data?.total === 'number') {
        setReturnsPagination((prev) => ({
          ...prev,
          total: data.total,
          totalPages: Math.max(1, Math.ceil(data.total / (prev.limit || 30))),
        }));
      }
    } catch (err) {
      console.error('Failed to load returns:', err);
    } finally {
      if (!silent) setLoadingReturns(false);
    }
  }, [activeBranchId, returnFilters, returnsPagination.page, returnsPagination.limit]);

  useEffect(() => {
    if (activeTab !== 'returns') return;
    fetchReturns();
    const handleSyncCompleted = () => {
      fetchReturns(true);
    };
    window.addEventListener('elwazeer:sync-completed', handleSyncCompleted);
    return () => window.removeEventListener('elwazeer:sync-completed', handleSyncCompleted);
  }, [activeTab, fetchReturns]);

  // Pay Remaining Logic
  const openPayRemainingModal = (order) => {
    setSelectedOrderForPayment(order);
    const remaining = Math.max(0, Number(order.total_amount || 0) - Number(order.paid_amount || 0));
    setPayRemainingAmount(remaining.toString());
    setPayRemainingMethod('cash');
    setShowPayRemainingModal(true);
  };

  const handlePayRemainingSubmit = async (e) => {
    e.preventDefault();
    if (!selectedOrderForPayment) return;
    const amount = Number(payRemainingAmount);
    if (!amount || amount <= 0) {
      toast.warning('يرجى إدخال مبلغ صالح للدفع');
      return;
    }

    try {
      setPayRemainingSubmitting(true);
      await api.post(`/orders/${selectedOrderForPayment.id}/pay-remaining`, {
        amount,
        payment_method: payRemainingMethod,
      });

      toast.success('تم تسجيل سداد المبلغ بنجاح! 💰');
      setShowPayRemainingModal(false);
      fetchHistory();
    } catch (err) {
      toast.error(err.message || 'فشل تسجيل الدفعة');
    } finally {
      setPayRemainingSubmitting(false);
    }
  };

  // Edit Invoice Logic
  const loadOrderIntoEditModal = async (order, verifiedPassword = '') => {
    const details = await api.get(`/orders/${order.id}/details`);
    const fullOrder = details?.order || details?.data || details || order;
    let rawItems = details?.items || details?.data?.items || fullOrder?.items || order?.items || [];
    if (typeof rawItems === 'string') {
      try { rawItems = JSON.parse(rawItems); } catch { rawItems = []; }
    }
    const orderItems = Array.isArray(rawItems) ? rawItems : [];

    // Parse existing payment_splits or synthesize from breakdown columns for split orders
    let parsedSplits = [];
    const rawSplits = fullOrder.payment_splits ?? order?.payment_splits;
    if (Array.isArray(rawSplits)) {
      parsedSplits = rawSplits;
    } else if (typeof rawSplits === 'string' && rawSplits.trim()) {
      try {
        const tmp = JSON.parse(rawSplits);
        if (Array.isArray(tmp)) parsedSplits = tmp;
      } catch {}
    }
    parsedSplits = parsedSplits
      .map((s) => ({
        method: s.method === 'visa' ? 'card' : (s.method === 'instapay' ? 'bank_transfer' : (s.method || 'cash')),
        amount: Number(s.amount || 0),
      }))
      .filter((s) => s.amount > 0);

    const methodVal = fullOrder.payment_method || 'cash';
    if (methodVal === 'split' && parsedSplits.length === 0) {
      const synthesized = [];
      if (Number(fullOrder.cash_amount || 0) > 0) synthesized.push({ method: 'cash', amount: Number(fullOrder.cash_amount) });
      if (Number(fullOrder.card_amount || 0) > 0) synthesized.push({ method: 'card', amount: Number(fullOrder.card_amount) });
      if (Number(fullOrder.bank_transfer_amount || 0) > 0) synthesized.push({ method: 'bank_transfer', amount: Number(fullOrder.bank_transfer_amount) });
      if (Number(fullOrder.wallet_amount || 0) > 0) synthesized.push({ method: 'wallet', amount: Number(fullOrder.wallet_amount) });
      const remDebt = Math.max(0, Number(fullOrder.total_amount || 0) - Number(fullOrder.paid_amount || 0));
      if (remDebt > 0) synthesized.push({ method: 'debt', amount: remDebt });
      parsedSplits = synthesized.length > 0
        ? synthesized
        : [{ method: 'cash', amount: Number(fullOrder.paid_amount ?? fullOrder.total_amount ?? 0) }];
    }

    setEditOrderData({
      invoice_edit_password: verifiedPassword,
      customer_name: fullOrder.customer_name || '',
      customer_phone: fullOrder.customer_phone || '',
      seller_id: (fullOrder.seller_id ?? '').toString(),
      payment_method: methodVal,
      paid_amount: Number(fullOrder.paid_amount ?? fullOrder.total_amount ?? 0),
      payment_splits: parsedSplits,
      invoice_discount: Number(fullOrder.invoice_discount ?? fullOrder.discount ?? 0),
      invoice_discount_type: fullOrder.invoice_discount_type || 'amount',
      items: orderItems.map((item) => ({
        inventory_id: item.inventory_id || item.id,
        name: item.name || item.product_name || `صنف #${item.inventory_id || item.id}`,
        color: item.color || '',
        size: item.size || item.size_cut || '',
        size_cut: item.size_cut || item.size || '',
        quantity: Number(item.quantity || 1),
        price_at_time: Number(item.price_at_time || item.price || 0),
        discount: Number(item.discount || 0),
        discount_type: item.discount_type || 'amount',
      })),
    });

    setShowEditInvoiceModal(true);
  };

  const openEditInvoicePasswordPrompt = async (order) => {
    setSelectedOrderForEdit(order);
    setEditPasswordInput('');
    setEditPasswordError('');
    try {
      const statusRes = await api.get('/sensitive-passwords/status');
      const status = statusRes?.data || statusRes || {};
      if (status?.invoice_edit && status.invoice_edit.configured === false) {
        await loadOrderIntoEditModal(order, '');
        return;
      }
    } catch {
      // Fallback to password modal if status check fails
    }
    setShowEditPasswordModal(true);
  };

  const handleVerifyEditPassword = async (e) => {
    e.preventDefault();
    if (!editPasswordInput) {
      setEditPasswordError('يرجى إدخال كلمة المرور');
      return;
    }
    try {
      setEditPasswordChecking(true);
      setEditPasswordError('');
      await api.post('/verify-invoice-edit-password', { password: editPasswordInput });

      // Password valid -> load order details and open edit invoice modal
      setShowEditPasswordModal(false);
      await loadOrderIntoEditModal(selectedOrderForEdit, editPasswordInput);
    } catch (err) {
      setEditPasswordError(err.message || 'كلمة المرور غير صحيحة');
    } finally {
      setEditPasswordChecking(false);
    }
  };

  // Edit invoice items operations
  const updateEditItemQty = (index, delta) => {
    setEditOrderData((prev) => {
      const items = [...prev.items];
      const newQty = items[index].quantity + delta;
      if (newQty <= 0) return prev;
      items[index] = { ...items[index], quantity: newQty };
      return { ...prev, items };
    });
  };

  const updateEditItemField = (index, field, value) => {
    setEditOrderData((prev) => {
      const items = [...prev.items];
      items[index] = { ...items[index], [field]: value };
      return { ...prev, items };
    });
  };

  const removeEditItem = (index) => {
    setEditOrderData((prev) => ({
      ...prev,
      items: prev.items.filter((_, i) => i !== index),
    }));
  };

  const addEditItemFromSearch = (product, selectedSize = null, selectedColor = null) => {
    if (selectedSize === null && Array.isArray(product.sizes) && product.sizes.length > 0) {
      setEditPendingProduct(product);
      setEditItemSearchQuery('');
      setEditItemSearchResults([]);
      return;
    }
    const prodSize = selectedSize !== null ? String(selectedSize) : (product.size || product.size_cut || '');
    const prodColor = selectedColor !== null ? String(selectedColor) : (product.color || '');
    setEditOrderData((prev) => {
      const existsIndex = prev.items.findIndex(
        (i) =>
          Number(i.inventory_id) === Number(product.id)
          && (i.size || '') === prodSize
          && (i.color || '') === prodColor
      );
      if (existsIndex > -1) {
        const copy = [...prev.items];
        copy[existsIndex] = { ...copy[existsIndex], quantity: copy[existsIndex].quantity + 1 };
        return { ...prev, items: copy };
      }
      return {
        ...prev,
        items: [
          ...prev.items,
          {
            inventory_id: product.id,
            name: product.name,
            color: prodColor,
            size: prodSize,
            size_cut: prodSize,
            quantity: 1,
            price_at_time: Number(product.price || 0),
            discount: 0,
            discount_type: 'amount',
          },
        ],
      };
    });
    setEditPendingProduct(null);
    setEditItemSearchQuery('');
    setEditItemSearchResults([]);
  };

  // Calculate totals in edit modal (mirrors backend sales.service.js)
  const editSubtotal = useMemo(() => {
    return editOrderData.items.reduce((sum, item) => {
      const gross = Number(item.price_at_time || 0) * Number(item.quantity || 1);
      const discVal = Math.max(0, Number(item.discount || 0));
      const lineDisc = item.discount_type === 'percent'
        ? (gross * discVal) / 100
        : Math.min(gross, discVal);
      return sum + Math.max(0, gross - lineDisc);
    }, 0);
  }, [editOrderData.items]);

  const editTotal = useMemo(() => {
    const disc = Math.max(0, Number(editOrderData.invoice_discount || 0));
    if (editOrderData.invoice_discount_type === 'percent') {
      return Math.max(0, editSubtotal - (editSubtotal * disc) / 100);
    }
    return Math.max(0, editSubtotal - Math.min(editSubtotal, disc));
  }, [editSubtotal, editOrderData.invoice_discount, editOrderData.invoice_discount_type]);

  // Edit invoice split payment helpers
  const computeEditSplitsPaid = (splits) => {
    return (splits || []).reduce((sum, s) => {
      if (s.method === 'debt') return sum;
      return sum + Math.max(0, Number(s.amount || 0));
    }, 0);
  };

  const updateEditSplitRow = (index, field, value) => {
    setEditOrderData((prev) => {
      const nextSplits = [...(prev.payment_splits || [])];
      nextSplits[index] = {
        ...nextSplits[index],
        [field]: field === 'amount' ? (value === '' ? '' : Math.max(0, Number(value))) : value,
      };
      return {
        ...prev,
        payment_splits: nextSplits,
        paid_amount: computeEditSplitsPaid(nextSplits),
      };
    });
  };

  const addEditSplitRow = () => {
    setEditOrderData((prev) => {
      const currentSplits = prev.payment_splits || [];
      const currentAssigned = currentSplits.reduce((sum, s) => sum + Math.max(0, Number(s.amount || 0)), 0);
      const remaining = Math.max(0, editTotal - currentAssigned);
      const usedMethods = new Set(currentSplits.map((s) => s.method));
      const fallbackMethod = ['card', 'bank_transfer', 'cash', 'wallet', 'debt'].find((m) => !usedMethods.has(m)) || 'cash';
      const nextSplits = [...currentSplits, { method: fallbackMethod, amount: remaining }];
      return {
        ...prev,
        payment_splits: nextSplits,
        paid_amount: computeEditSplitsPaid(nextSplits),
      };
    });
  };

  const removeEditSplitRow = (index) => {
    setEditOrderData((prev) => {
      const nextSplits = (prev.payment_splits || []).filter((_, i) => i !== index);
      return {
        ...prev,
        payment_splits: nextSplits,
        paid_amount: computeEditSplitsPaid(nextSplits),
      };
    });
  };

  const handleSaveEditInvoice = async (e) => {
    e.preventDefault();
    if (editOrderData.items.length === 0) {
      toast.warning('يجب أن تحتوي الفاتورة على صنف واحد على الأقل');
      return;
    }

    let validSplits = [];
    if (editOrderData.payment_method === 'split') {
      validSplits = (editOrderData.payment_splits || [])
        .map((s) => ({ method: s.method || 'cash', amount: Math.max(0, Number(s.amount || 0)) }))
        .filter((s) => s.amount > 0);
      if (validSplits.length === 0) {
        toast.warning('يرجى إدخال دفعة واحدة على الأقل بقيمة أكبر من صفر في الدفع المجزأ');
        return;
      }
    }

    try {
      setEditSubmitting(true);
      const paidVal = editOrderData.payment_method === 'split'
        ? computeEditSplitsPaid(validSplits)
        : Math.max(0, Number(editOrderData.paid_amount || 0));
      await api.put(`/orders/${selectedOrderForEdit.id}`, {
        invoice_edit_password: editOrderData.invoice_edit_password || editPasswordInput,
        items: editOrderData.items.map((it) => ({
          inventory_id: it.inventory_id,
          quantity: it.quantity,
          price_at_time: it.price_at_time,
          discount: Number(it.discount || 0),
          discount_type: it.discount_type || 'amount',
          size: it.size || it.size_cut || null,
          color: it.color || null,
        })),
        customer_name: editOrderData.customer_name,
        customer_phone: editOrderData.customer_phone,
        seller_id: editOrderData.seller_id ? Number(editOrderData.seller_id) : null,
        payment_method: editOrderData.payment_method,
        payment_splits: editOrderData.payment_method === 'split' ? validSplits : [],
        paid_amount: paidVal,
        change_amount: Math.max(0, paidVal - editTotal),
        invoice_discount: Number(editOrderData.invoice_discount || 0),
        invoice_discount_type: editOrderData.invoice_discount_type || 'amount',
        total_amount: editTotal,
      });

      toast.success('تم تحديث الفاتورة والمخزون بنجاح! ✏️');
      setShowEditInvoiceModal(false);
      try {
        for (let i = sessionStorage.length - 1; i >= 0; i--) {
          const k = sessionStorage.key(i);
          if (k && k.startsWith('pos_catalog_')) sessionStorage.removeItem(k);
        }
      } catch {}
      fetchInventory();
      fetchHistory();
    } catch (err) {
      toast.error(err.message || 'فشل تحديث الفاتورة');
    } finally {
      setEditSubmitting(false);
    }
  };

  // Search orders for Return (debounced)
  const handleSearchReturnOrders = (query) => {
    setReturnOrderSearchQuery(query);
    if (returnSearchTimeoutRef.current) {
      clearTimeout(returnSearchTimeoutRef.current);
    }
    if (!query || !query.trim().length) {
      setReturnFoundOrders([]);
      return;
    }
    returnSearchTimeoutRef.current = setTimeout(async () => {
      try {
        setSearchingReturnOrders(true);
        const branchParam = activeBranchId && activeBranchId !== 'all' ? `&branch_id=${activeBranchId}` : '';
        const data = await api.get(`/orders/search?query=${encodeURIComponent(query)}${branchParam}`);
        setReturnFoundOrders(Array.isArray(data) ? data : (data?.orders || data?.items || data?.data || []));
      } catch {
        setReturnFoundOrders([]);
      } finally {
        setSearchingReturnOrders(false);
      }
    }, 300);
  };

  // Helper to calculate exact financial details for returning an item
  const getItemReturnFinancials = (order, item) => {
    if (!order || !item) return { origPrice: 0, unitDiscount: 0, effectiveUnitPrice: 0, netPaidTotal: 0 };
    const origPrice = Number(item.price_at_time || item.price || 0);
    const origQty = Math.max(1, Number(item.quantity || 1));
    const itemTotal = origPrice * origQty;

    // Item-level discount
    const itemDiscVal = Math.max(0, Number(item.discount || 0));
    const isItemPercent = item.discount_type === 'percent' || item.discount_type === 'percentage';
    let itemDiscountAmount = 0;
    if (itemDiscVal > 0) {
      itemDiscountAmount = isItemPercent
        ? (itemTotal * itemDiscVal) / 100
        : Math.min(itemTotal, itemDiscVal);
    }
    const itemLineNet = Math.max(0, itemTotal - itemDiscountAmount);

    // Invoice-level discount distribution
    let orderItemsNetSubtotal = 0;
    (order.items || []).forEach((it) => {
      const p = Number(it.price_at_time || it.price || 0);
      const q = Math.max(1, Number(it.quantity || 1));
      const dVal = Math.max(0, Number(it.discount || 0));
      const isP = it.discount_type === 'percent' || it.discount_type === 'percentage';
      const lDisc = dVal > 0 ? (isP ? (p * q * dVal) / 100 : Math.min(p * q, dVal)) : 0;
      orderItemsNetSubtotal += Math.max(0, p * q - lDisc);
    });

    const invDiscVal = Math.max(0, Number(order.invoice_discount || 0));
    const isInvPercent = order.invoice_discount_type === 'percent' || order.invoice_discount_type === 'percentage';
    let invDiscountTotal = 0;
    if (invDiscVal > 0) {
      invDiscountTotal = isInvPercent
        ? (orderItemsNetSubtotal * invDiscVal) / 100
        : Math.min(orderItemsNetSubtotal, invDiscVal);
    }

    const invoiceDiscountRatio = orderItemsNetSubtotal > 0 ? (invDiscountTotal / orderItemsNetSubtotal) : 0;
    const itemInvoiceDiscShare = itemLineNet * invoiceDiscountRatio;

    const totalItemDiscount = itemDiscountAmount + itemInvoiceDiscShare;
    const netPaidTotal = Math.max(0, itemTotal - totalItemDiscount);
    const effectiveUnitPrice = origQty > 0 ? Math.round((netPaidTotal / origQty) * 100) / 100 : origPrice;
    const unitDiscount = Math.max(0, Math.round((origPrice - effectiveUnitPrice) * 100) / 100);

    return {
      origPrice,
      origQty,
      itemDiscountAmount,
      itemInvoiceDiscShare,
      totalItemDiscount,
      unitDiscount,
      effectiveUnitPrice,
      netPaidTotal,
    };
  };

  // Stable unique key per order line item for partial returns (never mix with inventory_id)
  const getReturnItemKey = (item, idx) => {
    if (item?.order_item_id != null && item.order_item_id !== '') {
      return `oi_${item.order_item_id}`;
    }
    return `inv_${item?.inventory_id ?? item?.id ?? ''}_${item?.size || item?.size_cut || ''}_${item?.color || ''}_${idx}`;
  };

  const formatInvoiceNumber = (order) => {
    if (!order) return '';
    const num = order.branch_invoice_number || order.id;
    return order.order_source === 'rental_sale' ? `RENT#${num}` : `#${num}`;
  };

  // Select an order to return
  const selectOrderForReturn = async (order) => {
    try {
      let fullOrder = order;
      try {
        const details = await api.get(`/orders/${order.id}/details`);
        let rawItems = details?.items || order?.items || [];
        if (typeof rawItems === 'string') {
          try { rawItems = JSON.parse(rawItems); } catch { rawItems = []; }
        }
        const normalizedItems = Array.isArray(rawItems)
          ? rawItems.map((it) => ({
              ...it,
              // /orders/:id/details returns oi.id as `id`
              order_item_id: it.order_item_id ?? (details?.items ? it.id : null),
            }))
          : [];
        fullOrder = { ...order, ...(details || {}), items: normalizedItems };
      } catch (e) {
        let rawItems = order?.items || [];
        if (typeof rawItems === 'string') {
          try { rawItems = JSON.parse(rawItems); } catch { rawItems = []; }
        }
        fullOrder = { ...order, items: Array.isArray(rawItems) ? rawItems : [] };
      }
      setSelectedReturnOrder(fullOrder);

      // Pre-initialize return quantities strictly under getReturnItemKey(item, idx)
      const initialQtys = {};
      const initialSelection = {};
      (fullOrder.items || []).forEach((item, idx) => {
        const itemKey = getReturnItemKey(item, idx);
        const availableQty = Math.max(0, Number(item.quantity || 1) - Number(item.returned_quantity || 0));
        initialQtys[itemKey] = availableQty;
        initialSelection[itemKey] = availableQty > 0;
      });
      setReturnQuantities(initialQtys);
      setReturnSelection(initialSelection);
      setManualReturnAmount('');

      // Auto-detect refund method from original order payment method
      const origMethod = (fullOrder.payment_method || '').toLowerCase();
      if (origMethod.includes('card') || origMethod.includes('visa')) {
        setReturnRefundMethod('card');
      } else if (origMethod.includes('wallet') || origMethod.includes('vodafone')) {
        setReturnRefundMethod('wallet');
      } else if (origMethod.includes('bank') || origMethod.includes('instapay')) {
        setReturnRefundMethod('bank_transfer');
      } else {
        setReturnRefundMethod('cash');
      }
    } catch (err) {
      toast.error('تعذر تحميل تفاصيل الفاتورة للإرجاع');
    }
  };

  // Calculate return refund amount based on actual net price paid
  const calculatedReturnAmount = useMemo(() => {
    if (!selectedReturnOrder || !selectedReturnOrder.items) return 0;
    let sum = 0;
    selectedReturnOrder.items.forEach((item, idx) => {
      const itemKey = getReturnItemKey(item, idx);
      if (returnSelection[itemKey]) {
        const qty = Number(returnQuantities[itemKey] || 0);
        const financials = getItemReturnFinancials(selectedReturnOrder, item);
        sum += financials.effectiveUnitPrice * qty;
      }
    });
    return Math.round(sum * 100) / 100;
  }, [selectedReturnOrder, returnSelection, returnQuantities]);

  const finalReturnRefund = manualReturnAmount !== '' ? Number(manualReturnAmount) : calculatedReturnAmount;

  // Reset Invoice Counter (Admin Only)
  const confirmResetInvoiceCounter = async () => {
    try {
      setResettingInvoiceCounter(true);
      const chosenBranchId = activeBranchId && activeBranchId !== 'all' ? Number(activeBranchId) : branches[0]?.id || 1;
      const res = await api.post('/orders/reset-counter', { branch_id: chosenBranchId });
      toast.success(res.message || 'تم تصفير عداد الفواتير بنجاح! ستبدأ الفاتورة القادمة من #1 🔄');
      setShowResetCounterConfirm(false);
      const nextIdUrl = `/next-order-id${chosenBranchId ? `?branch_id=${chosenBranchId}` : ''}`;
      const nextRes = await api.get(nextIdUrl);
      if (nextRes && nextRes.next_id) {
        setNextOrderId(nextRes.next_id);
      } else {
        setNextOrderId(1);
      }
    } catch (err) {
      toast.error(err.message || 'فشل تصفير عداد الفواتير');
    } finally {
      setResettingInvoiceCounter(false);
    }
  };

  // Submit Process Return
  const handleSubmitReturn = async (e) => {
    e.preventDefault();
    if (!selectedReturnOrder) return;

    const selectedReturnEntries = (selectedReturnOrder.items || [])
      .map((item, idx) => ({ item, idx, key: getReturnItemKey(item, idx) }))
      .filter(({ key }) => Boolean(returnSelection[key]) && Number(returnQuantities[key] || 0) > 0);

    const returnItems = selectedReturnEntries.map(({ item, key }) => {
      const financials = getItemReturnFinancials(selectedReturnOrder, item);
      const chosenQty = Number(returnQuantities[key] || 0);
      return {
        order_item_id: item.order_item_id ?? null,
        id: item.inventory_id || item.id,
        size: item.size || item.size_cut || null,
        color: item.color || null,
        quantity: chosenQty,
        price: financials.effectiveUnitPrice,
      };
    });

    if (returnItems.length === 0) {
      toast.warning('يرجى تحديد صنف واحد على الأقل لإرجاعه');
      return;
    }

    if (!isAdmin && !returnPassword.trim()) {
      toast.warning('كلمة سر المرتجعات مطلوبة لإتمام عملية الاسترجاع');
      return;
    }

    try {
      setProcessReturnSubmitting(true);
      const chosenBranchId = activeBranchId && activeBranchId !== 'all' ? Number(activeBranchId) : selectedReturnOrder.branch_id || branches[0]?.id || 1;

      const payload = {
        order_id: selectedReturnOrder.id,
        branch_id: chosenBranchId,
        seller_id: Number(sellerId) || selectedReturnOrder.seller_id,
        total_return_amount: finalReturnRefund,
        refund_method: returnRefundMethod,
        items: returnItems,
      };

      if (returnPassword.trim()) {
        payload.return_password = returnPassword.trim();
      }

      const res = await api.post('/returns', payload, {
        headers: returnPassword.trim() ? { 'x-return-password': returnPassword.trim() } : {},
      });

      toast.success('تم تسجيل وحفظ المرتجع بنجاح! 🔄');
      setShowProcessReturnModal(false);
      setReturnPassword('');

      const chosenBranchObj = branches.find((b) => b.id.toString() === chosenBranchId.toString());
      setCompletedReturn({
        return_id: res.returnId || res.id,
        original_order_id: selectedReturnOrder.id,
        original_order_number: formatInvoiceNumber(selectedReturnOrder).replace(/^#/, ''),
        refund_method: returnRefundMethod,
        created_at: new Date().toISOString(),
        customer_name: selectedReturnOrder.customer_name || 'عميل نقدي',
        customer_phone: selectedReturnOrder.customer_phone || '-',
        seller_name: employees.find((e) => e.id.toString() === sellerId)?.name || 'الكاشير',
        branch_id: chosenBranchId,
        branch_name: chosenBranchObj?.name || 'الفرع الرئيسي',
        branch_logo: chosenBranchObj?.logo_url,
        items: selectedReturnEntries.map(({ item: original, key }) => {
          const financials = getItemReturnFinancials(selectedReturnOrder, original);
          const chosenQty = Number(returnQuantities[key] || 0);
          return {
            name: original?.name || 'صنف مرتجع',
            category: original?.category || '',
            barcode: original?.barcode || '',
            color: original?.color || '',
            size: original?.size || original?.size_cut || '',
            quantity: chosenQty,
            price: financials.effectiveUnitPrice,
          };
        }),
        total_return_amount: finalReturnRefund,
      });

      setSelectedReturnOrder(null);
      fetchReturns();
      fetchInventory();
      fetchHistory();
      setShowReturnReceiptModal(true);
    } catch (err) {
      toast.error(err.message || 'فشل إتمام عملية الإرجاع');
    } finally {
      setProcessReturnSubmitting(false);
    }
  };

  return (
    <div className="space-y-4 max-w-[1700px] mx-auto select-none" style={{ direction: 'rtl' }}>
      {/* Top Bar: Tabs & Active Branch Info */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-[#FFFDF9] p-3 rounded-3xl border border-[#E6DECD] shadow-sm no-print">
        {/* Navigation Tabs */}
        <div className="flex items-center gap-2">
          {canAccessSales && (
            <button
              onClick={() => setActiveTab('pos')}
              className={`flex items-center gap-2 px-5 py-2.5 rounded-2xl text-sm font-bold transition-all cursor-pointer font-display ${
                activeTab === 'pos'
                  ? 'bg-[#151515] text-white shadow-sm'
                  : 'text-[#777266] hover:bg-[#FAF6ED] hover:text-[#24221F]'
              }`}
            >
              <ShoppingCart className="w-4 h-4" />
              <span>نقطة البيع (الكاشير)</span>
            </button>
          )}

          {canAccessHistory && (
            <button
              onClick={() => setActiveTab('history')}
              className={`flex items-center gap-2 px-5 py-2.5 rounded-2xl text-sm font-bold transition-all cursor-pointer font-display ${
                activeTab === 'history'
                  ? 'bg-[#151515] text-white shadow-sm'
                  : 'text-[#777266] hover:bg-[#FAF6ED] hover:text-[#24221F]'
              }`}
            >
              <Receipt className="w-4 h-4" />
              <span>سجل مبيعات الكاشير</span>
            </button>
          )}

          {canAccessReturns && (
            <button
              onClick={() => setActiveTab('returns')}
              className={`flex items-center gap-2 px-5 py-2.5 rounded-2xl text-sm font-bold transition-all cursor-pointer font-display ${
                activeTab === 'returns'
                  ? 'bg-[#151515] text-white shadow-sm'
                  : 'text-[#777266] hover:bg-[#FAF6ED] hover:text-[#24221F]'
              }`}
            >
              <Undo2 className="w-4 h-4" />
              <span>المرتجعات</span>
            </button>
          )}

          {canAccessExpenses && (
            <button
              onClick={() => setActiveTab('expenses')}
              className={`flex items-center gap-2 px-5 py-2.5 rounded-2xl text-sm font-bold transition-all cursor-pointer font-display ${
                activeTab === 'expenses'
                  ? 'bg-[#151515] text-white shadow-sm'
                  : 'text-[#777266] hover:bg-[#FAF6ED] hover:text-[#24221F]'
              }`}
            >
              <Wallet className="w-4 h-4" />
              <span>المصروفات</span>
            </button>
          )}
        </div>

        {/* Live Invoice Badge */}
        <div className="flex items-center gap-2.5">
          <div className="flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-[#FDF5D2] text-[#7A5B04] font-extrabold text-xs border border-[#F4D95B]/70 shadow-sm font-display">
            <span>فاتورة رقم:</span>
            <span className="font-mono text-sm">#{nextOrderId}</span>
          </div>

          {isAdmin && (
            <button
              type="button"
              onClick={() => setShowResetCounterConfirm(true)}
              disabled={resettingInvoiceCounter}
              title="تصفير عداد الفواتير لتبدأ الفاتورة القادمة من رقم #1 (متاح للمدير فقط)"
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-xs font-bold transition-all shadow-sm active:scale-95 cursor-pointer"
            >
              <RotateCcw className={`w-3.5 h-3.5 ${resettingInvoiceCounter ? 'animate-spin' : ''}`} />
              <span>تصفير العداد</span>
            </button>
          )}
        </div>
      </div>

      {/* Access Denied View if no accessible tabs */}
      {accessibleTabs.length === 0 && (
        <Card className="p-12 text-center text-[#777266]">
          <AlertCircle className="w-12 h-12 text-rose-500 mx-auto mb-3" />
          <h3 className="text-lg font-black text-[#24221F] mb-1">غير مصرح بالوصول إلى شاشات الكاشير</h3>
          <p className="text-sm font-bold">لا تملك أياً من الصلاحيات المطلوبة لفتح أقسام الكاشير (المبيعات، الفواتير، المرتجعات، المصروفات).</p>
        </Card>
      )}

      {/* 1. POS WORKSPACE VIEW */}
      {activeTab === 'pos' && canAccessSales && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* RIGHT COLUMN (7/8 Cols): Product Catalog & Barcode Scanner */}
          <div className="lg:col-span-7 xl:col-span-8 flex flex-col gap-4">
            {/* Search and Barcode Input */}
            <POSBarcodeSearchBar
              inputRef={searchInputRef}
              externalQuery={searchQuery}
              onDebouncedChange={handleSearchDebouncedChange}
              onBarcodeSubmit={handleBarcodeSubmit}
            />

            {/* Comprehensive Dropdown Filter Bar */}
            <div className="bg-white border border-slate-200/90 rounded-2xl p-3.5 shadow-sm space-y-3">
              <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-5 gap-2.5">
                {/* 1. Category Dropdown */}
                <div className="flex flex-col gap-1">
                  <label className="text-[11px] font-black text-slate-500 flex items-center gap-1.5">
                    <Layers className="w-3.5 h-3.5 text-indigo-500" />
                    <span>التصنيف</span>
                  </label>
                  <select
                    value={selectedCategory}
                    onChange={(e) => setSelectedCategory(e.target.value)}
                    className={`w-full bg-slate-50 text-xs font-bold rounded-xl px-2.5 py-2 border outline-none cursor-pointer transition-all ${
                      selectedCategory !== 'الكل'
                        ? 'border-indigo-500 bg-indigo-50/50 text-indigo-900 font-black ring-1 ring-indigo-300'
                        : 'border-slate-200 text-slate-700 hover:border-slate-300 focus:border-indigo-500 focus:bg-white'
                    }`}
                  >
                    <option value="الكل">كل التصنيفات{categoriesList.filter((c) => c !== 'الكل').length > 0 ? ` (${categoriesList.filter((c) => c !== 'الكل').length})` : ''}</option>
                    {categoriesList
                      .filter((c) => c !== 'الكل')
                      .map((cat) => {
                        const displayName = CATEGORY_DISPLAY_MAP[cat] || cat;
                        const count = categoryCounts[cat] ?? categoryCounts[displayName];
                        return (
                          <option key={cat} value={cat}>
                            {displayName}{typeof count === 'number' ? ` (${count.toLocaleString()})` : ''}
                          </option>
                        );
                      })}
                  </select>
                </div>

                {/* 2. Stock Availability Dropdown */}
                <div className="flex flex-col gap-1">
                  <label className="text-[11px] font-black text-slate-500 flex items-center gap-1.5">
                    <Building2 className="w-3.5 h-3.5 text-emerald-500" />
                    <span>حالة المخزون</span>
                  </label>
                  <select
                    value={stockFilter}
                    onChange={(e) => setStockFilter(e.target.value)}
                    className={`w-full bg-slate-50 text-xs font-bold rounded-xl px-2.5 py-2 border outline-none cursor-pointer transition-all ${
                      stockFilter !== defaultStockFilter
                        ? 'border-emerald-500 bg-emerald-50/50 text-emerald-900 font-black ring-1 ring-emerald-300'
                        : 'border-slate-200 text-slate-700 hover:border-slate-300 focus:border-emerald-500 focus:bg-white'
                    }`}
                  >
                    {activeBranchId && activeBranchId !== 'all' ? (
                      <>
                        <option value="in_branch">
                          {activeBranch?.name ? `المتوفر في (${activeBranch.name}) فقط` : 'المتوفر بالفرع فقط'}
                        </option>
                        <option value="all">كل حالات المخزن (كل الفروع والمنتهي)</option>
                        <option value="in_any_branch">المتوفر في أي فرع</option>
                        <option value="low_stock">نواقص الفرع (≤ 5)</option>
                        <option value="out_of_stock">المنتهي من الفرع (0)</option>
                      </>
                    ) : (
                      <>
                        <option value="all">كل حالات المخزن (الإجمالي)</option>
                        <option value="in_any_branch">المتوفر في أي فرع (له رصيد)</option>
                        <option value="out_of_stock">نفد من المخزون (0)</option>
                        <option value="low_stock">رصيد منخفض (≤ 5)</option>
                      </>
                    )}
                  </select>
                </div>

                {/* 3. Size Dropdown */}
                <div className="flex flex-col gap-1">
                  <label className="text-[11px] font-black text-slate-500 flex items-center gap-1.5">
                    <Scissors className="w-3.5 h-3.5 text-amber-500" />
                    <span>المقاس</span>
                  </label>
                  <select
                    value={selectedSize}
                    onChange={(e) => setSelectedSize(e.target.value)}
                    className={`w-full bg-slate-50 text-xs font-bold rounded-xl px-2.5 py-2 border outline-none cursor-pointer transition-all ${
                      selectedSize !== 'all'
                        ? 'border-amber-500 bg-amber-50/50 text-amber-900 font-black ring-1 ring-amber-300'
                        : 'border-slate-200 text-slate-700 hover:border-slate-300 focus:border-amber-500 focus:bg-white'
                    }`}
                  >
                    <option value="all">كل المقاسات ({availableSizes.length})</option>
                    {availableSizes.map((sz) => (
                      <option key={sz} value={sz}>
                        مقاس {sz}
                      </option>
                    ))}
                  </select>
                </div>

                {/* 4. Color Dropdown */}
                <div className="flex flex-col gap-1">
                  <label className="text-[11px] font-black text-slate-500 flex items-center gap-1.5">
                    <Tag className="w-3.5 h-3.5 text-purple-500" />
                    <span>اللون</span>
                  </label>
                  <select
                    value={selectedColor}
                    onChange={(e) => setSelectedColor(e.target.value)}
                    className={`w-full bg-slate-50 text-xs font-bold rounded-xl px-2.5 py-2 border outline-none cursor-pointer transition-all ${
                      selectedColor !== 'all'
                        ? 'border-purple-500 bg-purple-50/50 text-purple-900 font-black ring-1 ring-purple-300'
                        : 'border-slate-200 text-slate-700 hover:border-slate-300 focus:border-purple-500 focus:bg-white'
                    }`}
                  >
                    <option value="all">كل الألوان ({availableColors.length})</option>
                    {availableColors.map((col) => (
                      <option key={col} value={col}>
                        {col}
                      </option>
                    ))}
                  </select>
                </div>

                {/* 5. Sort Dropdown */}
                <div className="flex flex-col gap-1">
                  <label className="text-[11px] font-black text-slate-500 flex items-center gap-1.5">
                    <ArrowUpDown className="w-3.5 h-3.5 text-sky-500" />
                    <span>الترتيب</span>
                  </label>
                  <select
                    value={sortBy}
                    onChange={(e) => setSortBy(e.target.value)}
                    className={`w-full bg-slate-50 text-xs font-bold rounded-xl px-2.5 py-2 border outline-none cursor-pointer transition-all ${
                      sortBy !== 'default'
                        ? 'border-sky-500 bg-sky-50/50 text-sky-900 font-black ring-1 ring-sky-300'
                        : 'border-slate-200 text-slate-700 hover:border-slate-300 focus:border-sky-500 focus:bg-white'
                    }`}
                  >
                    <option value="default">الافتراضي (الأحدث)</option>
                    <option value="stock_desc">الأعلى توفراً بالمخزن</option>
                    <option value="stock_asc">الأقل توفراً بالمخزن</option>
                    <option value="price_asc">السعر: الأقل أولاً</option>
                    <option value="price_desc">السعر: الأعلى أولاً</option>
                    <option value="name_asc">الاسم أبجدياً (أ - ي)</option>
                  </select>
                </div>
              </div>

              {/* Status & Active Filter Badges Bar */}
              <div className="flex flex-wrap items-center justify-between gap-2 pt-2.5 border-t border-slate-100 text-xs">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-slate-500 font-bold ml-1">
                    النتائج: <strong className="text-slate-900 font-black">{filteredProducts.length}</strong> موديل
                    <span className="text-slate-400 font-medium mr-1.5">({totalMatchingPieces} قطعة بالمخزون)</span>
                  </span>

                  {/* Active filter badges */}
                  {selectedCategory !== 'الكل' && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-indigo-50 border border-indigo-200 text-indigo-700 text-[11px] font-bold">
                      التصنيف: {selectedCategory}
                      <button onClick={() => setSelectedCategory('الكل')} className="hover:text-rose-600 transition-colors">
                        <X className="w-3 h-3" />
                      </button>
                    </span>
                  )}

                  {stockFilter !== defaultStockFilter && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-700 text-[11px] font-bold">
                      {stockFilter === 'in_branch'
                        ? (activeBranch?.name ? `المتوفر في (${activeBranch.name})` : 'المتوفر بالفرع')
                        : stockFilter === 'in_any_branch'
                        ? 'المتوفر بأي فرع'
                        : stockFilter === 'out_of_stock'
                        ? 'نفد بالمخزن'
                        : stockFilter === 'low_stock'
                        ? 'رصيد منخفض'
                        : 'كل حالات المخزن'}
                      <button onClick={() => setStockFilter(defaultStockFilter)} className="hover:text-rose-600 transition-colors">
                        <X className="w-3 h-3" />
                      </button>
                    </span>
                  )}

                  {selectedSize !== 'all' && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-700 text-[11px] font-bold">
                      مقاس: {selectedSize}
                      <button onClick={() => setSelectedSize('all')} className="hover:text-rose-600 transition-colors">
                        <X className="w-3 h-3" />
                      </button>
                    </span>
                  )}

                  {selectedColor !== 'all' && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-purple-50 border border-purple-200 text-purple-700 text-[11px] font-bold">
                      لون: {selectedColor}
                      <button onClick={() => setSelectedColor('all')} className="hover:text-rose-600 transition-colors">
                        <X className="w-3 h-3" />
                      </button>
                    </span>
                  )}

                  {sortBy !== 'default' && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-sky-50 border border-sky-200 text-sky-700 text-[11px] font-bold">
                      ترتيب مخصص
                      <button onClick={() => setSortBy('default')} className="hover:text-rose-600 transition-colors">
                        <X className="w-3 h-3" />
                      </button>
                    </span>
                  )}
                </div>

                {/* Reset Filters button */}
                {hasActiveFilters && (
                  <button
                    onClick={resetAllFilters}
                    className="inline-flex items-center gap-1.5 text-[11px] font-black text-rose-600 hover:text-rose-700 bg-rose-50 hover:bg-rose-100 border border-rose-200/80 px-2.5 py-1 rounded-xl transition-all"
                    title="إعادة ضبط جميع الفلاتر للوضع الافتراضي"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>إعادة ضبط الفلاتر</span>
                  </button>
                )}
              </div>
            </div>

            {/* Product Cards Grid */}
            <POSProductGrid
              loadingInventory={loadingInventory}
              filteredProducts={filteredProducts}
              resetKey={gridResetKey}
              isAllBranches={isAllBranches}
              activeBranchIdStr={activeBranchIdStr}
              activeBranchName={activeBranchName}
              canRequestBranchStock={canRequestBranchStock}
              hasTransferBranches={transferBranches.length > 1}
              onCardClick={handleProductCardClick}
              onSizeClick={handleProductSizeClick}
              onShowAllSizes={handleShowAllSizes}
              onOpenLightbox={openPosProductLightbox}
              onRequestStock={openStockRequestModal}
            />
          </div>

          {/* LEFT COLUMN (4/5 Cols): Sticky Cart & Multi-Tab Summary */}
          <div className="lg:col-span-5 xl:col-span-4 bg-white rounded-3xl border border-slate-200/80 shadow-card flex flex-col h-[calc(100vh-140px)] sticky top-24 overflow-hidden">
            {/* Multi-Cart Tabs Header */}
            <div className="p-3 bg-slate-50 border-b border-slate-200 flex items-center gap-1.5 overflow-x-auto no-scrollbar">
              {cartTabs.map((tab) => (
                <button
                  key={tab.id}
                  onClick={() => setActiveCartId(tab.id)}
                  className={`flex items-center gap-2 px-3.5 py-1.5 rounded-xl text-xs font-black transition-all ${
                    activeCartId === tab.id
                      ? 'bg-white text-indigo-700 shadow-sm border border-slate-200'
                      : 'text-slate-500 hover:bg-slate-200/70'
                  }`}
                >
                  <span>{tab.name}</span>
                  {cartTabs.length > 1 && (
                    <span
                      onClick={(e) => removeCartTab(tab.id, e)}
                      className="p-0.5 rounded-full hover:bg-slate-200 text-slate-400 hover:text-rose-600"
                    >
                      <X className="w-3 h-3" />
                    </span>
                  )}
                </button>
              ))}
              <button
                onClick={addCartTab}
                className="p-1.5 rounded-xl bg-slate-200/80 hover:bg-indigo-600 hover:text-white text-slate-600 transition-colors"
                title="فتح سلة عميل جديد"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* Cart Header Actions */}
            <div className="p-4 border-b border-slate-100 flex items-center justify-between">
              <div className="flex items-center gap-2 font-black text-slate-900 text-sm">
                <ShoppingCart className="w-4 h-4 text-indigo-600" />
                <span>عناصر الفاتورة ({currentCart.length})</span>
              </div>
              {currentCart.length > 0 && (
                <button
                  onClick={clearCurrentCart}
                  className="flex items-center gap-1 text-xs font-bold text-rose-500 hover:text-rose-700 transition-colors"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>تفريغ</span>
                </button>
              )}
            </div>

            {/* Cart Items List */}
            <div className="flex-1 overflow-y-auto p-4 space-y-2.5 divide-y divide-slate-100">
              {currentCart.length === 0 ? (
                <div className="h-full flex flex-col items-center justify-center text-center text-slate-400 p-6">
                  <div className="w-14 h-14 rounded-2xl bg-slate-50 border border-slate-200 flex items-center justify-center text-slate-300 mb-3">
                    <ShoppingCart className="w-6 h-6" />
                  </div>
                  <h4 className="text-sm font-bold text-slate-600">السلة فارغة حالياً</h4>
                  <p className="text-xs text-slate-400 mt-1">
                    امسح باركود المنتج أو اضغط على الأصناف لإضافتها للفاتورة
                  </p>
                </div>
              ) : (
                currentCart.map((item) => {
                  const itemDisc = Number(item.discount || 0);
                  const isPerc = item.discount_type === 'percent';
                  const itemDiscAmt = itemDisc > 0 ? (isPerc ? (item.price * item.quantity * itemDisc) / 100 : Math.min(item.price * item.quantity, itemDisc)) : 0;
                  const lineNet = Math.max(0, (item.price * item.quantity) - itemDiscAmt);
                  const itemKey = item.cartItemId || `${item.id}_${item.size || ''}`;
                  const isEditingDisc = activeDiscountItemId === itemKey;
                  const unitNet = Math.max(0, item.price - (itemDiscAmt / item.quantity));

                  return (
                    <div key={itemKey} className="pt-2.5 first:pt-0 pb-2.5 border-b border-slate-100 last:border-b-0 space-y-2">
                      <div className="flex items-center justify-between gap-3">
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="text-[10px] font-mono font-bold text-indigo-600 bg-indigo-50 px-1 py-0.2 rounded">
                              #{item.productId || (findProductForCartItem(item)?.id) || item.id}
                            </span>
                            <h5 className="text-xs sm:text-sm font-black text-slate-900 truncate">
                              {item.name}
                            </h5>
                          </div>
                          <div className="flex flex-wrap items-center gap-2 text-[11px] font-bold text-slate-400 mt-0.5">
                            {itemDisc > 0 ? (
                              <>
                                <span className="line-through text-slate-400">{item.price.toLocaleString()} ج.م</span>
                                <span className="text-emerald-700 font-black">{unitNet.toLocaleString()} ج.م</span>
                                <span className="text-[10px] text-rose-600 bg-rose-50 px-1.5 py-0.2 rounded font-black">
                                  خصم: -{itemDisc}{isPerc ? '%' : ' ج.م'}
                                </span>
                              </>
                            ) : (
                              <span>{item.price.toLocaleString()} ج.م</span>
                            )}
                            {item.color && <span>• {item.color}</span>}
                            {item.size && (
                              <span className="px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 font-extrabold border border-indigo-100">
                                مقاس: {item.size}
                              </span>
                            )}
                            {!isEditingDisc && itemDisc === 0 && (
                              <button
                                type="button"
                                onClick={() => setActiveDiscountItemId(itemKey)}
                                className="text-[10px] text-indigo-600 hover:text-indigo-800 font-bold underline decoration-dotted"
                              >
                                + خصم على القطعة
                              </button>
                            )}
                          </div>
                        </div>

                        {/* Quantity controls */}
                        <div className="flex items-center gap-1.5 bg-slate-100 p-1 rounded-xl">
                          <button
                            type="button"
                            onClick={() => updateQuantity(itemKey, -1)}
                            className="w-6 h-6 rounded-lg bg-white flex items-center justify-center text-slate-700 hover:bg-slate-200 shadow-sm"
                          >
                            <Minus className="w-3 h-3" />
                          </button>
                          <span className="w-6 text-center text-xs font-black text-slate-900 font-mono">
                            {item.quantity}
                          </span>
                          <button
                            type="button"
                            onClick={() => updateQuantity(itemKey, 1)}
                            className="w-6 h-6 rounded-lg bg-white flex items-center justify-center text-slate-700 hover:bg-slate-200 shadow-sm"
                          >
                            <Plus className="w-3 h-3" />
                          </button>
                        </div>

                        {/* Total item price & delete */}
                        <div className="flex items-center gap-2 shrink-0">
                          <span className="text-xs sm:text-sm font-black text-slate-900 w-20 text-left">
                            {lineNet.toLocaleString()} ج.م
                          </span>
                          <button
                            type="button"
                            onClick={() => removeFromCart(itemKey)}
                            className="text-slate-300 hover:text-rose-500 transition-colors p-1"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </div>

                      {/* Item-level discount input bar */}
                      {(isEditingDisc || itemDisc > 0) && (
                        <div className="flex items-center gap-2 bg-slate-50 p-2 rounded-xl border border-slate-200 text-xs">
                          <span className="font-bold text-slate-600 text-[11px] whitespace-nowrap">خصم القطعة:</span>
                          <input
                            type="number"
                            min="0"
                            placeholder="0"
                            value={item.discount || ''}
                            onChange={(e) => updateItemDiscount(itemKey, e.target.value, item.discount_type || 'amount')}
                            className="w-20 bg-white border border-slate-300 rounded-lg px-2 py-0.5 text-center font-bold text-xs outline-none focus:border-indigo-600"
                          />
                          <select
                            value={item.discount_type || 'amount'}
                            onChange={(e) => updateItemDiscount(itemKey, item.discount, e.target.value)}
                            className="bg-white border border-slate-300 rounded-lg px-1.5 py-0.5 text-xs font-bold outline-none cursor-pointer"
                          >
                            <option value="amount">ج.م</option>
                            <option value="percent">%</option>
                          </select>
                          {itemDisc > 0 && (
                            <span className="text-[11px] text-emerald-700 font-bold mr-auto">
                              الصافي: {unitNet.toLocaleString()} ج.م
                            </span>
                          )}
                          <button
                            type="button"
                            onClick={() => {
                              updateItemDiscount(itemKey, 0, 'amount');
                              setActiveDiscountItemId(null);
                            }}
                            className="text-slate-400 hover:text-rose-600 text-xs font-bold px-1.5 py-0.5 rounded mr-auto"
                            title="إغلاق الخصم"
                          >
                            ✕
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>

            {/* Cart Footer & Checkout Summary */}
            <div className="p-4 bg-slate-50 border-t border-slate-200/80 space-y-3">
              {/* Discount Row */}
              <div className="flex items-center justify-between text-xs font-bold text-slate-600">
                <span>خصم على الفاتورة:</span>
                <div className="flex items-center gap-1.5">
                  <input
                    type="number"
                    min="0"
                    value={currentDiscount.value || ''}
                    onChange={(e) =>
                      setInvoiceDiscounts((prev) => ({
                        ...prev,
                        [activeCartId]: {
                          ...currentDiscount,
                          value: Number(e.target.value) || 0,
                        },
                      }))
                    }
                    placeholder="0"
                    className="w-20 bg-white border border-slate-300 rounded-lg px-2 py-1 text-center font-bold text-xs outline-none focus:border-indigo-600"
                  />
                  <select
                    value={currentDiscount.type}
                    onChange={(e) =>
                      setInvoiceDiscounts((prev) => ({
                        ...prev,
                        [activeCartId]: {
                          ...currentDiscount,
                          type: e.target.value,
                        },
                      }))
                    }
                    className="bg-white border border-slate-300 rounded-lg px-1.5 py-1 text-xs font-bold outline-none cursor-pointer"
                  >
                    <option value="amount">ج.م</option>
                    <option value="percent">%</option>
                  </select>
                </div>
              </div>

              {/* Subtotal & Discount summary */}
              <div className="space-y-1 pt-2 border-t border-slate-200/60 text-xs font-bold">
                <div className="flex justify-between text-slate-500">
                  <span>المجموع الفرعي:</span>
                  <span>{subtotal.toLocaleString()} ج.م</span>
                </div>
                {totalDiscount > 0 && (
                  <div className="flex justify-between text-rose-600">
                    <span>إجمالي الخصم:</span>
                    <span>- {totalDiscount.toLocaleString()} ج.م</span>
                  </div>
                )}
                <div className="flex justify-between items-center pt-2 text-base font-black text-slate-900 border-t border-slate-200">
                  <span>الإجمالي النهائي:</span>
                  <span className="text-xl text-indigo-600 font-mono">
                    {grandTotal.toLocaleString()} ج.م
                  </span>
                </div>
              </div>

              {/* Checkout Button */}
              <Button
                variant="primary"
                size="lg"
                onClick={openCheckout}
                disabled={currentCart.length === 0 || (!isAdmin && !hasPermission('pos.sales.create'))}
                title={!isAdmin && !hasPermission('pos.sales.create') ? 'غير مصرح لك بإنشاء فواتير مبيعات' : undefined}
                className="w-full !rounded-2xl !py-3.5 !bg-indigo-600 hover:!bg-indigo-700 !shadow-lg !shadow-indigo-600/30 text-white font-black text-base"
              >
                <span>إتمام الدفع والفاتورة</span>
                <span className="font-mono mr-1 font-normal text-indigo-200 text-sm">(F9)</span>
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* 2. SALES HISTORY VIEW */}
      {activeTab === 'history' && canAccessHistory && (
        <Card>
          <CardHeader
            title="سجل مبيعات الكاشير"
            subtitle="عرض وتعديل وتحصيل فواتير البيع المسجلة في هذا الفرع"
            action={
              <div className="flex items-center gap-2">
                <Button variant="outline" onClick={fetchHistory} icon={RotateCcw}>
                  تحديث
                </Button>
              </div>
            }
          />

          {/* Filter Bar */}
          <div className="p-4 bg-slate-50 border-b border-slate-200/80 grid grid-cols-1 sm:grid-cols-2 md:grid-cols-5 gap-3">
            <Input
              placeholder="رقم الفاتورة..."
              value={historyFilters.id}
              onChange={(e) => updateHistoryFilter('id', e.target.value)}
            />
            <Input
              placeholder="اسم العميل..."
              value={historyFilters.customer}
              onChange={(e) => updateHistoryFilter('customer', e.target.value)}
            />
            <Input
              placeholder="رقم الهاتف..."
              value={historyFilters.phone}
              onChange={(e) => updateHistoryFilter('phone', e.target.value)}
            />
            <input
              type="date"
              value={historyFilters.date}
              onChange={(e) => updateHistoryFilter('date', e.target.value)}
              className="bg-white border-2 border-slate-200 rounded-xl px-3 py-2 text-xs font-bold text-slate-700 outline-none focus:border-indigo-600"
            />
            <select
              value={historyFilters.status}
              onChange={(e) => updateHistoryFilter('status', e.target.value)}
              className="bg-white border-2 border-slate-200 rounded-xl px-3 py-2 text-xs font-bold text-slate-700 outline-none focus:border-indigo-600 cursor-pointer"
            >
              <option value="">جميع الحالات</option>
              <option value="completed">مكتمل</option>
              <option value="deferred">آجل / غير خالص</option>
              <option value="returned">تم الإرجاع</option>
            </select>
          </div>

          {historyLoading ? (
            <div className="py-20 text-center text-slate-400 font-bold text-sm">
              جاري تحميل سجل الفواتير...
            </div>
          ) : historyOrders.length === 0 ? (
            <div className="py-20 text-center text-slate-400 font-bold text-sm">
              لا توجد فواتير مسجلة مطابقة للبحث
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-right text-sm">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-900 text-white text-xs font-black uppercase">
                    <th className="py-3.5 pr-4">رقم الفاتورة</th>
                    <th className="py-3.5">التاريخ والوقت</th>
                    {(!activeBranchId || activeBranchId === 'all') && <th className="py-3.5">الفرع</th>}
                    <th className="py-3.5">العميل</th>
                    <th className="py-3.5">الهاتف</th>
                    <th className="py-3.5">البائع</th>
                    <th className="py-3.5">الإجمالي</th>
                    <th className="py-3.5">طريقة الدفع</th>
                    <th className="py-3.5">المتبقي</th>
                    <th className="py-3.5">الحالة</th>
                    <th className="py-3.5 pl-4 text-center">إجراءات</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-medium">
                  {historyOrders.map((order) => {
                    const remaining = Math.max(0, Number(order.total_amount || 0) - Number(order.paid_amount || 0));
                    const isReturned = order.status === 'returned';
                    const isPartiallyReturned = order.status === 'partially_returned';

                    return (
                      <tr key={order.id} className="hover:bg-slate-50/80 transition-colors">
                        <td className="py-3.5 pr-4 font-bold text-slate-900">
                          {formatInvoiceNumber(order)}
                        </td>
                        <td className="py-3.5 text-xs text-slate-500" dir="ltr">
                          {new Date(order.created_at || order.order_date).toLocaleString('ar-EG', {
                            dateStyle: 'short',
                            timeStyle: 'short',
                          })}
                        </td>
                        {(!activeBranchId || activeBranchId === 'all') && (
                          <td className="py-3.5 text-xs font-bold text-slate-700">
                            {order.branch_name || `فرع #${order.branch_id}`}
                          </td>
                        )}
                        <td className="py-3.5 font-bold text-slate-800">
                          {order.customer_name || 'عميل نقدي'}
                        </td>
                        <td className="py-3.5 text-slate-500 font-mono text-xs" dir="ltr">
                          {order.customer_phone || '-'}
                        </td>
                        <td className="py-3.5 text-slate-600 text-xs">
                          {order.seller_name || '-'}
                        </td>
                        <td className="py-3.5 font-black text-indigo-600">
                          {Number(order.total_amount || 0).toLocaleString()} ج.م
                        </td>
                        <td className="py-3.5">
                          <span
                            className={`px-2 py-0.5 rounded text-[11px] font-bold ${
                              order.payment_method === 'split'
                                ? 'bg-purple-100 text-purple-800'
                                : order.payment_method === 'bank_transfer'
                                ? 'bg-indigo-100 text-indigo-800'
                                : order.payment_method === 'card'
                                ? 'bg-sky-100 text-sky-800'
                                : 'bg-slate-100 text-slate-800'
                            }`}
                          >
                            {getPaymentMethodArabic(order.payment_method, order.payment_splits || order)}
                          </span>
                        </td>
                        <td className="py-3.5 font-bold text-xs">
                          {isReturned ? (
                            <span className="text-slate-400">0 ج.م</span>
                          ) : isPartiallyReturned ? (
                            <span className="text-amber-600 font-black">
                              {order.remainder !== undefined ? `${Number(order.remainder).toLocaleString()} ج.م` : `${remaining.toLocaleString()} ج.م`}
                            </span>
                          ) : remaining > 0 ? (
                            <span className="text-amber-600 font-black">{remaining.toLocaleString()} ج.م</span>
                          ) : (
                            <span className="text-emerald-600">تم الدفع بالكامل</span>
                          )}
                        </td>
                        <td className="py-3.5">
                          {isReturned ? (
                            <Badge variant="danger">مرتجع بالكامل</Badge>
                          ) : isPartiallyReturned ? (
                            <Badge variant="warning">مرتجع جزئياً</Badge>
                          ) : remaining > 0 ? (
                            <Badge variant="warning">آجل / غير خالص</Badge>
                          ) : (
                            <Badge variant="success">مكتمل</Badge>
                          )}
                        </td>
                        <td className="py-3.5 pl-4 text-center">
                          <div className="flex items-center justify-center gap-1.5">
                            {/* Print Button */}
                            {(isAdmin || hasPermission('pos.invoices.print')) && (
                              <Button
                                variant="outline"
                                size="sm"
                                icon={Printer}
                                title="طباعة الفاتورة"
                                onClick={() => {
                                  let orderItems = order.items;
                                  if (typeof orderItems === 'string') {
                                    try { orderItems = JSON.parse(orderItems); } catch { orderItems = []; }
                                  }
                                  if (!Array.isArray(orderItems)) orderItems = [];

                                  let orderSplits = order.payment_splits;
                                  if (typeof orderSplits === 'string') {
                                    try { orderSplits = JSON.parse(orderSplits); } catch { orderSplits = null; }
                                  }

                                  const itemsBaseSubtotal = orderItems.reduce((acc, it) => acc + (Number(it.price_at_time || it.price || 0) * Number(it.quantity || 1)), 0);
                                  const itemsDisc = orderItems.reduce((acc, it) => {
                                    const p = Number(it.price_at_time || it.price || 0);
                                    const q = Number(it.quantity || 1);
                                    const d = Number(it.discount || 0);
                                    if (d <= 0) return acc;
                                    return acc + (it.discount_type === 'percent' ? (p * q * d) / 100 : Math.min(p * q, d));
                                  }, 0);
                                  const invDisc = Number(order.invoice_discount || order.discount || 0);
                                  const totalDisc = itemsDisc + invDisc;
                                  const calculatedSub = itemsBaseSubtotal > 0 ? itemsBaseSubtotal : (Number(order.total_amount || 0) + totalDisc);

                                  const orderBranch = branches.find((b) => b.id?.toString() === order.branch_id?.toString() || b.name === order.branch_name);
                                  setCompletedOrder({
                                    order_number: order.order_source === 'rental_sale'
                                      ? `RENT#${order.branch_invoice_number || order.id}`
                                      : (order.branch_invoice_number || order.id),
                                    created_at: order.created_at || order.order_date,
                                    customer_name: order.customer_name,
                                    customer_phone: order.customer_phone,
                                    seller_name: order.seller_name,
                                    branch_id: order.branch_id,
                                    branch_name: order.branch_name || orderBranch?.name,
                                    branch_logo: order.branch_logo_url || order.branch_logo || orderBranch?.logo_url,
                                    items: orderItems,
                                    subtotal: calculatedSub,
                                    discount: totalDisc,
                                    total_amount: Number(order.total_amount || 0),
                                    paid_amount: Number(order.paid_amount || order.total_amount || 0),
                                    change_amount: Number(order.change_amount || 0),
                                    payment_method: order.payment_method || 'cash',
                                    payment_splits: orderSplits,
                                    cash_amount: order.cash_amount,
                                    bank_transfer_amount: order.bank_transfer_amount,
                                    card_amount: order.card_amount,
                                    wallet_amount: order.wallet_amount,
                                  });
                                  setShowInvoiceModal(true);
                                }}
                              />
                            )}

                            {/* Edit Invoice Button */}
                            {!isReturned && (isAdmin || hasPermission('pos.invoices.edit')) && (
                              <button
                                onClick={() => openEditInvoicePasswordPrompt(order)}
                                className="p-1.5 rounded-lg border border-blue-200 text-blue-600 hover:bg-blue-50 transition-colors"
                                title="تعديل الفاتورة (محمي بكلمة مرور)"
                              >
                                <Scissors className="w-4 h-4" />
                              </button>
                            )}

                            {/* Pay Remaining Button */}
                            {!isReturned && remaining > 0 && (
                              <button
                                onClick={() => openPayRemainingModal(order)}
                                className="p-1.5 rounded-lg border border-amber-200 text-amber-600 hover:bg-amber-50 transition-colors"
                                title="سداد المبلغ المتبقي"
                              >
                                <DollarSign className="w-4 h-4" />
                              </button>
                            )}

                            {/* Return Button */}
                            {!isReturned && (isAdmin || hasPermission('pos.invoices.refund')) && (
                              <button
                                onClick={() => {
                                  selectOrderForReturn(order);
                                  setShowProcessReturnModal(true);
                                }}
                                className="p-1.5 rounded-lg border border-rose-200 text-rose-600 hover:bg-rose-50 transition-colors"
                                title="إرجاع أصناف من هذا الطلب"
                              >
                                <Undo2 className="w-4 h-4" />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* History Pagination Bar */}
          {historyPagination.total > 0 && (
            <div className="p-4 border-t border-slate-200 flex flex-col md:flex-row items-center justify-between gap-3 bg-slate-50 rounded-b-2xl">
              <div className="flex flex-wrap items-center gap-3 text-xs font-bold text-slate-500">
                <span>
                  عرض{' '}
                  <span className="text-slate-900 font-black">
                    {(historyPagination.page - 1) * historyPagination.limit + 1} -{' '}
                    {Math.min(historyPagination.page * historyPagination.limit, historyPagination.total)}
                  </span>{' '}
                  من إجمالي{' '}
                  <span className="text-slate-900 font-black">
                    {Number(historyPagination.total).toLocaleString()}
                  </span>{' '}
                  فاتورة
                </span>

                <div className="flex items-center gap-1.5 mr-2">
                  <span className="text-slate-400">لكل صفحة:</span>
                  {[30, 50, 100].map((lim) => (
                    <button
                      key={lim}
                      onClick={() => setHistoryPagination((prev) => ({ ...prev, limit: lim, page: 1 }))}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition-colors ${
                        historyPagination.limit === lim
                          ? 'bg-slate-900 text-white shadow-sm'
                          : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-100'
                      }`}
                    >
                      {lim}
                    </button>
                  ))}
                </div>
              </div>

              {historyPagination.totalPages > 1 && (
                <div className="flex items-center gap-1">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={historyPagination.page <= 1}
                    onClick={() => setHistoryPagination((prev) => ({ ...prev, page: 1 }))}
                    title="الصفحة الأولى"
                    className="!px-2"
                  >
                    <ChevronsRight className="w-3.5 h-3.5" />
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={historyPagination.page <= 1}
                    onClick={() => setHistoryPagination((prev) => ({ ...prev, page: prev.page - 1 }))}
                    className="!text-xs !py-1"
                  >
                    <ChevronRight className="w-3.5 h-3.5 ml-1" />
                    السابق
                  </Button>
                  <span className="px-3 text-xs font-bold text-slate-600">
                    صفحة {historyPagination.page} من {historyPagination.totalPages}
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={historyPagination.page >= historyPagination.totalPages}
                    onClick={() => setHistoryPagination((prev) => ({ ...prev, page: prev.page + 1 }))}
                    className="!text-xs !py-1"
                  >
                    التالي
                    <ChevronLeft className="w-3.5 h-3.5 mr-1" />
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={historyPagination.page >= historyPagination.totalPages}
                    onClick={() => setHistoryPagination((prev) => ({ ...prev, page: prev.totalPages }))}
                    title="الصفحة الأخيرة"
                    className="!px-2"
                  >
                    <ChevronsLeft className="w-3.5 h-3.5" />
                  </Button>
                </div>
              )}
            </div>
          )}
        </Card>
      )}

      {/* 3. RETURNS VIEW */}
      {activeTab === 'returns' && canAccessReturns && (
        <Card>
          <CardHeader
            title="سجل المرتجعات"
            subtitle="إدارة فواتير المرتجعات واسترداد المبالغ وإرجاع الأصناف للمخزون"
            action={
              <div className="flex items-center gap-2">
                {(isAdmin || hasPermission('pos.invoices.refund')) && (
                  <Button
                    variant="primary"
                    icon={Plus}
                    onClick={() => {
                      setSelectedReturnOrder(null);
                      setReturnOrderSearchQuery('');
                      setReturnFoundOrders([]);
                      setShowProcessReturnModal(true);
                    }}
                  >
                    إضافة مرتجع جديد
                  </Button>
                )}
                <Button variant="outline" onClick={fetchReturns} icon={RotateCcw}>
                  تحديث
                </Button>
              </div>
            }
          />

          {/* Returns Filter Bar */}
          <div className="p-4 bg-slate-50 border-b border-slate-200/80 grid grid-cols-1 sm:grid-cols-2 md:grid-cols-5 gap-3">
            <Input
              placeholder="رقم المرتجع..."
              value={returnFilters.returnId}
              onChange={(e) => updateReturnFilter('returnId', e.target.value)}
            />
            <Input
              placeholder="رقم الطلب الأصلي..."
              value={returnFilters.orderId}
              onChange={(e) => updateReturnFilter('orderId', e.target.value)}
            />
            <Input
              placeholder="اسم العميل..."
              value={returnFilters.customer}
              onChange={(e) => updateReturnFilter('customer', e.target.value)}
            />
            <Input
              placeholder="رقم الهاتف..."
              value={returnFilters.phone}
              onChange={(e) => updateReturnFilter('phone', e.target.value)}
            />
            <input
              type="date"
              value={returnFilters.date}
              onChange={(e) => updateReturnFilter('date', e.target.value)}
              className="bg-white border-2 border-slate-200 rounded-xl px-3 py-2 text-xs font-bold text-slate-700 outline-none focus:border-indigo-600"
            />
          </div>

          {loadingReturns ? (
            <div className="py-20 text-center text-slate-400 font-bold text-sm">
              جاري تحميل المرتجعات...
            </div>
          ) : returnsList.length === 0 ? (
            <div className="py-20 text-center text-slate-400 font-bold text-sm">
              لا توجد مرتجعات مسجلة
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-right text-sm">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-900 text-white text-xs font-black uppercase">
                    <th className="py-3.5 pr-4">رقم المرتجع</th>
                    <th className="py-3.5">رقم الطلب الأصلي</th>
                    <th className="py-3.5">تاريخ الإرجاع</th>
                    {(!activeBranchId || activeBranchId === 'all') && <th className="py-3.5">الفرع</th>}
                    <th className="py-3.5">العميل</th>
                    <th className="py-3.5">الهاتف</th>
                    <th className="py-3.5">البائع</th>
                    <th className="py-3.5">المبلغ المسترد</th>
                    <th className="py-3.5 pl-4 text-center">إجراءات</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-medium">
                  {returnsList.map((ret) => (
                    <tr key={ret.id} className="hover:bg-slate-50/80 transition-colors">
                      <td className="py-3.5 pr-4 font-bold text-rose-600 font-mono">
                        RET-{ret.id}
                      </td>
                      <td className="py-3.5 font-bold text-slate-800">
                        {ret.original_order_source === 'rental_sale'
                          ? `RENT#${ret.original_branch_invoice_number || ret.original_order_id || ret.order_id}`
                          : `#${ret.original_branch_invoice_number || ret.original_order_id || ret.order_id}`}
                      </td>
                      <td className="py-3.5 text-xs text-slate-500" dir="ltr">
                        {new Date(ret.return_date || ret.created_at).toLocaleString('ar-EG', {
                          dateStyle: 'short',
                          timeStyle: 'short',
                        })}
                      </td>
                      {(!activeBranchId || activeBranchId === 'all') && (
                        <td className="py-3.5 text-xs font-bold text-slate-700">
                          {ret.branch_name || `فرع #${ret.branch_id}`}
                        </td>
                      )}
                      <td className="py-3.5 font-bold text-slate-800">
                        {ret.customer_name || 'عميل نقدي'}
                      </td>
                      <td className="py-3.5 text-slate-500 font-mono text-xs" dir="ltr">
                        {ret.customer_phone || '-'}
                      </td>
                      <td className="py-3.5 text-slate-600 text-xs">
                        {ret.seller_name || '-'}
                      </td>
                      <td className="py-3.5 font-black text-rose-600">
                        {Number(ret.total_return_amount || 0).toLocaleString()} ج.م
                      </td>
                      <td className="py-3.5 pl-4 text-center">
                        <div className="flex items-center justify-center gap-2">
                          <Button
                            variant="outline"
                            size="sm"
                            icon={Printer}
                            title="طباعة إيصال المرتجع"
                            onClick={() => {
                              const retBranch = branches.find((b) => b.id?.toString() === ret.branch_id?.toString() || b.name === ret.branch_name);
                              setCompletedReturn({
                                return_id: ret.id,
                                original_order_id: ret.original_order_id || ret.order_id,
                                original_order_number:
                                  ret.original_order_source === 'rental_sale'
                                    ? `RENT#${ret.original_branch_invoice_number || ret.original_order_id || ret.order_id}`
                                    : (ret.original_branch_invoice_number || ret.original_order_id || ret.order_id),
                                refund_method: ret.refund_method || 'cash',
                                created_at: ret.return_date || ret.created_at,
                                customer_name: ret.customer_name,
                                customer_phone: ret.customer_phone,
                                seller_name: ret.seller_name,
                                branch_id: ret.branch_id,
                                branch_name: ret.branch_name || retBranch?.name,
                                branch_logo: ret.branch_logo_url || ret.branch_logo || retBranch?.logo_url,
                                items: ret.items || [],
                                total_return_amount: Number(ret.total_return_amount || 0),
                              });
                              setShowReturnReceiptModal(true);
                            }}
                          />
                          <Button
                            variant="outline"
                            size="sm"
                            icon={Info}
                            title="عرض تفاصيل المرتجع"
                            onClick={() => {
                              setSelectedReturnDetails(ret);
                              setShowReturnDetailsModal(true);
                            }}
                          />
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Returns Pagination Bar */}
          {returnsPagination.total > 0 && (
            <div className="p-4 border-t border-slate-200 flex flex-col md:flex-row items-center justify-between gap-3 bg-slate-50 rounded-b-2xl">
              <div className="flex flex-wrap items-center gap-3 text-xs font-bold text-slate-500">
                <span>
                  عرض{' '}
                  <span className="text-slate-900 font-black">
                    {(returnsPagination.page - 1) * returnsPagination.limit + 1} -{' '}
                    {Math.min(returnsPagination.page * returnsPagination.limit, returnsPagination.total)}
                  </span>{' '}
                  من إجمالي{' '}
                  <span className="text-slate-900 font-black">
                    {Number(returnsPagination.total).toLocaleString()}
                  </span>{' '}
                  مرتجع
                </span>

                <div className="flex items-center gap-1.5 mr-2">
                  <span className="text-slate-400">لكل صفحة:</span>
                  {[30, 50, 100].map((lim) => (
                    <button
                      key={lim}
                      onClick={() => setReturnsPagination((prev) => ({ ...prev, limit: lim, page: 1 }))}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition-colors ${
                        returnsPagination.limit === lim
                          ? 'bg-slate-900 text-white shadow-sm'
                          : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-100'
                      }`}
                    >
                      {lim}
                    </button>
                  ))}
                </div>
              </div>

              {returnsPagination.totalPages > 1 && (
                <div className="flex items-center gap-1">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={returnsPagination.page <= 1}
                    onClick={() => setReturnsPagination((prev) => ({ ...prev, page: 1 }))}
                    title="الصفحة الأولى"
                    className="!px-2"
                  >
                    <ChevronsRight className="w-3.5 h-3.5" />
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={returnsPagination.page <= 1}
                    onClick={() => setReturnsPagination((prev) => ({ ...prev, page: prev.page - 1 }))}
                    className="!text-xs !py-1"
                  >
                    <ChevronRight className="w-3.5 h-3.5 ml-1" />
                    السابق
                  </Button>
                  <span className="px-3 text-xs font-bold text-slate-600">
                    صفحة {returnsPagination.page} من {returnsPagination.totalPages}
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={returnsPagination.page >= returnsPagination.totalPages}
                    onClick={() => setReturnsPagination((prev) => ({ ...prev, page: prev.page + 1 }))}
                    className="!text-xs !py-1"
                  >
                    التالي
                    <ChevronLeft className="w-3.5 h-3.5 mr-1" />
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={returnsPagination.page >= returnsPagination.totalPages}
                    onClick={() => setReturnsPagination((prev) => ({ ...prev, page: prev.totalPages }))}
                    title="الصفحة الأخيرة"
                    className="!px-2"
                  >
                    <ChevronsLeft className="w-3.5 h-3.5" />
                  </Button>
                </div>
              )}
            </div>
          )}
        </Card>
      )}

      {/* 4. EXPENSES VIEW */}
      {activeTab === 'expenses' && canAccessExpenses && (
        <ExpensesManager isCashierTab={true} />
      )}

      {/* PROCESS RETURN MODAL */}
      <Modal
        isOpen={showProcessReturnModal}
        onClose={() => setShowProcessReturnModal(false)}
        title="معالجة مرتجع جديد 🔄"
        subtitle="ابحث عن الطلب الأصلي وحدد الأصناف المراد إرجاعها إلى المخزون"
        maxWidth="max-w-4xl"
      >
        <form onSubmit={handleSubmitReturn} className="space-y-6">
          {/* Order Search Box */}
          {!selectedReturnOrder && (
            <div className="space-y-3">
              <label className="text-xs font-bold text-slate-700">البحث عن الفاتورة الأصلية</label>
              <div className="relative">
                <Search className="w-5 h-5 absolute right-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  value={returnOrderSearchQuery}
                  onChange={(e) => handleSearchReturnOrders(e.target.value)}
                  placeholder="ابحث برقم الفاتورة، أو هاتف العميل، أو اسمه..."
                  className="w-full bg-slate-50 border-2 border-slate-200 rounded-xl pr-11 pl-4 py-2.5 text-sm font-bold text-slate-900 outline-none focus:border-indigo-600 focus:bg-white transition-all"
                  autoFocus
                />
              </div>

              {searchingReturnOrders && (
                <p className="text-xs text-slate-400">جاري البحث...</p>
              )}

              {returnFoundOrders.length > 0 && (
                <div className="border border-slate-200 rounded-2xl divide-y divide-slate-100 max-h-60 overflow-y-auto bg-white">
                  {returnFoundOrders.map((ord) => (
                    <div
                      key={ord.id}
                      onClick={() => selectOrderForReturn(ord)}
                      className="p-3.5 hover:bg-indigo-50/50 cursor-pointer flex items-center justify-between transition-colors"
                    >
                      <div>
                        <div className="font-black text-slate-900 text-sm">
                          فاتورة {formatInvoiceNumber(ord)}
                        </div>
                        <div className="text-xs text-slate-500 font-bold mt-0.5">
                          العميل: {ord.customer_name || 'نقدي'} ({ord.customer_phone || '-'})
                        </div>
                      </div>
                      <div className="text-left">
                        <div className="font-black text-indigo-600">
                          {Number(ord.total_amount).toLocaleString()} ج.م
                        </div>
                        <div className="text-[11px] text-slate-400">
                          {new Date(ord.created_at || ord.order_date).toLocaleDateString('ar-EG')}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Selected Order Items for Return */}
          {selectedReturnOrder && (
            <div className="space-y-4">
              <div className="p-4 bg-slate-50 rounded-2xl border border-slate-200 flex items-center justify-between">
                <div>
                  <h4 className="font-black text-slate-900">
                    فاتورة {formatInvoiceNumber(selectedReturnOrder)}
                  </h4>
                  <p className="text-xs font-bold text-slate-500 mt-0.5">
                    العميل: {selectedReturnOrder.customer_name} • الهاتف: {selectedReturnOrder.customer_phone}
                  </p>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setSelectedReturnOrder(null)}
                >
                  تغيير الطلب
                </Button>
              </div>

              {/* Discount Notice Banner */}
              {Boolean(Number(selectedReturnOrder.invoice_discount || 0) > 0 || (selectedReturnOrder.items || []).some((it) => Number(it.discount || 0) > 0)) && (
                <div className="p-3.5 bg-amber-50 rounded-2xl border border-amber-200 text-amber-900 text-xs font-bold flex items-start gap-2.5">
                  <span className="text-base shrink-0">💡</span>
                  <div>
                    <div className="font-black text-amber-950">تنبيه: تم تطبيق خصم على الفاتورة الأصلية</div>
                    <div className="mt-0.5 text-amber-800 leading-relaxed">
                      {Number(selectedReturnOrder.invoice_discount || 0) > 0 && (
                        <span>خصم إجمالي على الفاتورة: <strong>{Number(selectedReturnOrder.invoice_discount).toLocaleString()} {selectedReturnOrder.invoice_discount_type === 'percent' ? '%' : 'ج.م'}</strong> • </span>
                      )}
                      يتم احتساب قيمة المرتجع تلقائياً بناءً على <strong>السعر الصافي المدفوع فعلياً</strong> بعد خصم كل قطعة/الفاتورة لحماية الصندوق من رد مبالغ زائدة.
                    </div>
                  </div>
                </div>
              )}

              {/* Items Table */}
              <div className="border border-slate-200 rounded-2xl overflow-hidden shadow-sm">
                <table className="w-full text-right text-xs">
                  <thead className="bg-slate-100 font-black text-slate-700">
                    <tr>
                      <th className="p-3 text-center">إرجاع</th>
                      <th className="p-3">الصنف</th>
                      <th className="p-3 text-center">السعر الأساسي</th>
                      <th className="p-3 text-center">الخصم المطبق</th>
                      <th className="p-3 text-center">السعر المدفوع</th>
                      <th className="p-3 text-center">الكمية المباعة</th>
                      <th className="p-3 text-center">الكمية المرتجعة</th>
                      <th className="p-3">الإجمالي المسترد</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 font-bold text-slate-800">
                    {(selectedReturnOrder.items || []).map((item, idx) => {
                      const itemKey = getReturnItemKey(item, idx);
                      const maxQty = Math.max(0, Number(item.quantity || 1) - Number(item.returned_quantity || 0));
                      const isChecked = Boolean(returnSelection[itemKey]);
                      const currentQty = Number(returnQuantities[itemKey] || 0);
                      const fin = getItemReturnFinancials(selectedReturnOrder, item);

                      return (
                        <tr key={itemKey} className={`hover:bg-slate-50 transition-colors ${maxQty === 0 ? 'opacity-40 bg-slate-50/50' : ''}`}>
                          <td className="p-3 text-center">
                            <input
                              type="checkbox"
                              checked={isChecked}
                              disabled={maxQty === 0}
                              onChange={(e) =>
                                setReturnSelection({ ...returnSelection, [itemKey]: e.target.checked })
                              }
                              className="w-4 h-4 rounded text-indigo-600 focus:ring-indigo-500 cursor-pointer"
                            />
                          </td>
                          <td className="p-3">
                            <div className="font-black text-slate-900">{item.name}</div>
                            <div className="text-[10px] text-slate-400 font-normal mt-0.5">
                              {item.color} {(item.size || item.size_cut) ? `• ${item.size || item.size_cut}` : ''}
                            </div>
                          </td>
                          <td className="p-3 text-center font-semibold text-slate-500">
                            {fin.origPrice.toLocaleString()} ج.م
                          </td>
                          <td className="p-3 text-center">
                            {fin.unitDiscount > 0 ? (
                              <span className="inline-flex items-center text-rose-600 font-black bg-rose-50 px-2 py-0.5 rounded-md text-[11px]">
                                -{fin.unitDiscount.toLocaleString()} ج.م
                              </span>
                            ) : (
                              <span className="text-slate-400 font-normal">0 ج.م</span>
                            )}
                          </td>
                          <td className="p-3 text-center font-black text-indigo-700">
                            {fin.effectiveUnitPrice.toLocaleString()} ج.م
                          </td>
                          <td className="p-3 text-center font-mono">{item.quantity}</td>
                          <td className="p-3 text-center">
                            <input
                              type="number"
                              min="1"
                              max={maxQty}
                              disabled={!isChecked || maxQty === 0}
                              value={currentQty}
                              onChange={(e) =>
                                setReturnQuantities({
                                  ...returnQuantities,
                                  [itemKey]: Math.min(maxQty, Math.max(1, Number(e.target.value) || 1)),
                                })
                              }
                              className="w-16 bg-white border border-slate-300 rounded-lg p-1 text-center font-bold text-xs outline-none focus:border-indigo-600"
                            />
                          </td>
                          <td className="p-3 font-black text-rose-600 text-sm font-mono">
                            {isChecked ? (fin.effectiveUnitPrice * currentQty).toLocaleString() : 0} ج.م
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* Total Refund & Manual Override */}
              <div className="p-4 bg-rose-50 rounded-2xl border border-rose-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <div className="text-xs font-bold text-slate-700">إجمالي المبلغ المسترد للعميل (المبلغ الفعلي المدفوع):</div>
                  <div className="text-2xl font-black text-rose-600 font-mono mt-0.5">
                    {finalReturnRefund.toLocaleString()} ج.م
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <label className="text-xs font-bold text-slate-600 whitespace-nowrap">
                    تعديل يدوي للمبلغ:
                  </label>
                  <input
                    type="number"
                    value={manualReturnAmount}
                    onChange={(e) => setManualReturnAmount(e.target.value)}
                    placeholder={calculatedReturnAmount.toString()}
                    className="w-28 bg-white border border-rose-300 rounded-xl px-2.5 py-1.5 text-xs font-bold text-center outline-none"
                  />
                </div>
              </div>

              {/* Refund Method Selector */}
              <div className="p-4 bg-slate-50 rounded-2xl border border-slate-200">
                <label className="block text-xs font-black text-slate-700 mb-2">
                  طريقة رد المبلغ (تسوية المرتجع):
                </label>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  <button
                    type="button"
                    onClick={() => setReturnRefundMethod('cash')}
                    className={`p-2.5 rounded-xl border text-xs font-bold text-center transition-all ${
                      returnRefundMethod === 'cash'
                        ? 'bg-rose-600 text-white border-rose-600 shadow-sm'
                        : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100'
                    }`}
                  >
                    💵 نقدي (من الدرج)
                  </button>
                  <button
                    type="button"
                    onClick={() => setReturnRefundMethod('card')}
                    className={`p-2.5 rounded-xl border text-xs font-bold text-center transition-all ${
                      returnRefundMethod === 'card'
                        ? 'bg-blue-600 text-white border-blue-600 shadow-sm'
                        : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100'
                    }`}
                  >
                    💳 فيزا / بطاقة بنكية
                  </button>
                  <button
                    type="button"
                    onClick={() => setReturnRefundMethod('bank_transfer')}
                    className={`p-2.5 rounded-xl border text-xs font-bold text-center transition-all ${
                      returnRefundMethod === 'bank_transfer'
                        ? 'bg-purple-600 text-white border-purple-600 shadow-sm'
                        : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100'
                    }`}
                  >
                    ⚡ انستاباي / تحويل
                  </button>
                  <button
                    type="button"
                    onClick={() => setReturnRefundMethod('wallet')}
                    className={`p-2.5 rounded-xl border text-xs font-bold text-center transition-all ${
                      returnRefundMethod === 'wallet'
                        ? 'bg-amber-600 text-white border-amber-600 shadow-sm'
                        : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100'
                    }`}
                  >
                    📱 فودافون كاش / محفظة
                  </button>
                  <button
                    type="button"
                    onClick={() => setReturnRefundMethod('customer_credit')}
                    className={`col-span-2 sm:col-span-2 p-2.5 rounded-xl border text-xs font-bold text-center transition-all ${
                      returnRefundMethod === 'customer_credit'
                        ? 'bg-emerald-600 text-white border-emerald-600 shadow-sm'
                        : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100'
                    }`}
                  >
                    👛 إضافة لرصيد محفظة العميل (بدون خصم من الدرج)
                  </button>
                </div>
                {returnRefundMethod === 'customer_credit' && (
                  <p className="mt-2 text-xs font-medium text-emerald-700 bg-emerald-50 p-2 rounded-lg border border-emerald-200">
                    💡 سيتم إضافة المبلغ المسترد ({finalReturnRefund.toLocaleString()} ج.م) مباشرة إلى رصيد محفظة العميل ({selectedReturnOrder.customer_name || 'العميل'}) لاستخدامه في مشتريات مستقبلية دون التأثير على كاش الدرج.
                  </p>
                )}
                {returnRefundMethod !== 'cash' && returnRefundMethod !== 'customer_credit' && (
                  <p className="mt-2 text-xs font-medium text-blue-700 bg-blue-50 p-2 rounded-lg border border-blue-200">
                    💡 استرجاع إلكتروني: لن يتم خصم هذا المبلغ من الكاش الفعلي بدرج النقدية بالفرع حفاظاً على توازن الدرج.
                  </p>
                )}
              </div>

              {/* Sensitive Operation Return Password (for non-admin users) */}
              {!isAdmin && (
                <div className="p-4 bg-amber-50 rounded-2xl border border-amber-200">
                  <label className="block text-xs font-black text-amber-900 mb-1.5 flex items-center gap-1.5">
                    <Lock className="w-3.5 h-3.5 text-amber-600" />
                    <span>كلمة سر المرتجعات والاسترداد النقدي (أو توكن موافقة الإدارة) *</span>
                  </label>
                  <input
                    type="password"
                    required
                    placeholder="أدخل كلمة سر المرتجعات لإتمام العملية..."
                    value={returnPassword}
                    onChange={(e) => setReturnPassword(e.target.value)}
                    className="w-full bg-white border border-amber-300 rounded-xl px-3 py-2 text-xs font-bold outline-none focus:ring-2 focus:ring-amber-500"
                  />
                  <p className="text-[11px] text-amber-700 mt-1 font-semibold">
                    عملية استرجاع الفواتير وصرف النقدية محمية بإذن الإدارة
                  </p>
                </div>
              )}

              {/* Actions */}
              <div className="flex items-center gap-3 pt-3 border-t border-slate-100">
                <Button
                  type="submit"
                  variant="primary"
                  size="lg"
                  isLoading={processReturnSubmitting}
                  className="flex-1 !rounded-2xl !py-3.5 !bg-rose-600 hover:!bg-rose-700 font-black text-base text-white"
                >
                  تأكيد الإرجاع واسترداد المبلغ
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="lg"
                  onClick={() => setShowProcessReturnModal(false)}
                >
                  إلغاء
                </Button>
              </div>
            </div>
          )}
        </form>
      </Modal>

      {/* RESET INVOICE COUNTER CONFIRMATION MODAL (ADMIN ONLY) */}
      <Modal
        isOpen={showResetCounterConfirm}
        onClose={() => setShowResetCounterConfirm(false)}
        title="تصفير عداد الفواتير 🔄"
        subtitle="إعادة ترقيم الفواتير القادمة لتبدأ من رقم #1"
        maxWidth="max-w-md"
      >
        <div className="space-y-4 py-2">
          <div className="p-4 bg-rose-50 rounded-2xl border border-rose-200 flex items-start gap-3">
            <AlertCircle className="w-6 h-6 text-rose-600 shrink-0 mt-0.5" />
            <div className="text-xs text-rose-900 leading-relaxed font-bold">
              <div className="font-black text-rose-950 text-sm mb-1">تنبيه إداري:</div>
              تصفير عداد الفواتير سيجعل الفاتورة القادمة تبدأ من رقم <strong>#1</strong>.
              <div className="mt-1 text-slate-600 font-normal">
                الفواتير السابقة المسجلة بالنظام لن تتأثر وستظل محفوظة بالكامل في سجلات المبيعات والتقارير.
              </div>
            </div>
          </div>

          <div className="flex items-center justify-end gap-3 pt-3">
            <Button
              type="button"
              variant="outline"
              onClick={() => setShowResetCounterConfirm(false)}
              disabled={resettingInvoiceCounter}
            >
              إلغاء
            </Button>
            <Button
              type="button"
              variant="danger"
              onClick={confirmResetInvoiceCounter}
              isLoading={resettingInvoiceCounter}
              icon={RotateCcw}
            >
              تأكيد التصفير إلى #1
            </Button>
          </div>
        </div>
      </Modal>

      {/* PAY REMAINING DEBT MODAL */}
      <Modal
        isOpen={showPayRemainingModal}
        onClose={() => setShowPayRemainingModal(false)}
        title="سداد المبلغ المتبقي للفاتورة 💵"
        subtitle={`فاتورة ${formatInvoiceNumber(selectedOrderForPayment)} - العميل: ${selectedOrderForPayment?.customer_name}`}
        maxWidth="max-w-md"
      >
        <form onSubmit={handlePayRemainingSubmit} className="space-y-4">
          <div className="p-4 bg-slate-50 rounded-2xl border border-slate-200 space-y-1.5 text-xs font-bold">
            <div className="flex justify-between text-slate-600">
              <span>إجمالي الفاتورة:</span>
              <span>{Number(selectedOrderForPayment?.total_amount || 0).toLocaleString()} ج.م</span>
            </div>
            <div className="flex justify-between text-slate-600">
              <span>المدفوع سابقاً:</span>
              <span>{Number(selectedOrderForPayment?.paid_amount || 0).toLocaleString()} ج.م</span>
            </div>
            <div className="flex justify-between text-amber-600 pt-1.5 border-t border-slate-200 text-sm font-black">
              <span>المتبقي المستحق:</span>
              <span>
                {Math.max(
                  0,
                  Number(selectedOrderForPayment?.total_amount || 0) - Number(selectedOrderForPayment?.paid_amount || 0)
                ).toLocaleString()}{' '}
                ج.م
              </span>
            </div>
          </div>

          <Input
            label="مبلغ الدفعة الحالية (ج.م) *"
            type="number"
            step="any"
            required
            value={payRemainingAmount}
            onChange={(e) => setPayRemainingAmount(e.target.value)}
          />

          <div className="space-y-1.5">
            <label className="text-xs font-bold text-slate-700">طريقة الدفع</label>
            <select
              value={payRemainingMethod}
              onChange={(e) => setPayRemainingMethod(e.target.value)}
              className="w-full bg-white border-2 border-slate-200 rounded-xl px-3 py-2 text-xs font-bold text-slate-800 outline-none focus:border-indigo-600"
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
              isLoading={payRemainingSubmitting}
              className="flex-1 !rounded-2xl"
            >
              تأكيد السداد
            </Button>
            <Button
              type="button"
              variant="outline"
              size="lg"
              onClick={() => setShowPayRemainingModal(false)}
            >
              إلغاء
            </Button>
          </div>
        </form>
      </Modal>

      {/* MANAGER PASSWORD PROMPT FOR EDITING INVOICE */}
      <Modal
        isOpen={showEditPasswordModal}
        onClose={() => setShowEditPasswordModal(false)}
        title="التحقق من صلاحية التعديل 🔒"
        subtitle="أدخل كلمة مرور تعديل الفواتير للمتابعة"
        maxWidth="max-w-sm"
      >
        <form onSubmit={handleVerifyEditPassword} className="space-y-4">
          <Input
            type="password"
            label="كلمة المرور *"
            icon={KeyRound}
            required
            autoFocus
            value={editPasswordInput}
            onChange={(e) => setEditPasswordInput(e.target.value)}
            error={editPasswordError}
          />

          <div className="flex items-center gap-2 pt-2">
            <Button
              type="submit"
              variant="primary"
              size="lg"
              isLoading={editPasswordChecking}
              className="flex-1 !rounded-2xl"
            >
              تحقق ومتابعة
            </Button>
            <Button
              type="button"
              variant="outline"
              size="lg"
              onClick={() => setShowEditPasswordModal(false)}
            >
              إلغاء
            </Button>
          </div>
        </form>
      </Modal>

      {/* EDIT INVOICE MODAL */}
      <Modal
        isOpen={showEditInvoiceModal}
        onClose={() => setShowEditInvoiceModal(false)}
        title="تعديل الفاتورة ✏️"
        subtitle={`فاتورة ${formatInvoiceNumber(selectedOrderForEdit)}`}
        maxWidth="max-w-4xl"
      >
        <form onSubmit={handleSaveEditInvoice} className="space-y-5">
          {/* Customer Info */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Input
              label="اسم العميل"
              value={editOrderData.customer_name}
              onChange={(e) => setEditOrderData({ ...editOrderData, customer_name: e.target.value })}
            />
            <Input
              label="رقم الهاتف"
              value={editOrderData.customer_phone}
              onChange={(e) => setEditOrderData({ ...editOrderData, customer_phone: e.target.value })}
            />
          </div>

          {/* Seller, Payment Method & Paid Amount */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700">البائع</label>
              <select
                value={editOrderData.seller_id}
                onChange={(e) => setEditOrderData({ ...editOrderData, seller_id: e.target.value })}
                className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs font-bold outline-none focus:border-indigo-500"
              >
                <option value="">-- بدون بائع --</option>
                {checkoutEmployees.map((emp) => (
                  <option key={emp.id} value={emp.id.toString()}>
                    {emp.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700">طريقة الدفع</label>
              <select
                value={editOrderData.payment_method}
                onChange={(e) => {
                  const method = e.target.value;
                  setEditOrderData((prev) => {
                    if (method === 'split') {
                      const existingSplits = Array.isArray(prev.payment_splits) && prev.payment_splits.length > 0
                        ? prev.payment_splits
                        : [
                            { method: 'cash', amount: Math.max(0, Number(prev.paid_amount ?? editTotal)) },
                            { method: 'card', amount: 0 },
                          ];
                      return {
                        ...prev,
                        payment_method: 'split',
                        payment_splits: existingSplits,
                        paid_amount: computeEditSplitsPaid(existingSplits),
                      };
                    }
                    return {
                      ...prev,
                      payment_method: method,
                      paid_amount: method === 'debt' ? 0 : prev.paid_amount,
                    };
                  });
                }}
                className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs font-bold outline-none focus:border-indigo-500"
              >
                <option value="cash">نقدي (كاش)</option>
                <option value="card">فيزا / بطاقة</option>
                <option value="bank_transfer">إنستاباي / تحويل بنكي</option>
                <option value="wallet">محفظة إلكترونية</option>
                <option value="debt">آجل</option>
                <option value="split">دفع مجزأ</option>
              </select>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label className="text-xs font-bold text-slate-700">المبلغ المدفوع (ج.م)</label>
                {editOrderData.payment_method !== 'split' && (
                  <button
                    type="button"
                    onClick={() => setEditOrderData((prev) => ({ ...prev, paid_amount: editTotal }))}
                    className="text-[11px] font-bold text-indigo-600 hover:underline"
                  >
                    تعبئة الإجمالي
                  </button>
                )}
              </div>
              <input
                type="number"
                min="0"
                step="0.01"
                disabled={editOrderData.payment_method === 'split'}
                value={editOrderData.paid_amount}
                onChange={(e) => setEditOrderData({ ...editOrderData, paid_amount: e.target.value === '' ? '' : Number(e.target.value) })}
                className={`w-full border border-slate-200 rounded-xl px-3 py-2 text-xs font-bold font-mono outline-none focus:border-indigo-500 ${editOrderData.payment_method === 'split' ? 'bg-slate-100 text-slate-500 cursor-not-allowed' : 'bg-slate-50'}`}
              />
            </div>
          </div>

          {/* Split Payment Breakdown Editor */}
          {editOrderData.payment_method === 'split' && (
            <div className="p-4 rounded-2xl bg-indigo-50/50 border border-indigo-200 space-y-3">
              <div className="flex items-center justify-between">
                <div className="text-xs font-black text-indigo-900">
                  تفاصيل الدفع المجزأ (تعديل الدفعات)
                </div>
                <button
                  type="button"
                  onClick={addEditSplitRow}
                  className="px-2.5 py-1 rounded-lg bg-indigo-600 text-white text-[11px] font-bold hover:bg-indigo-700 transition-colors"
                >
                  + إضافة دفعة
                </button>
              </div>

              <div className="space-y-2">
                {(editOrderData.payment_splits || []).map((split, sIdx) => (
                  <div key={sIdx} className="grid grid-cols-12 gap-2 items-center">
                    <div className="col-span-6">
                      <select
                        value={split.method || 'cash'}
                        onChange={(e) => updateEditSplitRow(sIdx, 'method', e.target.value)}
                        className="w-full bg-white border border-slate-200 rounded-xl px-3 py-2 text-xs font-bold outline-none focus:border-indigo-500"
                      >
                        <option value="cash">نقدي (كاش)</option>
                        <option value="card">فيزا / بطاقة</option>
                        <option value="bank_transfer">إنستاباي / تحويل بنكي</option>
                        <option value="wallet">محفظة إلكترونية</option>
                        <option value="debt">آجل (متبقي)</option>
                      </select>
                    </div>
                    <div className="col-span-5">
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        placeholder="المبلغ (ج.م)"
                        value={split.amount}
                        onChange={(e) => updateEditSplitRow(sIdx, 'amount', e.target.value)}
                        className="w-full bg-white border border-slate-200 rounded-xl px-3 py-2 text-xs font-bold font-mono outline-none focus:border-indigo-500"
                      />
                    </div>
                    <div className="col-span-1 flex justify-center">
                      <button
                        type="button"
                        onClick={() => removeEditSplitRow(sIdx)}
                        className="p-1.5 text-rose-500 hover:text-rose-700 hover:bg-rose-50 rounded-lg"
                        title="حذف الدفعة"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-indigo-200/70 text-[11px] font-bold text-slate-700">
                <span>
                  إجمالي المدفوع فعلياً:{' '}
                  <span className="font-mono font-black text-emerald-700">
                    {computeEditSplitsPaid(editOrderData.payment_splits).toLocaleString()} ج.م
                  </span>
                </span>
                <span>
                  الباقي غير المسدد:{' '}
                  <span className="font-mono font-black text-amber-700">
                    {Math.max(0, editTotal - computeEditSplitsPaid(editOrderData.payment_splits)).toLocaleString()} ج.م
                  </span>
                </span>
              </div>
            </div>
          )}

          {/* Invoice Discount */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700">خصم الفاتورة</label>
              <input
                type="number"
                min="0"
                step="0.01"
                value={editOrderData.invoice_discount}
                onChange={(e) => setEditOrderData({ ...editOrderData, invoice_discount: e.target.value === '' ? 0 : Number(e.target.value) })}
                className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs font-bold font-mono outline-none focus:border-indigo-500"
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700">نوع خصم الفاتورة</label>
              <select
                value={editOrderData.invoice_discount_type}
                onChange={(e) => setEditOrderData({ ...editOrderData, invoice_discount_type: e.target.value })}
                className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs font-bold outline-none focus:border-indigo-500"
              >
                <option value="amount">مبلغ ثابت (ج.م)</option>
                <option value="percent">نسبة مئوية (%)</option>
              </select>
            </div>
          </div>

          {/* Add Item to Edited Order */}
          <div className="space-y-2">
            <label className="text-xs font-bold text-slate-700">إضافة صنف إضافي للفاتورة</label>
            <div className="relative">
              <Search className="w-4 h-4 absolute right-3 top-1/2 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={editItemSearchQuery}
                onChange={(e) => {
                  setEditItemSearchQuery(e.target.value);
                  const q = e.target.value.toLowerCase().trim();
                  if (q.length > 1) {
                    setEditItemSearchResults(
                      inventory.filter(
                        (p) =>
                          p.name?.toLowerCase().includes(q) ||
                          p.barcode?.toLowerCase().includes(q)
                      ).slice(0, 5)
                    );
                  } else {
                    setEditItemSearchResults([]);
                  }
                }}
                placeholder="ابحث بالاسم أو الباركود لإضافة صنف..."
                className="w-full bg-slate-50 border border-slate-200 rounded-xl pr-10 pl-3 py-2 text-xs font-bold outline-none"
              />
            </div>
            {editItemSearchResults.length > 0 && (
              <div className="border border-slate-200 rounded-xl divide-y divide-slate-100 bg-white">
                {editItemSearchResults.map((prod) => (
                  <div
                    key={prod.id}
                    onClick={() => addEditItemFromSearch(prod)}
                    className="p-2.5 hover:bg-indigo-50 cursor-pointer flex items-center justify-between text-xs font-bold"
                  >
                    <span>
                      {prod.name}
                      {Array.isArray(prod.sizes) && prod.sizes.length > 0
                        ? ` (${prod.sizes.length} مقاس/لون — اضغط للاختيار)`
                        : ` (${prod.color || ''} ${prod.size_cut || ''})`}
                    </span>
                    <span className="text-indigo-600">{Number(prod.price).toLocaleString()} ج.م</span>
                  </div>
                ))}
              </div>
            )}
            {editPendingProduct && (
              <div className="p-3 bg-indigo-50/60 border border-indigo-200 rounded-xl space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-black text-indigo-900">
                    اختر اللون والمقاس لـ: {editPendingProduct.name}
                  </span>
                  <button
                    type="button"
                    onClick={() => setEditPendingProduct(null)}
                    className="text-xs font-bold text-slate-500 hover:text-rose-600"
                  >
                    إلغاء
                  </button>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2 max-h-56 overflow-y-auto">
                  {(editPendingProduct.sizes || []).map((s, sIdx) => {
                    const qty = Number(s.stock_level ?? 0);
                    const outOfStock = qty <= 0;
                    return (
                      <button
                        key={sIdx}
                        type="button"
                        disabled={outOfStock}
                        onClick={() =>
                          addEditItemFromSearch(
                            editPendingProduct,
                            s.size_name || '',
                            s.color_name || editPendingProduct.color || ''
                          )
                        }
                        className={`p-2 rounded-xl border text-center transition-all flex flex-col items-center gap-1 ${
                          outOfStock
                            ? 'bg-slate-100 border-slate-200 text-slate-400 cursor-not-allowed opacity-60'
                            : 'bg-white border-indigo-200 hover:border-indigo-600 hover:bg-indigo-50 cursor-pointer'
                        }`}
                      >
                        {(s.color_name || editPendingProduct.color) && (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-black bg-indigo-50 text-indigo-700 border border-indigo-200">
                            {s.color_name || editPendingProduct.color}
                          </span>
                        )}
                        <span className="text-sm font-black text-slate-900">{s.size_name || '-'}</span>
                        <span className={`text-[10px] font-bold ${outOfStock ? 'text-rose-500' : 'text-emerald-600'}`}>
                          {outOfStock ? 'نفذت الكمية' : `${qty} متوفر`}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Edited Items List */}
          <div className="border border-slate-200 rounded-2xl overflow-hidden">
            <table className="w-full text-right text-xs">
              <thead className="bg-slate-100 font-black text-slate-700">
                <tr>
                  <th className="p-3">الصنف</th>
                  <th className="p-3">السعر</th>
                  <th className="p-3">خصم الصنف</th>
                  <th className="p-3 text-center">الكمية</th>
                  <th className="p-3">الإجمالي</th>
                  <th className="p-3 text-center">حذف</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-bold">
                {editOrderData.items.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="p-5 text-center text-slate-400 font-bold">
                      لا توجد أصناف مسجلة في هذه الفاتورة — يمكنك إضافة أصناف من خانة البحث أعلاه.
                    </td>
                  </tr>
                ) : (
                  editOrderData.items.map((it, idx) => {
                    const gross = Number(it.price_at_time || 0) * Number(it.quantity || 1);
                    const discVal = Math.max(0, Number(it.discount || 0));
                    const lineDisc = it.discount_type === 'percent' ? (gross * discVal) / 100 : Math.min(gross, discVal);
                    const lineNet = Math.max(0, gross - lineDisc);
                    return (
                      <tr key={`${it.inventory_id}-${it.size || ''}-${idx}`}>
                        <td className="p-3">
                          <div>{it.name}</div>
                          {(it.size || it.size_cut || it.color) && (
                            <div className="text-[11px] text-slate-500 font-normal mt-0.5">
                              {[it.size || it.size_cut ? `مقاس: ${it.size || it.size_cut}` : '', it.color ? `لون: ${it.color}` : ''].filter(Boolean).join(' • ')}
                            </div>
                          )}
                        </td>
                        <td className="p-3 font-mono">{Number(it.price_at_time || 0).toLocaleString()} ج.م</td>
                        <td className="p-3">
                          <div className="flex items-center gap-1">
                            <input
                              type="number"
                              min="0"
                              step="0.01"
                              value={it.discount || 0}
                              onChange={(e) => updateEditItemField(idx, 'discount', Math.max(0, Number(e.target.value || 0)))}
                              className="w-16 bg-slate-50 border border-slate-200 rounded-lg px-2 py-1 text-xs font-mono outline-none"
                            />
                            <select
                              value={it.discount_type || 'amount'}
                              onChange={(e) => updateEditItemField(idx, 'discount_type', e.target.value)}
                              className="bg-slate-50 border border-slate-200 rounded-lg px-1.5 py-1 text-[11px] font-bold outline-none"
                            >
                              <option value="amount">ج.م</option>
                              <option value="percent">%</option>
                            </select>
                          </div>
                        </td>
                        <td className="p-3 text-center">
                          <div className="flex items-center justify-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => updateEditItemQty(idx, -1)}
                              className="w-6 h-6 rounded bg-slate-100 hover:bg-slate-200 flex items-center justify-center font-bold"
                            >
                              -
                            </button>
                            <span className="w-6 text-center font-mono">{it.quantity}</span>
                            <button
                              type="button"
                              onClick={() => updateEditItemQty(idx, 1)}
                              className="w-6 h-6 rounded bg-slate-100 hover:bg-slate-200 flex items-center justify-center font-bold"
                            >
                              +
                            </button>
                          </div>
                        </td>
                        <td className="p-3 font-black text-indigo-600 font-mono">
                          {lineNet.toLocaleString()} ج.م
                        </td>
                        <td className="p-3 text-center">
                          <button
                            type="button"
                            onClick={() => removeEditItem(idx)}
                            className="text-rose-500 hover:text-rose-700"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          {/* Edit Totals */}
          <div className="flex flex-wrap items-center justify-between gap-3 p-4 bg-slate-50 rounded-2xl border border-slate-200 font-bold text-xs">
            <div>
              <span>المجموع الفرعي: </span>
              <span className="font-mono">{editSubtotal.toLocaleString()} ج.م</span>
            </div>
            <div>
              <span>الإجمالي بعد الخصم: </span>
              <span className="font-mono text-base font-black text-indigo-600">
                {editTotal.toLocaleString()} ج.م
              </span>
            </div>
            <div>
              <span>المتبقي: </span>
              <span className={`font-mono font-black ${Math.max(0, editTotal - Number(editOrderData.paid_amount || 0)) > 0 ? 'text-amber-600' : 'text-emerald-600'}`}>
                {Math.max(0, editTotal - Number(editOrderData.paid_amount || 0)).toLocaleString()} ج.م
              </span>
            </div>
          </div>

          <div className="flex items-center gap-3 pt-3 border-t border-slate-100">
            <Button
              type="submit"
              variant="primary"
              size="lg"
              isLoading={editSubmitting}
              className="flex-1 !rounded-2xl"
            >
              حفظ التعديلات
            </Button>
            <Button
              type="button"
              variant="outline"
              size="lg"
              onClick={() => setShowEditInvoiceModal(false)}
            >
              إلغاء
            </Button>
          </div>
        </form>
      </Modal>

      {/* INTER-BRANCH STOCK REQUEST MODAL */}
      <SmartStockRequestModal
        isOpen={showStockRequestModal}
        onClose={() => {
          setShowStockRequestModal(false);
          setRequestPreselectedSize(null);
        }}
        product={requestProduct}
        preselectedSize={requestPreselectedSize}
        activeBranchId={activeBranchId}
        branches={transferBranches}
      />

      {/* RETURN DETAILS MODAL */}
      <Modal
        isOpen={showReturnDetailsModal}
        onClose={() => setShowReturnDetailsModal(false)}
        title="تفاصيل المرتجع 📋"
        subtitle={`مرتجع رقم RET-${selectedReturnDetails?.id} (طلب #${selectedReturnDetails?.original_order_id || selectedReturnDetails?.order_id})`}
        maxWidth="max-w-md"
      >
        {selectedReturnDetails && (
          <div className="space-y-4">
            <div className="p-4 bg-slate-50 rounded-2xl border border-slate-200 space-y-2 text-xs font-bold text-slate-700">
              <div className="flex justify-between">
                <span>العميل:</span>
                <span>{selectedReturnDetails.customer_name}</span>
              </div>
              <div className="flex justify-between">
                <span>الهاتف:</span>
                <span>{selectedReturnDetails.customer_phone || '-'}</span>
              </div>
              <div className="flex justify-between">
                <span>البائع:</span>
                <span>{selectedReturnDetails.seller_name || '-'}</span>
              </div>
              <div className="flex justify-between">
                <span>تاريخ المرتجع:</span>
                <span dir="ltr">
                  {new Date(selectedReturnDetails.return_date || selectedReturnDetails.created_at).toLocaleString('ar-EG')}
                </span>
              </div>
              <div className="flex justify-between pt-2 border-t border-slate-200 text-sm font-black text-rose-600">
                <span>المبلغ المسترد:</span>
                <span>{Number(selectedReturnDetails.total_return_amount).toLocaleString()} ج.م</span>
              </div>
            </div>

            <Button
              variant="outline"
              size="lg"
              className="w-full !rounded-2xl"
              onClick={() => setShowReturnDetailsModal(false)}
            >
              إغلاق
            </Button>
          </div>
        )}
      </Modal>

      {/* 80mm RETURN RECEIPT MODAL */}
      <Modal
        isOpen={showReturnReceiptModal}
        onClose={() => setShowReturnReceiptModal(false)}
        maxWidth="max-w-sm"
        hideHeader={true}
        plain={true}
        bodyClassName="p-2 sm:p-4 flex justify-center overflow-visible"
      >
        {completedReturn && (
          <ThermalReceipt
            id="printable-return-receipt"
            type="return"
            branchId={completedReturn.branch_id || (activeBranchId !== 'all' ? activeBranchId : null) || user?.branch_id}
            branchLogo={completedReturn.branch_logo || completedReturn.branch_logo_url}
            orderNumber={`RET-${completedReturn.return_id}`}
            originalOrderId={completedReturn.original_order_number || completedReturn.original_order_id}
            date={completedReturn.created_at}
            customerName={completedReturn.customer_name}
            customerPhone={completedReturn.customer_phone}
            sellerName={completedReturn.seller_name}
            paymentMethod={(() => {
              const method = completedReturn.refund_method ?? returnRefundMethod ?? 'cash';
              return method === 'customer_credit' || method === 'wallet_credit'
                ? 'رصيد محفظة العميل'
                : getPaymentMethodArabic(method);
            })()}
            branchName={
              completedReturn.branch_name ||
              (activeBranchId && activeBranchId !== 'all'
                ? branches.find((b) => b.id.toString() === activeBranchId.toString())?.name
                : '') ||
              settings.store_name ||
              settings.store_address
            }
            storePhone={
              branches.find((b) => b.name === completedReturn.branch_name || b.id?.toString() === completedReturn.branch_id?.toString())?.phone ||
              settings.store_phone ||
              ''
            }
            storeAddress={
              branches.find((b) => b.name === completedReturn.branch_name || b.id?.toString() === completedReturn.branch_id?.toString())?.location ||
              settings.store_address ||
              ''
            }
            items={completedReturn.items}
            subtotal={completedReturn.total_return_amount}
            totalReturnAmount={completedReturn.total_return_amount}
            totalAmount={completedReturn.total_return_amount}
            paidAmount={completedReturn.total_return_amount}
            changeAmount={0}
            remainingAmount={0}
            footerMessage="تم تسجيل الإرجاع وإعادة الأصناف للمخزون • شكراً لتعاملكم معنا"
            onPrint={() => printElement('printable-return-receipt', `إيصال مرتجع #${completedReturn.return_id}`)}
            onClose={() => setShowReturnReceiptModal(false)}
          />
        )}
      </Modal>

      {/* SIZE SELECTION MODAL */}
      <Modal
        isOpen={showSizeModal}
        onClose={() => {
          setShowSizeModal(false);
          setPendingProduct(null);
        }}
        title="اختيار اللون والمقاس 🎨📏"
        subtitle="اختر اللون والمقاس المطلوب لإضافته للفاتورة"
        maxWidth="max-w-xl"
      >
        {pendingProduct && (
          <div className="space-y-4">
            {/* Product preview */}
            <div className="flex items-center gap-3.5 bg-slate-50 p-3 rounded-2xl border border-slate-200">
              <div className="w-14 h-14 rounded-xl bg-white border border-slate-200 overflow-hidden shrink-0 flex items-center justify-center">
                {pendingProduct.image_url ? (
                  <img
                    src={pendingProduct.image_url}
                    alt={pendingProduct.name}
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <Tag className="w-6 h-6 text-slate-300" />
                )}
              </div>
              <div className="flex-1 min-w-0">
                <h4 className="font-black text-slate-900 text-sm truncate">{pendingProduct.name}</h4>
                <div className="flex items-center gap-2 text-xs font-bold text-slate-500 mt-0.5">
                  {pendingProduct.color && (
                    <span className="text-slate-700 bg-white px-2 py-0.5 rounded border border-slate-200">
                      {pendingProduct.color}
                    </span>
                  )}
                  <span className="font-mono text-indigo-600 font-bold" dir="ltr">
                    {pendingProduct.barcode || `#${pendingProduct.id}`}
                  </span>
                </div>
                <p className="text-indigo-600 font-black text-xs mt-1">
                  {Number(pendingProduct.price || 0).toLocaleString()} ج.م
                </p>
              </div>
            </div>

            {/* Sizes and Colors selection */}
            <div className="space-y-2">
              <label className="text-xs font-black text-slate-700 block">
                اختر اللون والمقاس المطلوب لإضافته للفاتورة:
              </label>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 max-h-96 overflow-y-auto p-1">
                {(pendingProduct.sizes || []).map((s, idx) => {
                  const qty = Number(s.stock_level ?? 0);
                  const isOutOfStock = qty <= 0;
                  const sNameLower = String(s.size_name || '').trim().toLowerCase();
                  const sColorLower = String(s.color_name || '').trim().toLowerCase();

                  const otherBranchesForSize = (sizeBranchAvail?.branches || [])
                    .filter((b) => {
                      if (activeBranchId && activeBranchId !== 'all' && Number(b.branch_id) === Number(activeBranchId)) {
                        return false;
                      }
                      return true;
                    })
                    .map((b) => {
                      const matches = (b.sizes || []).filter((bsz) => {
                        const bSizeLower = String(bsz.size_name || '').trim().toLowerCase();
                        if (bSizeLower !== sNameLower) return false;
                        if (!sColorLower) return true;
                        const bColorLower = String(bsz.color_name || '').trim().toLowerCase();
                        return !bColorLower || bColorLower === sColorLower;
                      });
                      const availQty = matches.reduce((sum, m) => sum + Number(m.stock_level || 0), 0);
                      return { branch_id: b.branch_id, branch_name: b.branch_name, availQty };
                    })
                    .filter((b) => b.availQty > 0);

                  const totalOtherBranchQty = otherBranchesForSize.reduce((sum, b) => sum + b.availQty, 0);

                  return (
                    <div
                      key={idx}
                      className={`p-3 rounded-2xl border-2 text-center transition-all flex flex-col items-center justify-between gap-1.5 ${
                        isOutOfStock
                          ? otherBranchesForSize.length > 0
                            ? 'bg-amber-50/40 border-amber-200'
                            : 'bg-slate-50 border-slate-200'
                          : 'bg-white border-slate-200 hover:border-indigo-600 hover:bg-indigo-50/50 hover:shadow-sm cursor-pointer'
                      }`}
                      onClick={() => {
                        if (isOutOfStock) return;
                        addToCart(pendingProduct, s.size_name, s);
                        setShowSizeModal(false);
                        setPendingProduct(null);
                      }}
                    >
                      <div className="flex flex-col items-center gap-1 w-full">
                        {s.color_name && (
                          <span className="px-2.5 py-0.5 rounded-full text-xs font-black bg-indigo-50 text-indigo-700 border border-indigo-200">
                            {s.color_name}
                          </span>
                        )}
                        <span className="text-base font-black text-slate-900">{s.size_name}</span>
                        <span
                          className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                            isOutOfStock
                              ? 'bg-rose-50 text-rose-600 border border-rose-200'
                              : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                          }`}
                        >
                          {isOutOfStock ? 'نفذت الكمية (0)' : `${qty} متوفر`}
                        </span>

                        {/* Other branches availability for this exact size/color */}
                        {transferBranches.length > 1 && (
                          sizeBranchLoading ? (
                            <span className="text-[9px] font-bold text-slate-400">فحص الفروع...</span>
                          ) : otherBranchesForSize.length > 0 ? (
                            <div className="flex flex-wrap items-center justify-center gap-1 mt-0.5 w-full">
                              {otherBranchesForSize.slice(0, 2).map((ob) => (
                                <span
                                  key={ob.branch_id}
                                  className="text-[9px] font-black px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200"
                                >
                                  {ob.branch_name}: <span className="font-mono">{ob.availQty}</span>
                                </span>
                              ))}
                              {otherBranchesForSize.length > 2 && (
                                <span className="text-[9px] font-bold text-indigo-700">
                                  +{otherBranchesForSize.length - 2} فروع ({totalOtherBranchQty})
                                </span>
                              )}
                            </div>
                          ) : isOutOfStock ? (
                            <span className="text-[9px] font-bold text-slate-400 mt-0.5">
                              غير متوفر بأي فرع آخر
                            </span>
                          ) : null
                        )}
                      </div>

                      {isOutOfStock && canRequestBranchStock && transferBranches.length > 1 && otherBranchesForSize.length > 0 && (
                        <button
                          type="button"
                          onClick={(ev) => {
                            ev.stopPropagation();
                            const targetProd = pendingProduct;
                            setShowSizeModal(false);
                            setPendingProduct(null);
                            openStockRequestModal(targetProd, s);
                          }}
                          className="mt-0.5 w-full px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-[10px] font-black transition-colors cursor-pointer"
                        >
                          طلب من فرع ({totalOtherBranchQty}) 🚚
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="flex justify-end pt-2 border-t border-slate-100">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setShowSizeModal(false);
                  setPendingProduct(null);
                }}
              >
                إلغاء
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {/* CHECKOUT MODAL */}
      <Modal
        isOpen={showCheckoutModal}
        onClose={() => setShowCheckoutModal(false)}
        title="إتمام عملية البيع والدفع 💳"
        subtitle={`المبلغ الإجمالي المطلوب تحصيله: ${grandTotal.toLocaleString()} ج.م`}
        maxWidth="max-w-2xl"
      >
        <form onSubmit={handleCheckoutSubmit} className="space-y-5">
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
              {showSuggestions && customerSuggestions.length > 0 && (
                <div className="absolute top-full right-0 left-0 bg-white border border-slate-200 rounded-2xl shadow-xl z-50 mt-1 max-h-48 overflow-y-auto divide-y divide-slate-100">
                  {customerSuggestions.map((c) => (
                    <div
                      key={c.id}
                      onClick={() => {
                        setCustomerName(c.name);
                        setCustomerPhone(c.phone);
                        setSelectedCustomerWallet(Number(c.wallet_balance || 0));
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

          {selectedCustomerWallet > 0 && (
            <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-2xl flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-xs font-bold text-emerald-800">
                <Wallet className="w-4 h-4 text-emerald-600 shrink-0" />
                <span>
                  رصيد محفظة العميل المتاح:{' '}
                  <strong className="font-black text-emerald-900">
                    <MaskedBalance value={selectedCustomerWallet} category="customers" suffix="ج.م" />
                  </strong>
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  const usable = Math.min(selectedCustomerWallet, grandTotal);
                  if (usable >= grandTotal) {
                    setIsSplitPayment(false);
                    setPaymentMethod('customer_credit');
                    setPaidAmount(grandTotal.toString());
                  } else {
                    setIsSplitPayment(true);
                    setSplitMethod1('customer_credit');
                    setSplitAmount1(usable.toString());
                    setSplitMethod2('cash');
                    setSplitAmount2(Math.max(0, grandTotal - usable).toString());
                  }
                }}
                className="px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black transition-colors shrink-0"
              >
                استخدام رصيد المحفظة
              </button>
            </div>
          )}

          {isAdmin && (!activeBranchId || activeBranchId === 'all') && (
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700">فرع إصدار الفاتورة *</label>
              <select
                value={checkoutBranchId}
                onChange={(e) => {
                  setCheckoutBranchId(e.target.value);
                  setSellerId('');
                }}
                className="w-full bg-white border-2 border-slate-200 rounded-xl px-3.5 py-2.5 text-sm font-bold text-slate-800 outline-none focus:border-indigo-600 transition-colors"
                required
              >
                {branches.map((b) => (
                  <option key={b.id} value={b.id.toString()}>
                    {b.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="space-y-1.5">
            <label className="text-xs font-bold text-slate-700">الموظف البائع *</label>
            <select
              value={sellerId}
              onChange={(e) => setSellerId(e.target.value)}
              className="w-full bg-white border-2 border-slate-200 rounded-xl px-3.5 py-2.5 text-sm font-bold text-slate-800 outline-none focus:border-indigo-600 transition-colors"
              required
            >
              <option value="">{checkoutEmployees.length === 0 ? '⚠️ لا يوجد بائعون داخل الدوام حالياً (يرجى تسجيل الحضور)' : 'اختر الموظف البائع...'}</option>
              {checkoutEmployees.map((emp) => (
                <option key={emp.id} value={emp.id.toString()}>
                  {emp.name} {emp.job_title ? `(${emp.job_title})` : ''}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <label className="text-xs font-bold text-slate-700">طريقة الدفع</label>
              {/* Split Payment Toggle */}
              <button
                type="button"
                onClick={() => {
                  const next = !isSplitPayment;
                  setIsSplitPayment(next);
                  if (next) {
                    const half = Math.round(grandTotal / 2);
                    setSplitMethod1('cash');
                    setSplitAmount1(half > 0 ? half.toString() : '');
                    setSplitMethod2('bank_transfer');
                    setSplitAmount2((grandTotal - half) > 0 ? (grandTotal - half).toString() : '');
                  }
                }}
                className={`px-3 py-1 rounded-xl font-bold text-xs transition-all flex items-center gap-1.5 ${
                  isSplitPayment
                    ? 'bg-purple-600 text-white shadow-sm'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                <ArrowRightLeft className="w-3.5 h-3.5" />
                <span>{isSplitPayment ? 'دفع مجزأ مفعل ✓' : 'دفع مجزأ بطريقتين (Split)'}</span>
              </button>
            </div>

            {!isSplitPayment ? (
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {[
                  { id: 'cash', label: 'نقدي (كاش بالدرج)', icon: DollarSign },
                  { id: 'bank_transfer', label: 'انستاباي / بنكي', icon: Building2 },
                  { id: 'card', label: 'بطاقة (فيزا)', icon: CreditCard },
                  { id: 'wallet', label: 'فودافون كاش', icon: Phone },
                  { id: 'customer_credit', label: `محفظة العميل${selectedCustomerWallet > 0 ? ` (${isCategoryMasked('customers') ? '••••••' : selectedCustomerWallet.toLocaleString()})` : ''}`, icon: Wallet, disabled: selectedCustomerWallet <= 0 },
                  { id: 'debt', label: 'آجل (مديونية)', icon: Clock },
                ].map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    disabled={m.disabled}
                    onClick={() => {
                      setPaymentMethod(m.id);
                      if (m.id === 'debt') {
                        setPaidAmount('0');
                      } else if (m.id === 'customer_credit') {
                        setPaidAmount(Math.min(selectedCustomerWallet, grandTotal).toString());
                      } else if (paymentMethod === 'debt' || Number(paidAmount) === 0) {
                        setPaidAmount(grandTotal.toString());
                      }
                    }}
                    className={`flex flex-col items-center justify-center p-2.5 rounded-2xl border-2 font-bold text-xs transition-all ${
                      m.disabled
                        ? 'opacity-40 cursor-not-allowed border-slate-100 bg-slate-50 text-slate-400'
                        : paymentMethod === m.id
                        ? m.id === 'debt'
                          ? 'border-amber-600 bg-amber-50 text-amber-800 shadow-sm cursor-pointer'
                          : m.id === 'customer_credit'
                          ? 'border-emerald-600 bg-emerald-50 text-emerald-800 shadow-sm cursor-pointer'
                          : 'border-indigo-600 bg-indigo-50/50 text-indigo-700 shadow-sm cursor-pointer'
                        : 'border-slate-200 text-slate-600 hover:bg-slate-50 cursor-pointer'
                    }`}
                  >
                    <m.icon className="w-4 h-4 mb-1" />
                    <span className="text-[11px] text-center leading-tight">{m.label}</span>
                  </button>
                ))}
              </div>
            ) : (
              <div className="space-y-3 p-3.5 bg-purple-50/50 border border-purple-200 rounded-2xl">
                <div className="text-xs font-black text-purple-950 flex flex-wrap items-center justify-between gap-2">
                  <span>توزيع الدفع المجزأ:</span>
                  <div className="inline-flex items-center rounded-xl bg-white border border-purple-200 p-0.5 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setSplitCalcMode('auto')}
                      className={`px-2.5 py-1 rounded-lg font-bold transition-colors cursor-pointer ${
                        splitCalcMode === 'auto'
                          ? 'bg-purple-600 text-white'
                          : 'text-slate-600 hover:bg-slate-100'
                      }`}
                    >
                      حساب تلقائي للمتبقي
                    </button>
                    <button
                      type="button"
                      onClick={() => setSplitCalcMode('manual')}
                      className={`px-2.5 py-1 rounded-lg font-bold transition-colors cursor-pointer ${
                        splitCalcMode === 'manual'
                          ? 'bg-purple-600 text-white'
                          : 'text-slate-600 hover:bg-slate-100'
                      }`}
                    >
                      كتابة يدوية حرة
                    </button>
                  </div>
                  <span className="text-[11px] font-bold text-slate-500">
                    الإجمالي المطلوب: {grandTotal.toLocaleString()} ج.م
                  </span>
                </div>

                {/* Method 1 */}
                <div className="p-3 bg-white border border-slate-200 rounded-xl space-y-2">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="text-xs font-bold text-slate-700">الوسيلة الأولى:</span>
                    <div className="flex flex-wrap gap-1">
                      {[
                        { id: 'cash', label: 'كاش (بالدرج)' },
                        { id: 'bank_transfer', label: 'انستاباي / بنكي' },
                        { id: 'card', label: 'فيزا' },
                        { id: 'wallet', label: 'فودافون كاش' },
                        ...(selectedCustomerWallet > 0 ? [{ id: 'customer_credit', label: `محفظة العميل (${isCategoryMasked('customers') ? '••••••' : selectedCustomerWallet.toLocaleString()})` }] : []),
                        { id: 'debt', label: 'آجل (متبقي)' },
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
                          className={`px-2 py-0.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                            splitMethod1 === m.id
                              ? m.id === 'debt'
                                ? 'bg-amber-600 text-white'
                                : 'bg-purple-600 text-white'
                              : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                          }`}
                        >
                          {m.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Input
                      type="number"
                      step="any"
                      min="0"
                      value={splitAmount1}
                      onChange={(e) => {
                        const val = e.target.value;
                        setSplitAmount1(val);
                        if (splitCalcMode === 'auto') {
                          const num = Number(val) || 0;
                          if (num >= 0) {
                            setSplitAmount2(Math.max(0, grandTotal - num).toString());
                          }
                        }
                      }}
                      placeholder="المبلغ للوسيلة الأولى..."
                      className="font-black text-base"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const cur2 = Number(splitAmount2) || 0;
                        setSplitAmount1(Math.max(0, grandTotal - cur2).toString());
                      }}
                      className="px-2.5 py-2.5 whitespace-nowrap bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold rounded-xl cursor-pointer"
                    >
                      تكملة الإجمالي
                    </button>
                  </div>
                </div>

                {/* Method 2 */}
                <div className="p-3 bg-white border border-slate-200 rounded-xl space-y-2">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="text-xs font-bold text-slate-700">الوسيلة الثانية:</span>
                    <div className="flex flex-wrap gap-1">
                      {[
                        { id: 'cash', label: 'كاش (بالدرج)' },
                        { id: 'bank_transfer', label: 'انستاباي / بنكي' },
                        { id: 'card', label: 'فيزا' },
                        { id: 'wallet', label: 'فودافون كاش' },
                        ...(selectedCustomerWallet > 0 ? [{ id: 'customer_credit', label: `محفظة العميل (${isCategoryMasked('customers') ? '••••••' : selectedCustomerWallet.toLocaleString()})` }] : []),
                        { id: 'debt', label: 'آجل (متبقي)' },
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
                          className={`px-2 py-0.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                            splitMethod2 === m.id
                              ? m.id === 'debt'
                                ? 'bg-amber-600 text-white'
                                : 'bg-purple-600 text-white'
                              : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                          }`}
                        >
                          {m.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Input
                      type="number"
                      step="any"
                      min="0"
                      value={splitAmount2}
                      onChange={(e) => {
                        const val = e.target.value;
                        setSplitAmount2(val);
                        if (splitCalcMode === 'auto') {
                          const num = Number(val) || 0;
                          if (num >= 0) {
                            setSplitAmount1(Math.max(0, grandTotal - num).toString());
                          }
                        }
                      }}
                      placeholder="المبلغ للوسيلة الثانية..."
                      className="font-black text-base"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const cur1 = Number(splitAmount1) || 0;
                        setSplitAmount2(Math.max(0, grandTotal - cur1).toString());
                      }}
                      className="px-2.5 py-2.5 whitespace-nowrap bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold rounded-xl cursor-pointer"
                    >
                      تكملة الإجمالي
                    </button>
                  </div>
                </div>

                {/* Accounting Drawer Balance Note */}
                {(() => {
                  const a1 = Number(splitAmount1) || 0;
                  const a2 = Number(splitAmount2) || 0;
                  const grossDrawerCash = (splitMethod1 === 'cash' ? a1 : 0) + (splitMethod2 === 'cash' ? a2 : 0);
                  const electronicTotal =
                    (['bank_transfer', 'card', 'wallet'].includes(splitMethod1) ? a1 : 0) +
                    (['bank_transfer', 'card', 'wallet'].includes(splitMethod2) ? a2 : 0);
                  const customerCreditSplit =
                    (splitMethod1 === 'customer_credit' ? a1 : 0) +
                    (splitMethod2 === 'customer_credit' ? a2 : 0);
                  const totalPaidSplit = grossDrawerCash + electronicTotal + customerCreditSplit;
                  const splitChange = Math.max(0, totalPaidSplit - grandTotal);
                  const netDrawerCash = (splitChange > 0 && saveChangeToWallet) ? grossDrawerCash : Math.max(0, grossDrawerCash - splitChange);
                  const remainingDebt = Math.max(0, grandTotal - totalPaidSplit);

                  return (
                    <div className="p-2.5 bg-white rounded-xl border border-purple-200 space-y-1 text-xs">
                      <div className="flex justify-between items-center font-bold">
                        <span className="text-slate-600">إجمالي المحصل فعلياً:</span>
                        <span className="font-black text-slate-900">{totalPaidSplit.toLocaleString()} ج.م</span>
                      </div>
                      <div className="flex justify-between items-center font-bold text-emerald-700">
                        <span>يدخل درج الكاشير (صافي كاش):</span>
                        <span className="font-black">
                          {netDrawerCash.toLocaleString()} ج.م
                          {splitChange > 0 && grossDrawerCash > netDrawerCash && (
                            <span className="text-[10px] text-slate-500 font-normal mr-1">
                              (مستلم: {grossDrawerCash.toLocaleString()} - باقي: {splitChange.toLocaleString()})
                            </span>
                          )}
                        </span>
                      </div>
                      {electronicTotal > 0 && (
                        <div className="flex justify-between items-center font-bold text-indigo-700">
                          <span>تحصيل إلكتروني (خارج درج الكاشير):</span>
                          <span className="font-black">{electronicTotal.toLocaleString()} ج.م</span>
                        </div>
                      )}
                      {customerCreditSplit > 0 && (
                        <div className="flex justify-between items-center font-bold text-emerald-700">
                          <span>خصم من محفظة العميل:</span>
                          <span className="font-black">{customerCreditSplit.toLocaleString()} ج.م</span>
                        </div>
                      )}
                      {splitChange > 0 && customerPhone.trim().length > 0 && (
                        <label className="flex items-center gap-2 p-2 bg-emerald-50 border border-emerald-200 rounded-xl cursor-pointer font-bold text-emerald-800 mt-1">
                          <input
                            type="checkbox"
                            checked={saveChangeToWallet}
                            onChange={(e) => setSaveChangeToWallet(e.target.checked)}
                            className="w-4 h-4 accent-emerald-600 rounded"
                          />
                          <span>
                            حفظ الباقي ({splitChange.toLocaleString()} ج.م) في محفظة العميل
                          </span>
                        </label>
                      )}
                      {remainingDebt > 0 && (
                        <div className="flex justify-between items-center font-bold text-amber-700">
                          <span>متبقي آجل على العميل:</span>
                          <span className="font-black">{remainingDebt.toLocaleString()} ج.م</span>
                        </div>
                      )}
                      <div className="flex justify-between items-center font-bold text-slate-500 pt-1 border-t border-slate-100">
                        <span>حالة الفاتورة:</span>
                        <span className={`font-black ${totalPaidSplit >= grandTotal ? 'text-emerald-600' : 'text-amber-700'}`}>
                          {totalPaidSplit >= grandTotal
                            ? `خالصة بالكامل ${splitChange > 0 ? `(باقي للعميل: ${splitChange.toLocaleString()} ج.م)` : '✓'}`
                            : `آجل / غير خالصة (متبقي: ${remainingDebt.toLocaleString()} ج.م)`}
                        </span>
                      </div>
                    </div>
                  );
                })()}
              </div>
            )}
          </div>

          {!isSplitPayment && (
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <label className="text-xs font-bold text-slate-700">
                  {paymentMethod === 'debt' ? 'المبلغ المدفوع مقدماً (اختياري - 0 للآجل بالكامل)' : 'المبلغ المدفوع (ج.م)'}
                </label>
                <span className="text-xs font-bold text-slate-500">
                  {Number(paidAmount || 0) >= grandTotal ? 'الباقي للعميل:' : 'المتبقي آجل على العميل:'}{' '}
                  <span
                    className={`font-black ${
                      Number(paidAmount || 0) - grandTotal >= 0 ? 'text-emerald-600' : 'text-amber-700'
                    }`}
                  >
                    {Math.abs(Number(paidAmount || 0) - grandTotal).toLocaleString()} ج.م
                  </span>
                </span>
              </div>
              <Input
                type="number"
                step="any"
                min="0"
                value={paidAmount}
                onChange={(e) => setPaidAmount(e.target.value)}
                placeholder={paymentMethod === 'debt' ? '0 للآجل بالكامل أو أدخل الدفعة المقدمة...' : 'أدخل المبلغ المدفوع...'}
                className="font-black text-lg text-indigo-600"
              />
              {Number(paidAmount || 0) > grandTotal && customerPhone.trim().length > 0 && (
                <label className="flex items-center gap-2 p-2.5 bg-emerald-50 border border-emerald-200 rounded-xl cursor-pointer text-xs font-bold text-emerald-800">
                  <input
                    type="checkbox"
                    checked={saveChangeToWallet}
                    onChange={(e) => setSaveChangeToWallet(e.target.checked)}
                    className="w-4 h-4 accent-emerald-600 rounded"
                  />
                  <span>
                    حفظ الباقي ({(Number(paidAmount || 0) - grandTotal).toLocaleString()} ج.م) كرصيد في محفظة العميل بدلاً من إرجاعه نقداً
                  </span>
                </label>
              )}
              <div className="flex flex-wrap gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => {
                    setPaymentMethod('debt');
                    setPaidAmount('0');
                  }}
                  className="px-3 py-1 bg-amber-50 hover:bg-amber-100 border border-amber-200 rounded-xl text-xs font-black text-amber-800 transition-colors cursor-pointer"
                >
                  آجل بالكامل (0 ج.م)
                </button>
                {[grandTotal, 100, 200, 500, 1000].map((amt) => (
                  <button
                    key={amt}
                    type="button"
                    onClick={() => setPaidAmount(amt.toString())}
                    className="px-3 py-1 bg-slate-100 hover:bg-slate-200 rounded-xl text-xs font-black text-slate-700 transition-colors cursor-pointer"
                  >
                    {amt === grandTotal ? 'المبلغ بالظبط' : `${amt} ج.م`}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="pt-2 border-t border-slate-100 space-y-3">
            <label className="flex items-center gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={needsAlteration}
                onChange={(e) => setNeedsAlteration(e.target.checked)}
                className="w-4 h-4 rounded text-indigo-600 focus:ring-indigo-500 accent-indigo-600"
              />
              <span className="text-xs font-bold text-slate-800">
                يحتاج هذا الطلب لتعديل أو تفصيل (بروفة) ✂️
              </span>
            </label>

            {needsAlteration && (
              <Input
                label="موعد استلام التعديل"
                type="date"
                icon={Calendar}
                value={alterationDueDate}
                onChange={(e) => setAlterationDueDate(e.target.value)}
              />
            )}
          </div>

          <div className="flex items-center gap-3 pt-4 border-t border-slate-100">
            <Button
              type="submit"
              variant="primary"
              size="lg"
              isLoading={checkoutSubmitting}
              className="flex-1 !rounded-2xl !py-3.5 !bg-indigo-600 hover:!bg-indigo-700 font-black text-base"
            >
              تأكيد وحفظ الفاتورة
            </Button>
            <Button
              type="button"
              variant="outline"
              size="lg"
              onClick={() => setShowCheckoutModal(false)}
            >
              إلغاء
            </Button>
          </div>
        </form>
      </Modal>

      {/* 80mm THERMAL RECEIPT MODAL */}
      {/* 80mm THERMAL RECEIPT MODAL */}
      <Modal
        isOpen={showInvoiceModal}
        onClose={() => setShowInvoiceModal(false)}
        maxWidth="max-w-sm"
        hideHeader={true}
        plain={true}
        bodyClassName="p-2 sm:p-4 flex justify-center overflow-visible"
      >
        {completedOrder && (
          <ThermalReceipt
            id="printable-receipt"
            type="sale"
            branchId={completedOrder.branch_id || (activeBranchId !== 'all' ? activeBranchId : null) || user?.branch_id}
            branchLogo={completedOrder.branch_logo || completedOrder.branch_logo_url}
            orderNumber={completedOrder.order_number}
            date={completedOrder.created_at}
            customerName={completedOrder.customer_name}
            customerPhone={completedOrder.customer_phone}
            sellerName={completedOrder.seller_name}
            paymentMethod={completedOrder.payment_method}
            paymentSplits={completedOrder.payment_splits}
            cashAmount={completedOrder.cash_amount}
            bankTransferAmount={completedOrder.bank_transfer_amount}
            cardAmount={completedOrder.card_amount}
            walletAmount={completedOrder.wallet_amount}
            customerCreditAmount={completedOrder.customer_credit_amount}
            walletOverpaymentAmount={completedOrder.wallet_overpayment_amount}
            customerWalletBalance={completedOrder.customer_wallet_balance}
            branchName={
              completedOrder.branch_name ||
              (activeBranchId && activeBranchId !== 'all'
                ? branches.find((b) => b.id.toString() === activeBranchId.toString())?.name
                : '') ||
              settings.store_name ||
              ''
            }
            storePhone={
              branches.find((b) => b.id?.toString() === completedOrder.branch_id?.toString())?.phone ||
              branches.find((b) => b.name === completedOrder.branch_name)?.phone ||
              (activeBranchId && activeBranchId !== 'all'
                ? branches.find((b) => b.id.toString() === activeBranchId.toString())?.phone
                : '') ||
              settings.store_phone ||
              ''
            }
            storeAddress={
              branches.find((b) => b.id?.toString() === completedOrder.branch_id?.toString())?.location ||
              branches.find((b) => b.name === completedOrder.branch_name)?.location ||
              (activeBranchId && activeBranchId !== 'all'
                ? branches.find((b) => b.id.toString() === activeBranchId.toString())?.location
                : '') ||
              settings.store_address ||
              ''
            }
            items={completedOrder.items}
            subtotal={completedOrder.subtotal}
            discount={completedOrder.discount}
            taxRate={Number(settings.tax_rate || 0)}
            totalAmount={completedOrder.total_amount}
            paidAmount={completedOrder.paid_amount}
            changeAmount={completedOrder.change_amount}
            remainingAmount={Math.max(0, (completedOrder.total_amount || 0) - (completedOrder.paid_amount || 0))}
            footerMessage={settings.cashier_footer}
            onPrint={() => printElement('printable-receipt', `فاتورة #${completedOrder.order_number}`)}
            onClose={() => setShowInvoiceModal(false)}
          />
        )}
      </Modal>

      {/* IMAGE LIGHTBOX MODAL */}
      <ImageLightboxModal
        isOpen={lightboxState.open}
        items={lightboxState.items}
        initialIndex={lightboxState.index}
        onClose={() => setLightboxState((prev) => ({ ...prev, open: false }))}
      />
    </div>
  );
}

export default POS;
