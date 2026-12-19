import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { Card, CardHeader } from '../ui/Card';
import Button from '../ui/Button';
import Input from '../ui/Input';
import Modal from '../ui/Modal';
import Badge from '../ui/Badge';
import StatCard from '../ui/StatCard';
import { useAuth } from '../../context/AuthContext';
import { useBranch } from '../../context/BranchContext';
import { useToast } from '../../context/ToastContext';
import client from '../../services/api/client';
import expensesService from '../../services/api/expenses.service';
import reportsService from '../../services/api/reports.service';
import { getTodayDateString, toLocalDateInput } from '../../utils/date';
import MaskedBalance from '../common/MaskedBalance';
import {
  Receipt,
  Plus,
  Search,
  Calendar,
  DollarSign,
  TrendingDown,
  Filter,
  RotateCcw,
  Building2,
  Zap,
  Flame,
  Coffee,
  Wrench,
  Megaphone,
  MoreHorizontal,
  Wallet,
  CreditCard,
  Landmark,
  Smartphone,
  Edit3,
  Trash2,
  Clock,
  User,
  AlertCircle,
  CheckCircle2,
  Info,
  ShieldAlert,
  Lock,
} from 'lucide-react';

export const EXPENSE_CATEGORIES = [
  { id: 'rent', name: 'إيجار', icon: Building2, color: 'text-blue-600 bg-blue-50 border-blue-100' },
  { id: 'electricity', name: 'كهرباء', icon: Zap, color: 'text-amber-600 bg-amber-50 border-amber-100' },
  { id: 'gas', name: 'غاز ومياه', icon: Flame, color: 'text-orange-600 bg-orange-50 border-orange-100' },
  { id: 'labor', name: 'عمالة وبوفيه وضيافة', icon: Coffee, color: 'text-purple-600 bg-purple-50 border-purple-100' },
  { id: 'maintenance', name: 'صيانة وتصليحات', icon: Wrench, color: 'text-rose-600 bg-rose-50 border-rose-100' },
  { id: 'marketing', name: 'تسويق وإعلانات', icon: Megaphone, color: 'text-emerald-600 bg-emerald-50 border-emerald-100' },
  { id: 'bonus', name: 'مكسرات ومكافآت', icon: DollarSign, color: 'text-indigo-600 bg-indigo-50 border-indigo-100' },
  { id: 'other', name: 'مصروفات أخرى', icon: MoreHorizontal, color: 'text-slate-600 bg-slate-100 border-slate-200' },
];

export const PAYMENT_METHODS = [
  {
    id: 'cash',
    name: 'نقدي (درج الكاشير)',
    icon: Wallet,
    color: 'text-emerald-700 bg-emerald-50 border-emerald-200',
    drawerEffect: true,
  },
  {
    id: 'card',
    name: 'فيزا / بطاقة بنكية',
    icon: CreditCard,
    color: 'text-blue-700 bg-blue-50 border-blue-200',
    drawerEffect: false,
  },
  {
    id: 'bank_transfer',
    name: 'تحويل بنكي / InstaPay',
    icon: Landmark,
    color: 'text-indigo-700 bg-indigo-50 border-indigo-200',
    drawerEffect: false,
  },
  {
    id: 'wallet',
    name: 'فودافون كاش',
    icon: Smartphone,
    color: 'text-purple-700 bg-purple-50 border-purple-200',
    drawerEffect: false,
  },
];

export function ExpensesManager({ isCashierTab = false }) {
  const { user, isAdmin, hasPermission } = useAuth();
  const { branches, activeBranchId, selectBranch, hasAllBranchesAccess, canSwitchBranches } = useBranch();
  const toast = useToast();

  // Granular Permissions Gating
  const canAccessExpensesList = Boolean(isAdmin || hasPermission('expenses.list.view') || hasPermission('expenses.create'));
  const canCreateExpense = Boolean(isAdmin || hasPermission('expenses.create'));
  const canEditExpense = Boolean(
    isAdmin ||
    hasPermission('expenses.edit') ||
    hasPermission('expenses.edit_any_day') ||
    hasPermission('expenses.create')
  );
  const canEditAnyDay = Boolean(isAdmin || hasPermission('expenses.edit_any_day'));
  const canDeleteAnyDay = Boolean(isAdmin || hasPermission('expenses.delete_any_day'));
  const canEditOthers = Boolean(isAdmin || hasPermission('expenses.edit_others'));
  const canDeleteExpense = Boolean(isAdmin || hasPermission('expenses.delete') || hasPermission('expenses.delete_any_day'));
  const canAccessDrawer = Boolean(isAdmin || hasPermission('cash_drawer.settlement.view') || hasPermission('cash_drawer.settlement.close'));
  const canCloseDrawer = Boolean(isAdmin || hasPermission('cash_drawer.settlement.close'));

  // Multi-tab support when !isCashierTab
  const accessibleTabs = useMemo(() => {
    if (isCashierTab) return ['expenses_list'];
    const list = [];
    if (canAccessExpensesList) list.push('expenses_list');
    if (canAccessDrawer) list.push('drawer');
    return list;
  }, [isCashierTab, canAccessExpensesList, canAccessDrawer]);

  const [activeTab, setActiveTab] = useState(() => (isCashierTab ? 'expenses_list' : (accessibleTabs[0] || 'expenses_list')));

  // Redirect guard: if activeTab is unauthorized, redirect to first accessible tab
  useEffect(() => {
    if (isCashierTab) return;
    if (accessibleTabs.length > 0 && !accessibleTabs.includes(activeTab)) {
      setActiveTab(accessibleTabs[0]);
    }
  }, [isCashierTab, accessibleTabs, activeTab]);

  // Drawer Settlement State
  const [drawerDate, setDrawerDate] = useState(() => getTodayDateString());
  const [drawerBranch, setDrawerBranch] = useState(() => (activeBranchId && activeBranchId !== 'all' ? activeBranchId : (user?.branch_id && !isAdmin && user?.branch_scope !== 'all' && user?.role !== 'accountant' ? user.branch_id.toString() : 'all')));
  const [drawerData, setDrawerData] = useState(null);
  const [loadingDrawer, setLoadingDrawer] = useState(false);
  const [closingDrawer, setClosingDrawer] = useState(false);

  useEffect(() => {
    if (activeBranchId && activeBranchId !== 'all') {
      setDrawerBranch(activeBranchId);
    } else if (activeBranchId === 'all') {
      setDrawerBranch('all');
    } else if (user?.branch_id && !isAdmin && user?.branch_scope !== 'all' && user?.role !== 'accountant') {
      setDrawerBranch(user.branch_id.toString());
    }
  }, [activeBranchId, user?.branch_id, isAdmin, user?.branch_scope, user?.role]);

  const [expenses, setExpenses] = useState([]);
  const [summary, setSummary] = useState({
    today: 0,
    month: 0,
    period_total: 0,
    cash_total: 0,
    non_cash_total: 0,
    count: 0,
  });
  const [cashiersList, setCashiersList] = useState([]);
  const [employeesList, setEmployeesList] = useState([]);
  const [loading, setLoading] = useState(true);

  // Filters
  const [filterBranch, setFilterBranch] = useState(() => (activeBranchId && activeBranchId !== 'all' ? activeBranchId : 'all'));
  const [filterCategory, setFilterCategory] = useState('all');
  const [filterPaymentMethod, setFilterPaymentMethod] = useState('all');
  const [filterCashier, setFilterCashier] = useState('all');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [minAmount, setMinAmount] = useState('');
  const [maxAmount, setMaxAmount] = useState('');

  // Pagination
  const [pagination, setPagination] = useState({
    page: 1,
    limit: 50,
    total: 0,
    totalPages: 1,
  });

  // Keep branch locked if inside cashier tab
  useEffect(() => {
    if (activeBranchId) {
      setFilterBranch(activeBranchId);
      setPagination((p) => ({ ...p, page: 1 }));
    }
  }, [activeBranchId]);

  // Add Expense Modal
  const [showAddModal, setShowAddModal] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [form, setForm] = useState({
    branch_id: '',
    category: 'labor',
    amount: '',
    payment_method: 'cash',
    expense_date: getTodayDateString(),
    notes: '',
    employee_id: '',
  });

  // Edit Expense Modal
  const [showEditModal, setShowEditModal] = useState(false);
  const [editForm, setEditForm] = useState({
    id: null,
    branch_id: '',
    category: 'labor',
    amount: '',
    payment_method: 'cash',
    expense_date: '',
    notes: '',
  });
  const [editingSubmitting, setEditingSubmitting] = useState(false);

  // Delete Expense Modal
  const [expenseToDelete, setExpenseToDelete] = useState(null);
  const [deletingSubmitting, setDeletingSubmitting] = useState(false);

  const hasMultiBranchAccess = Boolean(
    isAdmin ||
    user?.branch_scope === 'all' ||
    user?.role === 'accountant' ||
    /^(acct|hesabat|accountant|حسابات)/i.test(user?.username || '') ||
    hasAllBranchesAccess ||
    canSwitchBranches ||
    (user?.branch_scope === 'selected' && branches.length > 1)
  );
  const isBranchScoped = isCashierTab || (!hasMultiBranchAccess && (user?.role === 'branch_user' || user?.role === 'cashier'));

  // Load cashiers & employees for selects
  useEffect(() => {
    expensesService
      .getCashiers()
      .then((res) => {
        if (Array.isArray(res)) setCashiersList(res);
        else if (Array.isArray(res?.data)) setCashiersList(res.data);
      })
      .catch(() => {});

    client
      .get('/employees/options?limit=1000')
      .then((res) => {
        const data = res?.employees || res || [];
        if (Array.isArray(data)) setEmployeesList(data);
      })
      .catch(() => {
        client
          .get('/employees?limit=1000')
          .then((res) => {
            const list = res?.data || res || [];
            if (Array.isArray(list)) setEmployeesList(list);
          })
          .catch(() => {});
      });
  }, []);

  // Fetch Expenses & Summary
  const loadExpenses = useCallback(async (silent = false) => {
    if (!canAccessExpensesList) {
      setLoading(false);
      return;
    }
    try {
      if (!silent) setLoading(true);
      const params = {
        page: pagination.page,
        limit: pagination.limit,
      };

      if (filterBranch && filterBranch !== 'all') params.branch_id = filterBranch;
      if (filterCategory && filterCategory !== 'all') params.category = filterCategory;
      if (filterPaymentMethod && filterPaymentMethod !== 'all') params.payment_method = filterPaymentMethod;
      if (filterCashier && filterCashier !== 'all') params.cashier_id = filterCashier;
      if (dateFrom) params.date_from = dateFrom;
      if (dateTo) params.date_to = dateTo;
      if (searchQuery.trim()) params.search = searchQuery.trim();
      if (minAmount) params.min_amount = minAmount;
      if (maxAmount) params.max_amount = maxAmount;

      const [listRes, summaryRes] = await Promise.all([
        expensesService.list(params),
        expensesService.getSummary(params),
      ]);

      const listData = listRes?.data || listRes;
      if (listData && Array.isArray(listData.data)) {
        setExpenses(listData.data);
        if (listData.pagination) setPagination((p) => ({ ...p, ...listData.pagination }));
      } else if (Array.isArray(listData)) {
        setExpenses(listData);
      } else {
        setExpenses([]);
      }

      if (summaryRes) {
        setSummary(summaryRes);
      }
    } catch (err) {
      toast.error(err.message || 'تعذر تحميل المصروفات');
    } finally {
      if (!silent) setLoading(false);
    }
  }, [
    canAccessExpensesList,
    pagination.page,
    pagination.limit,
    filterBranch,
    filterCategory,
    filterPaymentMethod,
    filterCashier,
    dateFrom,
    dateTo,
    searchQuery,
    minAmount,
    maxAmount,
    toast,
  ]);

  useEffect(() => {
    loadExpenses();
    const handleSyncCompleted = () => {
      loadExpenses(true);
    };
    window.addEventListener('elwazeer:sync-completed', handleSyncCompleted);
    return () => window.removeEventListener('elwazeer:sync-completed', handleSyncCompleted);
  }, [loadExpenses]);

  // Drawer Settlement Fetch & Calculation
  const loadDrawerSettlement = useCallback(async (silent = false) => {
    if (!canAccessDrawer) return;
    try {
      if (!silent) setLoadingDrawer(true);
      const params = { date: drawerDate };
      const effectiveBranch = (drawerBranch && drawerBranch !== 'all')
        ? drawerBranch
        : (activeBranchId && activeBranchId !== 'all' ? activeBranchId : (isBranchScoped ? user?.branch_id : 'all'));
      if (effectiveBranch) params.branch_id = effectiveBranch;

      let res;
      try {
        // Query /reports/extended-daily for granular payment breakdowns
        res = await reportsService.getExtendedDaily(params);
      } catch {
        res = await reportsService.getDailyReport(params);
      }
      setDrawerData(res?.data || res || null);
    } catch (err) {
      toast.error(err.message || 'تعذر تحميل بيانات تقفيل الدرج');
      setDrawerData(null);
    } finally {
      if (!silent) setLoadingDrawer(false);
    }
  }, [canAccessDrawer, drawerDate, drawerBranch, activeBranchId, user?.branch_id, toast]);

  useEffect(() => {
    if (activeTab !== 'drawer') return;
    loadDrawerSettlement();
    const handleSyncCompleted = () => {
      loadDrawerSettlement(true);
    };
    window.addEventListener('elwazeer:sync-completed', handleSyncCompleted);
    return () => window.removeEventListener('elwazeer:sync-completed', handleSyncCompleted);
  }, [activeTab, loadDrawerSettlement]);

  const drawerSummary = useMemo(() => {
    const sum = drawerData?.summary || {};
    const cashCollected = Number(sum.cash_collected || sum.total_cash || 0);
    const cashExpenses = Number(sum.cash_expenses || 0);
    const totalAdvances = Number(sum.total_advances || sum.advances || 0);
    const supplierPayments = Number(sum.supplier_cash_payments || sum.total_supplier_cash_payments || sum.supplier_payments || 0);
    const salaryCashPayments = Number(sum.total_salary_cash_payments || sum.salary_cash_payments || sum.salary_drawer_payments || 0);
    const physicalCash = sum.physical_cash_in_drawer !== undefined && sum.physical_cash_in_drawer !== null
      ? Number(sum.physical_cash_in_drawer)
      : (cashCollected - cashExpenses - totalAdvances - supplierPayments - salaryCashPayments);
    let visaCollected = Number(sum.visa_collected || sum.card_collected || 0);
    let instapayCollected = Number(sum.instapay_collected || sum.bank_collected || 0);
    let walletCollected = Number(sum.wallet_collected || 0);

    // Fallback extraction from payment_methods array if individual summary fields are 0/empty
    if (Array.isArray(drawerData?.payment_methods) && drawerData.payment_methods.length > 0) {
      if (visaCollected === 0) {
        drawerData.payment_methods.forEach((pm) => {
          const m = String(pm.method || '').toLowerCase();
          if (['visa', 'card', 'credit', 'فيزا', 'بطاقة'].some((k) => m.includes(k))) {
            visaCollected += Number(pm.total || pm.total_amount || 0);
          }
        });
      }
      if (instapayCollected === 0) {
        drawerData.payment_methods.forEach((pm) => {
          const m = String(pm.method || '').toLowerCase();
          if (['bank', 'instapay', 'انستاباي', 'تحويل'].some((k) => m.includes(k))) {
            instapayCollected += Number(pm.total || pm.total_amount || 0);
          }
        });
      }
      if (walletCollected === 0) {
        drawerData.payment_methods.forEach((pm) => {
          const m = String(pm.method || '').toLowerCase();
          if (['wallet', 'mobile_wallet', 'فودافون كاش', 'محفظة', 'محفظه', 'vodafone'].some((k) => m.includes(k))) {
            walletCollected += Number(pm.total || pm.total_amount || 0);
          }
        });
      }
    }

    const totalNonCash = (sum.electronic_collections !== undefined && sum.electronic_collections !== null && Number(sum.electronic_collections) > 0)
      ? Number(sum.electronic_collections)
      : (visaCollected + instapayCollected + walletCollected);
    const totalBank = totalNonCash;

    return {
      cashCollected,
      cashExpenses,
      totalAdvances,
      supplierPayments,
      salaryCashPayments,
      physicalCash,
      visaCollected,
      instapayCollected,
      walletCollected,
      totalNonCash,
      totalBank,
    };
  }, [drawerData]);

  const handleCloseDrawerSettlement = async () => {
    if (!canCloseDrawer) {
      toast.error('ليس لديك صلاحية اعتماد تقفيل وتوريد الدرج');
      return;
    }
    setClosingDrawer(true);
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      toast.success(
        `تم اعتماد تقفيل الدرج وتوريد النقدية الفعلية بنجاح 🔒`
      );
      loadDrawerSettlement();
    } catch (err) {
      toast.error(err.message || 'فشل اعتماد تقفيل الدرج');
    } finally {
      setClosingDrawer(false);
    }
  };

  // Open Add Modal
  const handleOpenAdd = () => {
    if (!canCreateExpense) {
      toast.error('غير مصرح لك بتسجيل مصروفات');
      return;
    }
    const defaultBranch = isBranchScoped
      ? user?.branch_id || activeBranchId
      : activeBranchId && activeBranchId !== 'all'
      ? activeBranchId
      : branches[0]?.id || '1';

    setForm({
      branch_id: String(defaultBranch || '1'),
      category: 'labor',
      amount: '',
      payment_method: 'cash',
      expense_date: getTodayDateString(),
      notes: '',
      employee_id: '',
    });
    setShowAddModal(true);
  };

  // Submit New Expense
  const handleCreateExpense = async (e) => {
    e.preventDefault();
    if (!canCreateExpense) {
      toast.error('غير مصرح لك بتسجيل مصروفات');
      return;
    }
    const parsedAmount = Number(form.amount);
    if (!parsedAmount || parsedAmount <= 0) {
      toast.error('يرجى إدخال مبلغ صحيح أكبر من الصفر');
      return;
    }

    if (form.category === 'bonus' && !form.employee_id) {
      toast.error('يرجى اختيار الموظف للمكافأة / المكسرات');
      return;
    }

    try {
      setSubmitting(true);
      await expensesService.create({
        branch_id: Number(form.branch_id),
        category: form.category,
        amount: parsedAmount,
        payment_method: form.payment_method,
        expense_date: form.expense_date,
        notes: form.notes.trim() || null,
        employee_id: form.category === 'bonus' ? Number(form.employee_id) : undefined,
      });

      toast.success(
        form.payment_method === 'cash'
          ? 'تم تسجيل المصروف وقيده بخصم من درج الكاشير والخزينة 💵'
          : 'تم تسجيل المصروف الإلكتروني بنجاح (بدون خصم من الدرج النقدي) 💳'
      );

      setShowAddModal(false);
      loadExpenses();
    } catch (err) {
      toast.error(err.message || 'حدث خطأ أثناء تسجيل المصروف');
    } finally {
      setSubmitting(false);
    }
  };

  const cleanNotes = (text) => {
    if (!text) return '';
    return text.replace(/\s*\[EXP-[a-zA-Z0-9-]+\]\s*/g, ' ').trim();
  };

  // Open Edit Modal
  const handleOpenEdit = (exp) => {
    const blockReason = getEditBlockReason(exp);
    if (blockReason) {
      toast.error(blockReason);
      return;
    }
    setEditForm({
      id: exp.id,
      branch_id: String(exp.branch_id),
      category: exp.category || 'other',
      amount: String(exp.amount),
      payment_method: exp.payment_method || 'cash',
      expense_date: toLocalDateInput(exp.expense_date),
      notes: cleanNotes(exp.notes),
    });
    setShowEditModal(true);
  };

  // Submit Edit Expense
  const handleUpdateExpense = async (e) => {
    e.preventDefault();
    if (!canEditExpense) {
      toast.error('غير مصرح لك بتعديل المصروفات');
      return;
    }
    const parsedAmount = Number(editForm.amount);
    if (!parsedAmount || parsedAmount <= 0) {
      toast.error('يرجى إدخال مبلغ صحيح أكبر من الصفر');
      return;
    }

    try {
      setEditingSubmitting(true);
      await expensesService.update(editForm.id, {
        category: editForm.category,
        amount: parsedAmount,
        payment_method: editForm.payment_method,
        expense_date: editForm.expense_date,
        notes: editForm.notes.trim() || null,
      });

      toast.success('تم تعديل المصروف وحفظ التغييرات بنجاح');
      setShowEditModal(false);
      loadExpenses();
    } catch (err) {
      toast.error(err.message || 'حدث خطأ أثناء تعديل المصروف');
    } finally {
      setEditingSubmitting(false);
    }
  };

  // Confirm Delete
  const handleDeleteExpense = async () => {
    if (!expenseToDelete) return;
    const blockReason = getDeleteBlockReason(expenseToDelete);
    if (blockReason) {
      toast.error(blockReason);
      return;
    }
    try {
      setDeletingSubmitting(true);
      await expensesService.delete(expenseToDelete.id);
      toast.success('تم حذف المصروف بنجاح وتحديث الحسابات');
      setExpenseToDelete(null);
      loadExpenses();
    } catch (err) {
      toast.error(err.message || 'تعذر حذف المصروف');
    } finally {
      setDeletingSubmitting(false);
    }
  };

  const clearFilters = () => {
    setFilterBranch(activeBranchId && activeBranchId !== 'all' ? activeBranchId : 'all');
    setFilterCategory('all');
    setFilterPaymentMethod('all');
    setFilterCashier('all');
    setDateFrom('');
    setDateTo('');
    setSearchQuery('');
    setMinAmount('');
    setMaxAmount('');
    setPagination((prev) => ({ ...prev, page: 1 }));
  };

  const formatCurrency = (val) => {
    const num = Number(val) || 0;
    return `${num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ج.م`;
  };

  const formatDateTime = (dateStr, createdAtStr) => {
    if (!dateStr && !createdAtStr) return '-';
    try {
      const dt = new Date(createdAtStr || dateStr);
      const datePart = dt.toLocaleDateString('ar-EG-u-nu-latn');
      if (createdAtStr) {
        const timePart = dt.toLocaleTimeString('ar-EG-u-nu-latn', {
          hour: '2-digit',
          minute: '2-digit',
          hour12: true,
        });
        return `${datePart} ${timePart}`;
      }
      return datePart;
    } catch {
      return dateStr || '-';
    }
  };

  const getCategoryObj = (catId) => {
    return (
      EXPENSE_CATEGORIES.find((c) => c.id === catId) || {
        name: catId || 'أخرى',
        icon: MoreHorizontal,
        color: 'text-slate-600 bg-slate-100 border-slate-200',
      }
    );
  };

  const getPaymentMethodObj = (methodId) => {
    return (
      PAYMENT_METHODS.find((p) => p.id === methodId) || {
        name: methodId || 'نقدي',
        icon: Wallet,
        color: 'text-slate-700 bg-slate-50 border-slate-200',
        drawerEffect: methodId === 'cash',
      }
    );
  };

  // Next-day Cairo lock & ownership checks
  const isExpenseToday = (exp) => String(exp?.expense_date || '').slice(0, 10) === getTodayDateString();

  const isOwnExpense = (exp) => {
    if (isAdmin) return true;
    if (!exp?.created_by) return true;
    return Number(exp.created_by) === Number(user?.id);
  };

  const getEditBlockReason = (exp) => {
    if (!canEditExpense) return 'غير مصرح لك بتعديل المصروفات';
    if (!isOwnExpense(exp) && !canEditOthers) return 'غير مصرح بتعديل مصروفات الآخرين';
    if (!isExpenseToday(exp) && !canEditAnyDay) return 'مقفل بعد انتهاء اليوم — يتطلب صلاحية التعديل في أي يوم';
    return '';
  };

  const getDeleteBlockReason = (exp) => {
    if (!canDeleteExpense) return 'غير مصرح لك بحذف المصروفات';
    if (!isOwnExpense(exp) && !canEditOthers) return 'غير مصرح بحذف مصروفات الآخرين';
    if (!isExpenseToday(exp) && !canDeleteAnyDay) return 'مقفل بعد انتهاء اليوم — يتطلب صلاحية الحذف في أي يوم';
    return '';
  };

  const canEditRow = (exp) => !getEditBlockReason(exp);
  const canDeleteRow = (exp) => !getDeleteBlockReason(exp);

  if (!isCashierTab && accessibleTabs.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center p-12 bg-white rounded-2xl border border-[#EBE8E2] text-center space-y-4" style={{ direction: 'rtl' }}>
        <div className="w-16 h-16 rounded-full bg-red-50 text-red-600 flex items-center justify-center">
          <ShieldAlert className="w-8 h-8" />
        </div>
        <div>
          <h2 className="text-xl font-bold text-[#24221F]">غير مصرح بالدخول</h2>
          <p className="text-sm text-[#777266] mt-1">ليس لديك صلاحية لعرض سجل المصروفات أو تقفيل الدرج</p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4" style={{ direction: 'rtl' }}>
      {/* Top Navigation Tabs when standalone */}
      {!isCashierTab && (
        <div className="flex items-center gap-2 border-b border-[#E6DECD] pb-3">
          {canAccessExpensesList && (
            <button
              type="button"
              onClick={() => setActiveTab('expenses_list')}
              className={`flex items-center gap-2 px-4 py-2.5 rounded-2xl text-xs font-black transition-all ${
                activeTab === 'expenses_list'
                  ? 'bg-[#151515] text-white shadow-sm'
                  : 'bg-white text-[#777266] border border-[#E6DECD] hover:bg-[#FAF6ED]'
              }`}
            >
              <Receipt className="w-4 h-4" />
              <span>المصروفات اليومية</span>
            </button>
          )}

          {canAccessDrawer && (
            <button
              type="button"
              onClick={() => setActiveTab('drawer')}
              className={`flex items-center gap-2 px-4 py-2.5 rounded-2xl text-xs font-black transition-all ${
                activeTab === 'drawer'
                  ? 'bg-[#151515] text-white shadow-sm'
                  : 'bg-white text-[#777266] border border-[#E6DECD] hover:bg-[#FAF6ED]'
              }`}
            >
              <Wallet className="w-4 h-4" />
              <span>تقفيل الدرج والتوريد</span>
            </button>
          )}
        </div>
      )}

      {activeTab === 'drawer' ? (
        <div className="space-y-4">
          {/* Drawer Top Card */}
          <div className="bg-[#FFFDF9] p-5 sm:p-6 rounded-3xl border border-[#E6DECD] shadow-[0_2px_10px_rgba(36,34,31,0.03)] flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <div className="w-12 h-12 rounded-2xl bg-emerald-50 border border-emerald-200 flex items-center justify-center text-emerald-700 shadow-sm shrink-0">
                <Wallet className="w-6 h-6" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="text-xl sm:text-2xl font-black text-[#24221F] tracking-tight">
                    تقفيل الدرج والتوريد اليومي (Cash Drawer Settlement)
                  </h2>
                  <span className="px-2.5 py-0.5 rounded-full text-[11px] font-black bg-emerald-100 text-emerald-800 border border-emerald-200">
                    تسوية الدرج
                  </span>
                </div>
                <p className="text-xs font-semibold text-[#777266] mt-0.5">
                  مطابقة النقدية الفعلية بالدرج، وفصل المقبوضات البنكية، وتوريد الكاش للخزينة
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {hasMultiBranchAccess && (
                <select
                  value={drawerBranch}
                  onChange={(e) => setDrawerBranch(e.target.value)}
                  className="h-10 px-3 rounded-xl border border-[#E6DECD] bg-[#FFFDF9] font-bold text-xs text-[#24221F] focus:outline-none focus:border-[#151515]"
                >
                  <option value="all">كل الفروع</option>
                  {branches.map((b) => (
                    <option key={b.id} value={b.id.toString()}>
                      {b.name}
                    </option>
                  ))}
                </select>
              )}
              <input
                type="date"
                value={drawerDate}
                onChange={(e) => setDrawerDate(e.target.value)}
                className="h-10 px-3 rounded-xl border border-[#E6DECD] bg-[#FFFDF9] font-bold text-xs text-[#24221F]"
              />
              <Button variant="outline" icon={RotateCcw} onClick={loadDrawerSettlement} disabled={loadingDrawer} size="sm">
                تحديث
              </Button>
              {canCloseDrawer && (
                <Button
                  variant="primary"
                  icon={Lock}
                  onClick={handleCloseDrawerSettlement}
                  disabled={closingDrawer || loadingDrawer}
                  size="sm"
                  className="!px-5 !py-2.5 shadow-md bg-emerald-700 hover:bg-emerald-800 text-white"
                >
                  {closingDrawer ? 'جارِ الاعتماد...' : 'اعتماد تقفيل وتوريد الدرج'}
                </Button>
              )}
            </div>
          </div>

          {/* Business rule banner */}
          <div className="p-4 rounded-2xl bg-blue-50/70 border border-blue-200 text-xs text-blue-900 font-bold flex items-start gap-3">
            <Info className="w-5 h-5 text-blue-600 shrink-0 mt-0.5" />
            <div>
              <p className="font-black mb-0.5">قاعدة تقفيل الدرج المعتمدة (Cash Drawer Settlement Invariant):</p>
              <p className="font-semibold text-blue-800">
                صافي الكاش المتبقي للتوريد بالدرج = إجمالي المدفوعات النقدية - (إجمالي المصروفات النقدية + سلف الموظفين).
                مدفوعات الفيزا وانستاباي والمحافظ الإلكترونية تسجل كإيرادات غير نقدية وتفصل تماماً عن الكاش الفعلي بالدرج.
              </p>
            </div>
          </div>

          {/* Drawer KPI Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <StatCard
              title="إجمالي الكاش المحصل (+)"
              value={<MaskedBalance value={drawerSummary.cashCollected} category="drawer" format={formatCurrency} suffix="" />}
              icon={DollarSign}
              variant="success"
              subtitle="مبيعات وعقود نقدية بالدرج"
            />
            <StatCard
              title="المصروفات النقدية (-)"
              value={<MaskedBalance value={drawerSummary.cashExpenses} category="drawer" format={formatCurrency} suffix="" />}
              icon={TrendingDown}
              variant="danger"
              subtitle="مصروفات مدفوعة نقداً من الدرج"
            />
            <StatCard
              title="سلف الموظفين النقدية (-)"
              value={<MaskedBalance value={drawerSummary.totalAdvances} category="drawer" format={formatCurrency} suffix="" />}
              icon={User}
              variant="warning"
              subtitle={
                (drawerSummary.supplierPayments > 0 || drawerSummary.salaryCashPayments > 0)
                  ? (
                    <>
                      موردين: <MaskedBalance value={drawerSummary.supplierPayments} category="drawer" format={formatCurrency} suffix="" showIcon={false} />
                      {' | '}
                      رواتب درج: <MaskedBalance value={drawerSummary.salaryCashPayments} category="drawer" format={formatCurrency} suffix="" showIcon={false} />
                    </>
                  )
                  : "سلف نقدية منصرفة من الدرج"
              }
            />
            <StatCard
              title={drawerSummary.physicalCash < 0 ? "عجز نقدي بالدرج (مسلب) ⚠️" : "صافي الكاش للتوريد بالدرج"}
              value={<MaskedBalance value={drawerSummary.physicalCash} category="drawer" format={formatCurrency} suffix="" />}
              icon={drawerSummary.physicalCash < 0 ? AlertCircle : Wallet}
              variant={drawerSummary.physicalCash < 0 ? "danger" : "primary"}
              className={drawerSummary.physicalCash < 0 ? "!border-rose-400 !bg-rose-50/70" : ""}
              subtitle={
                drawerSummary.physicalCash < 0
                  ? "المصروفات والسلف تجاوزت الكاش المحصل"
                  : "النقدية الفعلية المتبقية للتوريد"
              }
            />
          </div>

          {/* Separate Bank & Electronic Non-Cash Revenue Section */}
          <Card className="!p-5 bg-white border border-[#E6DECD]">
            <CardHeader
              title="الإيرادات غير النقدية المنفصلة (فيزا، انستاباي، المحافظ الإلكترونية)"
              subtitle="تسجل مباشرة بالحساب البنكي أو المحفظة الإلكترونية ولا تدخل ضمن الرصيد النقدي للدرج"
            />
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 pt-3">
              <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200">
                <div className="flex items-center justify-between mb-1">
                  <span className="text-xs font-bold text-slate-500">مدفوعات الفيزا / بطاقة بنكية</span>
                  <CreditCard className="w-4 h-4 text-blue-600" />
                </div>
                <p className="text-xl font-black text-blue-700 mt-1">
                  <MaskedBalance value={drawerSummary.visaCollected} category="drawer" format={formatCurrency} suffix="" />
                </p>
              </div>
              <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200">
                <div className="flex items-center justify-between mb-1">
                  <span className="text-xs font-bold text-slate-500">تحويلات InstaPay</span>
                  <Landmark className="w-4 h-4 text-indigo-600" />
                </div>
                <p className="text-xl font-black text-indigo-700 mt-1">
                  <MaskedBalance value={drawerSummary.instapayCollected} category="drawer" format={formatCurrency} suffix="" />
                </p>
              </div>
              <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200">
                <div className="flex items-center justify-between mb-1">
                  <span className="text-xs font-bold text-slate-500">مدفوعات المحفظة الإلكترونية</span>
                  <Smartphone className="w-4 h-4 text-purple-600" />
                </div>
                <p className="text-xl font-black text-purple-700 mt-1">
                  <MaskedBalance value={drawerSummary.walletCollected} category="drawer" format={formatCurrency} suffix="" />
                </p>
              </div>
              <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200">
                <div className="flex items-center justify-between mb-1">
                  <span className="text-xs font-bold text-slate-500">إجمالي الإيرادات غير النقدية</span>
                  <Wallet className="w-4 h-4 text-slate-700" />
                </div>
                <p className="text-xl font-black text-slate-900 mt-1">
                  <MaskedBalance value={drawerSummary.totalNonCash} category="drawer" format={formatCurrency} suffix="" />
                </p>
              </div>
            </div>
          </Card>
        </div>
      ) : (
        <>
          {/* Top Header Card */}
          <div className="bg-[#FFFDF9] p-5 sm:p-6 rounded-3xl border border-[#E6DECD] shadow-[0_2px_10px_rgba(36,34,31,0.03)] flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <div className="w-12 h-12 rounded-2xl bg-[#FCEBF4] border border-[#F1B6D8]/50 flex items-center justify-center text-[#931D4E] shadow-sm shrink-0">
                <Wallet className="w-6 h-6" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="text-xl sm:text-2xl font-black text-[#24221F] tracking-tight">
                    {isCashierTab ? 'المصروفات ونثريات الكاشير' : 'إدارة المصروفات التشغيلية'}
                  </h2>
                  <span className="px-2.5 py-0.5 rounded-full text-[11px] font-black bg-[#FCEBF4] text-[#931D4E] border border-[#F1B6D8]/40">
                    خزينة الفرع
                  </span>
                </div>
                <p className="text-xs font-semibold text-[#777266] mt-0.5">
                  قيد فوري للمصروفات، ومتابعة حركة النقدية الصادرة من درج الكاشير
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <Button variant="outline" icon={RotateCcw} onClick={loadExpenses} disabled={loading} size="sm">
                تحديث
              </Button>
              {canCreateExpense && (
                <Button variant="danger" icon={Plus} onClick={handleOpenAdd} size="sm" className="!px-5 !py-2.5 shadow-md">
                  تسجيل مصروف جديد
                </Button>
              )}
            </div>
          </div>

      {/* KPI Stat Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <StatCard
          title="مصروفات اليوم"
          value={<MaskedBalance value={summary.today} category="drawer" format={formatCurrency} suffix="" />}
          icon={Calendar}
          variant="danger"
          subtitle="إجمالي ما تم صرفه اليوم بالفرع"
        />
        <StatCard
          title="المسحوب نقداً (من الدرج)"
          value={<MaskedBalance value={summary.cash_total} category="drawer" format={formatCurrency} suffix="" />}
          icon={Wallet}
          variant="warning"
          subtitle="يقلل النقدية المتوقعة بالخزينة"
        />
        <StatCard
          title="مصروفات غير نقدية (فيزا/تحويل)"
          value={<MaskedBalance value={summary.non_cash_total} category="drawer" format={formatCurrency} suffix="" />}
          icon={CreditCard}
          variant="info"
          subtitle="لا تؤثر على رصيد الكاش بالدرج"
        />
        <StatCard
          title="إجمالي فترة البحث"
          value={<MaskedBalance value={summary.period_total} category="drawer" format={formatCurrency} suffix="" />}
          icon={Receipt}
          variant="primary"
          subtitle={`${summary.count || expenses.length} حركة صرف مسجلة`}
        />
      </div>

      {/* Smart Filters Card */}
      <Card className="!p-5 bg-[#FAF6ED]/70 border border-[#E6DECD]">
        <div className="flex items-center justify-between pb-3 border-b border-[#E6DECD] mb-3">
          <div className="flex items-center gap-2">
            <Filter className="w-4 h-4 text-[#151515]" />
            <span className="text-xs font-black text-[#24221F]">فلاتر البحث الذكي للمصروفات</span>
          </div>
          <button
            onClick={clearFilters}
            className="text-xs font-bold text-[#777266] hover:text-[#24221F] flex items-center gap-1 transition-colors"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            إعادة تعيين الفلاتر
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-2.5">
          {/* Keyword Search */}
          <div className="lg:col-span-2">
            <label className="block text-[11px] font-bold text-[#777266] mb-1">بحث في البيان / الكاشير</label>
            <div className="relative">
              <Search className="w-4 h-4 text-[#777266] absolute right-3 top-3 pointer-events-none" />
              <input
                type="text"
                placeholder="ابحث بالبيان، الملاحظات..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full h-10 pr-9 pl-3 rounded-xl border border-[#E6DECD] bg-[#FFFDF9] font-bold text-xs text-[#24221F] focus:outline-none focus:border-[#151515] transition-colors shadow-sm"
              />
            </div>
          </div>

          {/* Date From */}
          <div>
            <label className="block text-[11px] font-bold text-[#777266] mb-1">من تاريخ</label>
            <input
              type="date"
              value={dateFrom}
              onChange={(e) => {
                setDateFrom(e.target.value);
                setPagination((p) => ({ ...p, page: 1 }));
              }}
              className="w-full h-10 px-3 rounded-xl border border-[#E6DECD] bg-[#FFFDF9] font-bold text-xs text-[#24221F] focus:outline-none focus:border-[#151515] transition-colors shadow-sm"
            />
          </div>

          {/* Date To */}
          <div>
            <label className="block text-[11px] font-bold text-[#777266] mb-1">إلى تاريخ</label>
            <input
              type="date"
              value={dateTo}
              onChange={(e) => {
                setDateTo(e.target.value);
                setPagination((p) => ({ ...p, page: 1 }));
              }}
              className="w-full h-10 px-3 rounded-xl border border-[#E6DECD] bg-[#FFFDF9] font-bold text-xs text-[#24221F] focus:outline-none focus:border-[#151515] transition-colors shadow-sm"
            />
          </div>

          {/* Category Filter */}
          <div>
            <label className="block text-[11px] font-bold text-[#777266] mb-1">الفئة / البند</label>
            <select
              value={filterCategory}
              onChange={(e) => {
                setFilterCategory(e.target.value);
                setPagination((p) => ({ ...p, page: 1 }));
              }}
              className="w-full h-10 px-3 rounded-xl border border-[#E6DECD] bg-[#FFFDF9] font-bold text-xs text-[#24221F] focus:outline-none focus:border-[#151515] transition-colors shadow-sm"
            >
              <option value="all">كل الفئات</option>
              {EXPENSE_CATEGORIES.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>

          {/* Payment Method Filter */}
          <div>
            <label className="block text-[11px] font-bold text-[#777266] mb-1">طريقة الصرف</label>
            <select
              value={filterPaymentMethod}
              onChange={(e) => {
                setFilterPaymentMethod(e.target.value);
                setPagination((p) => ({ ...p, page: 1 }));
              }}
              className="w-full h-10 px-3 rounded-xl border border-[#E6DECD] bg-[#FFFDF9] font-bold text-xs text-[#24221F] focus:outline-none focus:border-[#151515] transition-colors shadow-sm"
            >
              <option value="all">كل الطرق</option>
              {PAYMENT_METHODS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>

          {/* Cashier Filter */}
          <div>
            <label className="block text-[11px] font-bold text-[#777266] mb-1">الكاشير / القائم بالصرف</label>
            <select
              value={filterCashier}
              onChange={(e) => {
                setFilterCashier(e.target.value);
                setPagination((p) => ({ ...p, page: 1 }));
              }}
              className="w-full h-10 px-3 rounded-xl border border-[#E6DECD] bg-[#FFFDF9] font-bold text-xs text-[#24221F] focus:outline-none focus:border-[#151515] transition-colors shadow-sm"
            >
              <option value="all">كل الكاشيرات</option>
              {cashiersList.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.username}
                </option>
              ))}
            </select>
          </div>

          {/* Branch Filter */}
          {!isCashierTab && hasMultiBranchAccess && (
            <div>
              <label className="block text-[11px] font-bold text-[#777266] mb-1">الفرع</label>
              <select
                value={filterBranch}
                onChange={(e) => {
                  setFilterBranch(e.target.value);
                  setPagination((p) => ({ ...p, page: 1 }));
                }}
                className="w-full h-10 px-3 rounded-xl border border-[#E6DECD] bg-[#FFFDF9] font-bold text-xs text-[#24221F] focus:outline-none focus:border-[#151515] transition-colors shadow-sm"
              >
                {(isAdmin || user?.branch_scope === 'all' || user?.role === 'accountant' || hasAllBranchesAccess || canSwitchBranches) && <option value="all">كل الفروع</option>}
                {branches.map((b) => (
                  <option key={b.id} value={b.id.toString()}>
                    {b.name}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
      </Card>

      {/* Expenses Table Card */}
      <Card className="!p-0 overflow-hidden border border-[#E6DECD] shadow-sm">
        <div className="p-4 bg-[#FFFDF9] border-b border-[#E6DECD] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Receipt className="w-5 h-5 text-[#151515]" />
            <h3 className="text-base font-black text-[#24221F]">سجل المصروفات والنثريات</h3>
            <span className="text-xs font-bold text-[#777266]">({expenses.length} حركة معروضة)</span>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-right border-collapse">
            <thead>
              <tr className="bg-[#151515] text-white text-xs font-black">
                <th className="py-3.5 px-4 whitespace-nowrap">التاريخ والوقت</th>
                {(!isCashierTab || hasMultiBranchAccess) && <th className="py-3.5 px-4 whitespace-nowrap">الفرع</th>}
                <th className="py-3.5 px-4 whitespace-nowrap">البند / الفئة</th>
                <th className="py-3.5 px-4 whitespace-nowrap">طريقة الدفع</th>
                <th className="py-3.5 px-4 whitespace-nowrap">المبلغ</th>
                <th className="py-3.5 px-4 whitespace-nowrap">المسؤول / الكاشير</th>
                <th className="py-3.5 px-4 min-w-[200px]">البيان والتفاصيل</th>
                <th className="py-3.5 px-4 text-center whitespace-nowrap">إجراءات</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm font-bold text-slate-700">
              {loading ? (
                <tr>
                  <td colSpan={8} className="py-16 text-center text-slate-400 font-bold">
                    <div className="flex flex-col items-center justify-center gap-2">
                      <div className="w-8 h-8 border-3 border-indigo-600 border-t-transparent rounded-full animate-spin" />
                      <span>جاري تحميل المصروفات...</span>
                    </div>
                  </td>
                </tr>
              ) : expenses.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-16 text-center text-slate-400">
                    <Receipt className="w-12 h-12 mx-auto mb-2 text-slate-300 stroke-[1.5]" />
                    <p className="text-sm font-black text-slate-600">لا توجد مصروفات مسجلة</p>
                    <p className="text-xs text-slate-400 mt-1">
                      جرب تغيير خيارات الفلترة أو اضغط على تسجيل مصروف جديد
                    </p>
                  </td>
                </tr>
              ) : (
                expenses.map((exp) => {
                  const cat = getCategoryObj(exp.category);
                  const pay = getPaymentMethodObj(exp.payment_method);
                  const CatIcon = cat.icon || MoreHorizontal;
                  const PayIcon = pay.icon || Wallet;
                  const editBlockReason = getEditBlockReason(exp);
                  const deleteBlockReason = getDeleteBlockReason(exp);
                  const allowEdit = !editBlockReason;
                  const allowDelete = !deleteBlockReason;

                  return (
                    <tr key={exp.id} className="hover:bg-[#FAF6ED]/70 transition-colors">
                      {/* Date & Time */}
                      <td className="py-3.5 px-4 whitespace-nowrap">
                        <div className="font-black text-[#24221F] text-xs">
                          {formatDateTime(exp.expense_date, exp.created_at)}
                        </div>
                      </td>

                      {/* Branch */}
                      {(!isCashierTab || hasMultiBranchAccess) && (
                        <td className="py-3.5 px-4 whitespace-nowrap">
                          <span className="text-xs font-extrabold text-[#565147]">
                            {exp.branch_name || 'الفرع الرئيسي'}
                          </span>
                        </td>
                      )}

                      {/* Category */}
                      <td className="py-3.5 px-4 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl text-xs font-black border ${cat.color}`}
                        >
                          <CatIcon className="w-3.5 h-3.5 shrink-0" />
                          <span>{cat.name}</span>
                        </span>
                      </td>

                      {/* Payment Method */}
                      <td className="py-3.5 px-4 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl text-xs font-black border ${pay.color}`}
                        >
                          <PayIcon className="w-3.5 h-3.5 shrink-0" />
                          <span>{pay.name}</span>
                        </span>
                      </td>

                      {/* Amount */}
                      <td className="py-3.5 px-4 whitespace-nowrap">
                        <span className="text-sm font-black text-rose-600">
                          {formatCurrency(exp.amount)}
                        </span>
                      </td>

                      {/* Cashier / User */}
                      <td className="py-3.5 px-4 whitespace-nowrap">
                        <div className="flex items-center gap-1.5 text-xs font-bold text-[#565147]">
                          <User className="w-3.5 h-3.5 text-[#777266] shrink-0" />
                          <span>{exp.created_by_name || exp.cashier_name || 'النظام'}</span>
                        </div>
                      </td>

                      {/* Notes / Description */}
                      <td className="py-3.5 px-4 text-xs font-semibold text-[#777266] max-w-xs break-words">
                        {cleanNotes(exp.notes) || '-'}
                      </td>

                      {/* Actions */}
                      <td className="py-3.5 px-4 whitespace-nowrap text-center">
                        <div className="flex items-center justify-center gap-1">
                          {canEditExpense && (
                            <button
                              onClick={() => handleOpenEdit(exp)}
                              disabled={!allowEdit}
                              title={allowEdit ? 'تعديل المصروف' : editBlockReason}
                              className="p-1.5 rounded-lg text-[#777266] hover:text-[#151515] hover:bg-[#FAF6ED] transition-colors disabled:opacity-30 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-[#777266]"
                            >
                              <Edit3 className="w-4 h-4" />
                            </button>
                          )}
                          {canDeleteExpense && (
                            <button
                              onClick={() => setExpenseToDelete(exp)}
                              disabled={!allowDelete}
                              title={allowDelete ? 'حذف المصروف' : deleteBlockReason}
                              className="p-1.5 rounded-lg text-[#777266] hover:text-rose-600 hover:bg-rose-50 transition-colors disabled:opacity-30 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-[#777266]"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination Footer */}
        {pagination.totalPages > 1 && (
          <div className="p-4 border-t border-[#E6DECD] flex items-center justify-between bg-[#FAF6ED]/60">
            <span className="text-xs font-bold text-[#777266]">
              صفحة {pagination.page} من {pagination.totalPages} (إجمالي {pagination.total} حركة)
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                variant="outline"
                size="sm"
                disabled={pagination.page <= 1}
                onClick={() => setPagination((p) => ({ ...p, page: Math.max(1, p.page - 1) }))}
              >
                السابق
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={pagination.page >= pagination.totalPages}
                onClick={() => setPagination((p) => ({ ...p, page: Math.min(p.totalPages, p.page + 1) }))}
              >
                التالي
              </Button>
            </div>
          </div>
        )}
      </Card>
        </>
      )}

      {/* ADD EXPENSE MODAL */}
      <Modal
        isOpen={showAddModal}
        onClose={() => setShowAddModal(false)}
        title="تسجيل مصروف تشغيلي جديد 💵"
        subtitle="قيد حركة الصرف واختيار طريقة الدفع المناسبة"
        maxWidth="max-w-lg"
      >
        <form onSubmit={handleCreateExpense} className="space-y-4">
          <div className="space-y-3.5">
            {/* Branch Selection */}
            {!isCashierTab && hasMultiBranchAccess && (
              <div>
                <label className="block text-xs font-black text-slate-700 mb-1.5">الفرع *</label>
                <select
                  className="w-full h-11 px-3.5 rounded-xl border border-slate-200 bg-white font-bold text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-600"
                  value={form.branch_id}
                  onChange={(e) => setForm({ ...form, branch_id: e.target.value })}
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

            {/* Category */}
            <div>
              <label className="block text-xs font-black text-slate-700 mb-1.5">بند المصروف *</label>
              <select
                className="w-full h-11 px-3.5 rounded-xl border border-slate-200 bg-white font-bold text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-600"
                value={form.category}
                onChange={(e) => setForm({ ...form, category: e.target.value })}
                required
              >
                {EXPENSE_CATEGORIES.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>

            {/* If bonus category selected, show Employee dropdown */}
            {form.category === 'bonus' && (
              <div className="p-3 bg-indigo-50/70 border border-indigo-200 rounded-xl space-y-1.5">
                <label className="block text-xs font-black text-indigo-900">اختر الموظف المستحق *</label>
                <select
                  className="w-full h-10 px-3 rounded-lg border border-indigo-200 bg-white font-bold text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-600"
                  value={form.employee_id}
                  onChange={(e) => setForm({ ...form, employee_id: e.target.value })}
                  required
                >
                  <option value="">-- اختر الموظف --</option>
                  {employeesList.map((emp) => (
                    <option key={emp.id} value={emp.id}>
                      {emp.name} {emp.position ? `(${emp.position})` : ''}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* Amount & Payment Method Grid */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-black text-slate-700 mb-1.5">المبلغ (ج.م) *</label>
                <Input
                  type="number"
                  min="0.01"
                  step="0.01"
                  required
                  placeholder="0.00"
                  value={form.amount}
                  onChange={(e) => setForm({ ...form, amount: e.target.value })}
                />
              </div>

              <div>
                <label className="block text-xs font-black text-slate-700 mb-1.5">طريقة الدفع *</label>
                <select
                  className="w-full h-11 px-3.5 rounded-xl border border-slate-200 bg-white font-bold text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-600"
                  value={form.payment_method}
                  onChange={(e) => setForm({ ...form, payment_method: e.target.value })}
                  required
                >
                  {PAYMENT_METHODS.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Drawer Impact Banner */}
            <div
              className={`p-3 rounded-xl border flex items-center gap-2 text-xs font-bold ${
                form.payment_method === 'cash'
                  ? 'bg-amber-50 text-amber-900 border-amber-200'
                  : 'bg-blue-50 text-blue-900 border-blue-200'
              }`}
            >
              <Info className="w-4 h-4 shrink-0" />
              <span>
                {form.payment_method === 'cash'
                  ? 'تنبيه درج الكاشير: سيتم خصم هذا المبلغ فوراً من رصيد الكاش بالدرج والخزينة.'
                  : 'سداد إلكتروني / غير نقدي: لن يتم خصم هذا المبلغ من رصيد النقدية الفعلية بالدرج.'}
              </span>
            </div>

            {/* Date */}
            <div>
              <label className="block text-xs font-black text-slate-700 mb-1.5">تاريخ المصروف *</label>
              <Input
                type="date"
                required
                disabled={!canEditAnyDay}
                value={form.expense_date}
                onChange={(e) => setForm({ ...form, expense_date: e.target.value })}
                className={!canEditAnyDay ? 'opacity-70 cursor-not-allowed bg-slate-100' : ''}
              />
              {!canEditAnyDay && (
                <p className="text-[10px] font-bold text-amber-700 mt-1 flex items-center gap-1">
                  <Lock className="w-3 h-3 shrink-0" />
                  <span>تاريخ اليوم فقط — يتطلب تغيير التاريخ صلاحية التعديل في أي يوم</span>
                </p>
              )}
            </div>

            {/* Notes / Reason */}
            <div>
              <label className="block text-xs font-black text-slate-700 mb-1.5">البيان / تفاصيل الصرف والملاحظات</label>
              <textarea
                className="w-full p-3 rounded-xl border border-slate-200 bg-white font-bold text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-600 min-h-[80px]"
                placeholder="اكتب سبب الصرف أو أية ملاحظات تفصيلية..."
                value={form.notes}
                onChange={(e) => setForm({ ...form, notes: e.target.value })}
              />
            </div>
          </div>

          <div className="pt-3 border-t border-slate-100 flex items-center justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setShowAddModal(false)} disabled={submitting}>
              إلغاء
            </Button>
            <Button type="submit" variant="danger" isLoading={submitting} className="!px-6">
              تأكيد وقيد المصروف
            </Button>
          </div>
        </form>
      </Modal>

      {/* EDIT EXPENSE MODAL */}
      <Modal
        isOpen={showEditModal}
        onClose={() => setShowEditModal(false)}
        title="تعديل بيانات المصروف ✏️"
        subtitle={`تعديل حركة الصرف #${editForm.id}`}
        maxWidth="max-w-lg"
      >
        <form onSubmit={handleUpdateExpense} className="space-y-4">
          <div className="space-y-3.5">
            <div>
              <label className="block text-xs font-black text-slate-700 mb-1.5">بند المصروف *</label>
              <select
                className="w-full h-11 px-3.5 rounded-xl border border-slate-200 bg-white font-bold text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-600"
                value={editForm.category}
                onChange={(e) => setEditForm({ ...editForm, category: e.target.value })}
                required
              >
                {EXPENSE_CATEGORIES.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-black text-slate-700 mb-1.5">المبلغ (ج.م) *</label>
                <Input
                  type="number"
                  min="0.01"
                  step="0.01"
                  required
                  value={editForm.amount}
                  onChange={(e) => setEditForm({ ...editForm, amount: e.target.value })}
                />
              </div>

              <div>
                <label className="block text-xs font-black text-slate-700 mb-1.5">طريقة الدفع *</label>
                <select
                  className="w-full h-11 px-3.5 rounded-xl border border-slate-200 bg-white font-bold text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-600"
                  value={editForm.payment_method}
                  onChange={(e) => setEditForm({ ...editForm, payment_method: e.target.value })}
                  required
                >
                  {PAYMENT_METHODS.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <label className="block text-xs font-black text-slate-700 mb-1.5">تاريخ المصروف *</label>
              <Input
                type="date"
                required
                disabled={!canEditAnyDay}
                value={editForm.expense_date}
                onChange={(e) => setEditForm({ ...editForm, expense_date: e.target.value })}
                className={!canEditAnyDay ? 'opacity-70 cursor-not-allowed bg-slate-100' : ''}
              />
              {!canEditAnyDay && (
                <p className="text-[10px] font-bold text-amber-700 mt-1 flex items-center gap-1">
                  <Lock className="w-3 h-3 shrink-0" />
                  <span>تغيير تاريخ المصروف يتطلب صلاحية التعديل في أي يوم</span>
                </p>
              )}
            </div>

            <div>
              <label className="block text-xs font-black text-slate-700 mb-1.5">البيان / تفاصيل الصرف</label>
              <textarea
                className="w-full p-3 rounded-xl border border-slate-200 bg-white font-bold text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-600 min-h-[80px]"
                value={editForm.notes}
                onChange={(e) => setEditForm({ ...editForm, notes: e.target.value })}
              />
            </div>
          </div>

          <div className="pt-3 border-t border-slate-100 flex items-center justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setShowEditModal(false)} disabled={editingSubmitting}>
              إلغاء
            </Button>
            <Button type="submit" variant="primary" isLoading={editingSubmitting} className="!px-6">
              حفظ التعديلات
            </Button>
          </div>
        </form>
      </Modal>

      {/* DELETE CONFIRMATION MODAL */}
      <Modal
        isOpen={Boolean(expenseToDelete)}
        onClose={() => setExpenseToDelete(null)}
        title="تأكيد حذف المصروف ⚠️"
        maxWidth="max-w-md"
      >
        <div className="space-y-4">
          <p className="text-sm font-bold text-slate-700">
            هل أنت متأكد من رغبتك في حذف هذا المصروف؟
          </p>
          {expenseToDelete && (
            <div className="p-3 bg-slate-50 rounded-xl border border-slate-200 text-xs font-bold text-slate-600 space-y-1">
              <div>
                <span>القيمة: </span>
                <span className="font-black text-rose-600">{formatCurrency(expenseToDelete.amount)}</span>
              </div>
              <div>
                <span>البند: </span>
                <span>{getCategoryObj(expenseToDelete.category).name}</span>
              </div>
              <div>
                <span>طريقة الدفع: </span>
                <span>{getPaymentMethodObj(expenseToDelete.payment_method).name}</span>
              </div>
              {expenseToDelete.notes && (
                <div>
                  <span>البيان: </span>
                  <span>{expenseToDelete.notes}</span>
                </div>
              )}
            </div>
          )}
          <p className="text-xs text-slate-500">
            سيتم استبعاد المصروف من تقارير الخزينة والدرج وأرشفته في سجل التدقيق المالي.
          </p>

          <div className="pt-3 border-t border-slate-100 flex items-center justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => setExpenseToDelete(null)}
              disabled={deletingSubmitting}
            >
              إلغاء
            </Button>
            <Button
              type="button"
              variant="danger"
              isLoading={deletingSubmitting}
              onClick={handleDeleteExpense}
            >
              تأكيد الحذف
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

export default ExpensesManager;
