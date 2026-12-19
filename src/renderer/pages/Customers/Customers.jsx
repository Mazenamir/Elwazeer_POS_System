import React, { useState, useEffect, useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  Users,
  UserPlus,
  User,
  Search,
  RotateCcw,
  Edit2,
  Trash2,
  Phone,
  Calendar,
  DollarSign,
  FileText,
  Download,
  Clock,
  History,
  CheckCircle2,
  X,
  CreditCard,
  ShoppingBag,
  Wallet,
  PlusCircle,
  MinusCircle,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useBranch } from '../../context/BranchContext';
import { useToast } from '../../context/ToastContext';
import api from '../../services/api/client';
import Button from '../../components/ui/Button';
import Input from '../../components/ui/Input';
import Modal from '../../components/ui/Modal';
import Badge from '../../components/ui/Badge';
import { Card, CardHeader } from '../../components/ui/Card';
import MaskedBalance from '../../components/common/MaskedBalance';

export function Customers() {
  const { user, isAdmin, hasPermission } = useAuth();
  const { activeBranchId, branches } = useBranch();
  const toast = useToast();
  const [searchParams] = useSearchParams();

  const [customers, setCustomers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState(searchParams.get('search') || '');

  useEffect(() => {
    const q = searchParams.get('search');
    if (q !== null && q !== undefined) {
      setSearch(q);
    }
  }, [searchParams]);
  const [pagination, setPagination] = useState({
    page: 1,
    limit: 50,
    total: 0,
    totalPages: 1,
  });

  // Add / Edit Modal
  const [showModal, setShowModal] = useState(false);
  const [editingCustomer, setEditingCustomer] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [nationalId, setNationalId] = useState('');
  const [status, setStatus] = useState('عادي');
  const [notes, setNotes] = useState('');

  // Customer History Drawer / Modal
  const [showHistoryModal, setShowHistoryModal] = useState(false);
  const [selectedCustomer, setSelectedCustomer] = useState(null);
  const [historyData, setHistoryData] = useState(null);
  const [historyLoading, setHistoryLoading] = useState(false);

  // Wallet Modal
  const [showWalletModal, setShowWalletModal] = useState(false);
  const [walletCustomer, setWalletCustomer] = useState(null);
  const [walletData, setWalletData] = useState({ wallet_balance: 0, transactions: [] });
  const [walletLoading, setWalletLoading] = useState(false);
  const [walletActionMode, setWalletActionMode] = useState('topup'); // 'topup' | 'adjust'
  const [walletAmount, setWalletAmount] = useState('');
  const [walletPayMethod, setWalletPayMethod] = useState('cash');
  const [walletAdjustDir, setWalletAdjustDir] = useState('credit');
  const [walletNotes, setWalletNotes] = useState('');
  const [walletSubmitting, setWalletSubmitting] = useState(false);

  // Load Customers
  const fetchCustomers = useCallback(async (silent = false) => {
    try {
      if (!silent) setLoading(true);
      const query = new URLSearchParams();
      if (activeBranchId && activeBranchId !== 'all') query.append('branch_id', activeBranchId);
      if (search.trim()) query.append('search', search.trim());

      if (pagination.limit === 'all') {
        query.append('all', 'true');
      } else {
        query.append('page', pagination.page.toString());
        query.append('limit', pagination.limit.toString());
      }

      const data = await api.get(`/customers?${query.toString()}`);
      const list = Array.isArray(data) ? data : (data?.customers || data?.data || data?.items || []);
      setCustomers(list);

      if (data?.pagination) {
        setPagination((prev) => ({
          ...prev,
          total: data.pagination.total ?? prev.total,
          totalPages: data.pagination.totalPages || 1,
        }));
      } else if (typeof data?.total === 'number') {
        setPagination((prev) => ({
          ...prev,
          total: data.total,
          totalPages: Math.max(1, Math.ceil(data.total / (prev.limit === 'all' ? data.total || 1 : prev.limit))),
        }));
      } else {
        setPagination((prev) => ({
          ...prev,
          total: list.length,
          totalPages: 1,
        }));
      }
    } catch (err) {
      console.error('Failed to load customers:', err);
    } finally {
      if (!silent) setLoading(false);
    }
  }, [activeBranchId, search, pagination.page, pagination.limit]);

  useEffect(() => {
    const timer = setTimeout(() => {
      fetchCustomers();
    }, 200);
    const handleSyncCompleted = () => {
      fetchCustomers(true);
    };
    window.addEventListener('elwazeer:sync-completed', handleSyncCompleted);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('elwazeer:sync-completed', handleSyncCompleted);
    };
  }, [fetchCustomers]);

  useEffect(() => {
    setPagination((prev) => ({ ...prev, page: 1 }));
  }, [activeBranchId]);

  const handlePageChange = (newPage) => {
    const pageNum = Math.max(1, Math.min(newPage, pagination.totalPages));
    setPagination((prev) => ({ ...prev, page: pageNum }));
  };

  const handleLimitChange = (newLimit) => {
    setPagination((prev) => ({
      ...prev,
      limit: newLimit === 'all' ? 'all' : Number(newLimit),
      page: 1,
    }));
  };

  const openCreateModal = () => {
    setEditingCustomer(null);
    setName('');
    setPhone('');
    setNationalId('');
    setStatus('عادي');
    setNotes('');
    setShowModal(true);
  };

  const openEditModal = (c) => {
    setEditingCustomer(c);
    setName(c.name || '');
    setPhone(c.phone || '');
    setNationalId(c.national_id || '');
    setStatus(c.status || 'عادي');
    setNotes(c.notes || '');
    setShowModal(true);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!name.trim() || !phone.trim()) {
      toast.error('الرجاء إدخال اسم ورقم هاتف العميل');
      return;
    }

    setSubmitting(true);
    try {
      const payload = {
        name: name.trim(),
        phone: phone.trim(),
        national_id: nationalId.trim(),
        status,
        notes: notes.trim(),
        branch_id: (activeBranchId && activeBranchId !== 'all') ? Number(activeBranchId) : (branches[0]?.id || 1),
      };

      if (editingCustomer) {
        await api.put(`/customers/${editingCustomer.id}`, payload);
        toast.success('تم تحديث بيانات العميل بنجاح! ✅');
      } else {
        await api.post('/customers', payload);
        toast.success('تمت إضافة العميل بنجاح! 👤');
      }

      setShowModal(false);
      fetchCustomers();
    } catch (err) {
      toast.error(err.message || 'فشل حفظ بيانات العميل');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async (id) => {
    if (!confirm('هل أنت متأكد من حذف هذا العميل؟')) return;
    try {
      await api.delete(`/customers/${id}`);
      toast.success('تم حذف العميل بنجاح');
      fetchCustomers();
    } catch (err) {
      toast.error(err.message || 'فشل حذف العميل');
    }
  };

  const openHistory = async (customer) => {
    setSelectedCustomer(customer);
    setShowHistoryModal(true);
    setHistoryLoading(true);
    try {
      const data = await api.get(`/customers/${customer.id}/history`);
      setHistoryData(data);
    } catch (err) {
      console.error(err);
      toast.error('فشل تحميل سجل العميل');
    } finally {
      setHistoryLoading(false);
    }
  };

  const openWallet = async (customer) => {
    setWalletCustomer(customer);
    setWalletActionMode('topup');
    setWalletAmount('');
    setWalletPayMethod('cash');
    setWalletAdjustDir('credit');
    setWalletNotes('');
    setShowWalletModal(true);
    setWalletLoading(true);
    try {
      const data = await api.get(`/customers/${customer.id}/wallet`);
      setWalletData({
        wallet_balance: Number(data?.wallet_balance ?? customer.wallet_balance ?? 0),
        transactions: Array.isArray(data?.transactions) ? data.transactions : [],
      });
    } catch (err) {
      toast.error('فشل تحميل بيانات محفظة العميل');
    } finally {
      setWalletLoading(false);
    }
  };

  const handleWalletSubmit = async (e) => {
    e.preventDefault();
    if (!walletCustomer) return;
    const amt = Number(walletAmount || 0);
    if (!amt || amt <= 0) {
      toast.error('يرجى إدخال مبلغ صحيح أكبر من صفر');
      return;
    }
    setWalletSubmitting(true);
    try {
      const endpoint = walletActionMode === 'adjust'
        ? `/customers/${walletCustomer.id}/wallet/adjust`
        : `/customers/${walletCustomer.id}/wallet/topup`;
      const payload = walletActionMode === 'adjust'
        ? { amount: amt, direction: walletAdjustDir, notes: walletNotes, branch_id: activeBranchId }
        : { amount: amt, payment_method: walletPayMethod, notes: walletNotes, branch_id: activeBranchId };
      const data = await api.post(endpoint, payload);
      const newBal = Number(data?.wallet_balance ?? 0);
      toast.success(walletActionMode === 'adjust' ? 'تمت تسوية الرصيد بنجاح' : 'تم شحن المحفظة بنجاح');
      setWalletAmount('');
      setWalletNotes('');
      setWalletCustomer((prev) => (prev ? { ...prev, wallet_balance: newBal } : prev));
      const refreshed = await api.get(`/customers/${walletCustomer.id}/wallet`);
      setWalletData({
        wallet_balance: Number(refreshed?.wallet_balance ?? newBal),
        transactions: Array.isArray(refreshed?.transactions) ? refreshed.transactions : [],
      });
      fetchCustomers(true);
    } catch (err) {
      toast.error(err.message || 'فشل تنفيذ العملية');
    } finally {
      setWalletSubmitting(false);
    }
  };

  // Export to CSV
  const exportToCSV = () => {
    if (customers.length === 0) {
      toast.warning('لا توجد بيانات للتصدير');
      return;
    }

    const headers = ['رقم العميل', 'الاسم', 'الهاتف', 'الرقم القومي', 'الحالة', 'إجمالي المشتريات', 'تاريخ الانضمام'];
    const rows = customers.map((c) => [
      c.id,
      `"${c.name}"`,
      `"${c.phone}"`,
      `"${c.national_id || ''}"`,
      `"${c.status || 'عادي'}"`,
      c.total_spent || 0,
      c.join_date ? new Date(c.join_date).toLocaleDateString('ar-EG') : '',
    ]);

    const csvContent = '\uFEFF' + [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', `customers_export_${new Date().toISOString().split('T')[0]}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    toast.success('تم تصدير ملف العملاء بنجاح! 📊');
  };

  return (
    <div className="space-y-6 max-w-[1600px] mx-auto select-none" style={{ direction: 'rtl' }}>
      {/* Header & Quick Action */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-black text-slate-900 tracking-tight">
            دليل العملاء 👥
          </h1>
          <p className="text-sm font-semibold text-slate-500 mt-1">
            سجل العملاء، كشوف الحسابات، فواتير المبيعات وحجوزات التأجير السابقة
          </p>
        </div>
        <div className="flex items-center gap-3">
          <Button variant="outline" icon={Download} onClick={exportToCSV}>
            تصدير CSV
          </Button>
          {(isAdmin || hasPermission('customers.create')) && (
            <Button
              variant="primary"
              size="lg"
              icon={UserPlus}
              onClick={openCreateModal}
            >
              إضافة عميل جديد
            </Button>
          )}
        </div>
      </div>

      {/* Main Table Card */}
      <Card>
        <CardHeader
          title="قائمة العملاء"
          subtitle={`إجمالي العملاء المسجلين: ${Number(pagination.total || customers.length).toLocaleString()} عميل${
            pagination.totalPages > 1 && pagination.limit !== 'all'
              ? ` (صفحة ${pagination.page} من ${pagination.totalPages})`
              : ''
          }`}
          action={
            <div className="flex items-center gap-2">
              <div className="relative w-64">
                <Search className="w-4 h-4 absolute right-3 top-1/2 -translate-y-1/2 text-[#777266]" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value);
                    setPagination((prev) => ({ ...prev, page: 1 }));
                  }}
                  placeholder="ابحث بالاسم أو رقم الهاتف..."
                  className="w-full bg-[#FFFDF9] border border-[#E6DECD] rounded-xl pr-9 pl-3 py-2 text-xs font-bold text-[#24221F] outline-none focus:border-[#151515] transition-colors"
                />
              </div>
              <Button variant="outline" size="sm" onClick={fetchCustomers} icon={RotateCcw}>
                تحديث
              </Button>
            </div>
          }
        />

        {loading ? (
          <div className="py-20 text-center text-[#777266] font-bold text-sm">
            جاري تحميل العملاء...
          </div>
        ) : customers.length === 0 ? (
          <div className="py-20 text-center text-[#777266] font-bold text-sm">
            لا يوجد عملاء مسجلين مطابقين للبحث
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-right text-sm">
              <thead>
                <tr className="border-b border-[#E6DECD] text-[#777266] text-xs font-black uppercase">
                  <th className="pb-3 pr-2">العميل والكود</th>
                  <th className="pb-3">رقم الهاتف</th>
                  <th className="pb-3">الرقم القومي</th>
                  <th className="pb-3">الحالة</th>
                  <th className="pb-3">إجمالي التعاملات</th>
                  <th className="pb-3">رصيد المحفظة</th>
                  <th className="pb-3">تاريخ الانضمام</th>
                  <th className="pb-3 pl-2">إجراءات</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E6DECD]/70 font-medium">
                {customers.map((c) => (
                  <tr key={c.id} className="hover:bg-[#FAF6ED]/70 transition-colors">
                    <td className="py-3.5 pr-2 font-bold text-[#24221F] flex items-center gap-3">
                      <div className="w-9 h-9 rounded-xl bg-[#FDF5D2] border border-[#F4D95B]/40 text-[#24221F] flex items-center justify-center font-black text-xs shrink-0">
                        {c.initials || (c.name ? c.name.charAt(0) : 'ع')}
                      </div>
                      <div>
                        <div>{c.name}</div>
                        <div className="text-[10px] font-mono text-[#777266] font-bold">كود: #{c.id}</div>
                      </div>
                    </td>
                    <td className="py-3.5 font-mono text-xs text-[#565147]" dir="ltr">
                      {c.phone}
                    </td>
                    <td className="py-3.5 font-mono text-xs text-[#777266]" dir="ltr">
                      {c.national_id || '-'}
                    </td>
                    <td className="py-3.5">
                      <Badge
                        variant={
                          c.status === 'مميز'
                            ? 'success'
                            : c.status === 'محظور'
                            ? 'danger'
                            : 'neutral'
                        }
                      >
                        {c.status || 'عادي'}
                      </Badge>
                    </td>
                    <td className="py-3.5 font-black text-[#24221F]">
                      <div>
                        <MaskedBalance value={Number(c.total_spent || 0)} category="customers" suffix="ج.م" showIcon={false} />
                      </div>
                      {Number(c.rentals_count || 0) > 0 && (
                        <div className="text-[10px] font-bold text-indigo-700 mt-0.5">
                          {Number(c.rentals_count)} عقد إيجار
                          {Number(c.rental_remaining || 0) > 0 && (
                            <span className="text-rose-600 mr-1">
                              (متبقي <MaskedBalance value={Number(c.rental_remaining)} category="customers" suffix="ج.م" showIcon={false} />)
                            </span>
                          )}
                        </div>
                      )}
                    </td>
                    <td className="py-3.5">
                      {Number(c.wallet_balance || 0) > 0 ? (
                        <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-black bg-emerald-50 text-emerald-700 border border-emerald-200">
                          <MaskedBalance value={Number(c.wallet_balance)} category="customers" suffix="ج.م" />
                        </span>
                      ) : (
                        <span className="text-xs text-[#777266] font-mono">
                          <MaskedBalance value={0} category="customers" suffix="ج.م" showIcon={false} />
                        </span>
                      )}
                    </td>
                    <td className="py-3.5 text-xs text-[#777266]" dir="ltr">
                      {c.join_date ? new Date(c.join_date).toLocaleDateString('ar-EG') : '-'}
                    </td>
                    <td className="py-3.5 pl-2">
                      <div className="flex items-center gap-1.5">
                        <button
                          onClick={() => openWallet(c)}
                          className="p-1.5 text-emerald-700 hover:text-emerald-900 hover:bg-emerald-50 rounded-lg transition-colors"
                          title="محفظة العميل وكشف الرصيد"
                        >
                          <Wallet className="w-4 h-4" />
                        </button>
                        <button
                          onClick={() => openHistory(c)}
                          className="p-1.5 text-[#777266] hover:text-[#151515] hover:bg-[#FAF6ED] rounded-lg transition-colors"
                          title="عرض سجل وفواتير العميل"
                        >
                          <History className="w-4 h-4" />
                        </button>
                        {(isAdmin || hasPermission('customers.edit')) && (
                          <button
                            onClick={() => openEditModal(c)}
                            className="p-1.5 text-[#777266] hover:text-[#151515] hover:bg-[#FAF6ED] rounded-lg transition-colors"
                            title="تعديل بيانات العميل"
                          >
                            <Edit2 className="w-4 h-4" />
                          </button>
                        )}
                        {(isAdmin || hasPermission('customers.delete')) && (
                          <button
                            onClick={() => handleDelete(c.id)}
                            className="p-1.5 text-[#777266] hover:text-rose-600 hover:bg-rose-50 rounded-lg transition-colors"
                            title="حذف العميل"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* Customers Pagination Bar */}
        {pagination.total > 0 && (
          <div className="p-4 border-t border-[#E6DECD] flex flex-col md:flex-row items-center justify-between gap-3 bg-[#FAF6ED]/60 rounded-b-3xl">
            {/* Info summary & Page size */}
            <div className="flex flex-wrap items-center gap-3 text-xs font-bold text-[#777266]">
              <span>
                عرض{' '}
                <span className="text-[#24221F] font-black">
                  {pagination.limit === 'all'
                    ? `1 - ${pagination.total}`
                    : `${(pagination.page - 1) * pagination.limit + 1} - ${Math.min(
                        pagination.page * pagination.limit,
                        pagination.total
                      )}`}
                </span>{' '}
                من إجمالي{' '}
                <span className="text-[#24221F] font-black">
                  {Number(pagination.total).toLocaleString()}
                </span>{' '}
                عميل
              </span>

              <div className="flex items-center gap-1.5 mr-2">
                <span className="text-[#777266]">لكل صفحة:</span>
                {[30, 50, 100, 200, 'الكل'].map((lim) => (
                  <button
                    key={lim}
                    onClick={() => handleLimitChange(lim)}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition-colors ${
                      pagination.limit === lim || (lim === 'الكل' && pagination.limit === 'all')
                        ? 'bg-[#151515] text-white shadow-sm'
                        : 'bg-[#FFFDF9] border border-[#E6DECD] text-[#777266] hover:bg-[#FAF6ED] hover:text-[#24221F]'
                    }`}
                  >
                    {lim}
                  </button>
                ))}
              </div>
            </div>

            {/* Page Navigation Controls */}
            {pagination.totalPages > 1 && pagination.limit !== 'all' && (
              <div className="flex items-center gap-1">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={pagination.page <= 1}
                  onClick={() => handlePageChange(1)}
                  title="الصفحة الأولى"
                  className="!px-2"
                >
                  <ChevronsRight className="w-3.5 h-3.5" />
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={pagination.page <= 1}
                  onClick={() => handlePageChange(pagination.page - 1)}
                  className="!text-xs !py-1"
                >
                  <ChevronRight className="w-3.5 h-3.5 ml-1" />
                  السابق
                </Button>

                <span className="px-3 py-1 bg-[#FFFDF9] border border-[#E6DECD] rounded-lg text-xs font-black text-[#24221F]">
                  صفحة {pagination.page} من {pagination.totalPages}
                </span>

                <Button
                  variant="outline"
                  size="sm"
                  disabled={pagination.page >= pagination.totalPages}
                  onClick={() => handlePageChange(pagination.page + 1)}
                  className="!text-xs !py-1"
                >
                  التالي
                  <ChevronLeft className="w-3.5 h-3.5 mr-1" />
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={pagination.page >= pagination.totalPages}
                  onClick={() => handlePageChange(pagination.totalPages)}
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

      {/* CREATE / EDIT CUSTOMER MODAL */}
      <Modal
        isOpen={showModal}
        onClose={() => setShowModal(false)}
        title={editingCustomer ? 'تعديل بيانات العميل ✏️' : 'إضافة عميل جديد 👤'}
        subtitle="أدخل بيانات الاتصال والتصنيف"
        maxWidth="max-w-md"
      >
        <form onSubmit={handleSubmit} className="space-y-4">
          {editingCustomer && (
            <div className="text-xs font-mono font-bold text-[#24221F] bg-[#FAF6ED] p-2.5 rounded-xl border border-[#E6DECD] flex items-center justify-between">
              <span>كود العميل: #{editingCustomer.id}</span>
              <span>تاريخ الانضمام: {editingCustomer.join_date ? new Date(editingCustomer.join_date).toLocaleDateString('ar-EG') : '-'}</span>
            </div>
          )}

          <Input
            label="اسم العميل *"
            icon={User}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="الاسم ثلاثي..."
            required
          />

          <Input
            label="رقم الهاتف *"
            icon={Phone}
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            placeholder="01XXXXXXXXX"
            required
          />

          <Input
            label="الرقم القومي (اختياري)"
            value={nationalId}
            onChange={(e) => setNationalId(e.target.value)}
            placeholder="14 رقم..."
          />

          <div className="space-y-1.5">
            <label className="text-xs font-bold text-[#777266]">تصنيف العميل</label>
            <select
              value={status}
              onChange={(e) => setStatus(e.target.value)}
              className="w-full bg-[#FFFDF9] border border-[#E6DECD] rounded-xl px-3.5 py-2.5 text-sm font-bold text-[#24221F] outline-none focus:border-[#151515]"
            >
              <option value="عادي">عادي</option>
              <option value="مميز">عميل مميز (VIP)</option>
              <option value="محظور">محظور (Blacklisted)</option>
            </select>
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-bold text-[#777266]">ملاحظات إضافية</label>
            <textarea
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="أي ملاحظات أو عنوان العميل..."
              className="w-full bg-[#FFFDF9] border border-[#E6DECD] rounded-xl p-3 text-xs font-bold text-[#24221F] outline-none focus:border-[#151515]"
            />
          </div>

          <div className="flex items-center gap-3 pt-3 border-t border-[#E6DECD]">
            <Button
              type="submit"
              variant="primary"
              size="lg"
              isLoading={submitting}
              className="flex-1 font-black"
            >
              {editingCustomer ? 'حفظ التعديلات' : 'إضافة العميل'}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="lg"
              onClick={() => setShowModal(false)}
            >
              إلغاء
            </Button>
          </div>
        </form>
      </Modal>

      {/* CUSTOMER WALLET MODAL */}
      <Modal
        isOpen={showWalletModal}
        onClose={() => setShowWalletModal(false)}
        title={`محفظة العميل: ${walletCustomer?.name || ''}`}
        subtitle={`الهاتف: ${walletCustomer?.phone || '-'} | إدارة رصيد المحفظة وسجل الحركات`}
        maxWidth="max-w-3xl"
      >
        <div className="space-y-5">
          <div className="p-4 rounded-2xl bg-emerald-50 border border-emerald-200 flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-xs font-bold text-emerald-700">الرصيد الحالي في المحفظة</p>
              <p className="text-2xl font-black text-emerald-900 mt-0.5">
                <MaskedBalance value={Number(walletData?.wallet_balance || 0)} category="customers" suffix="ج.م" />
              </p>
            </div>
            <div className="flex items-center gap-2">
              {(isAdmin || hasPermission('customers.wallet.topup') || hasPermission('customers.edit')) && (
                <button
                  type="button"
                  onClick={() => setWalletActionMode('topup')}
                  className={`px-3 py-1.5 rounded-xl text-xs font-bold border transition-all flex items-center gap-1.5 ${
                    walletActionMode === 'topup'
                      ? 'bg-emerald-600 text-white border-emerald-600'
                      : 'bg-white text-emerald-700 border-emerald-200'
                  }`}
                >
                  <PlusCircle className="w-3.5 h-3.5" />
                  <span>شحن رصيد</span>
                </button>
              )}
              {(isAdmin || hasPermission('customers.wallet.adjust')) && (
                <button
                  type="button"
                  onClick={() => setWalletActionMode('adjust')}
                  className={`px-3 py-1.5 rounded-xl text-xs font-bold border transition-all flex items-center gap-1.5 ${
                    walletActionMode === 'adjust'
                      ? 'bg-amber-600 text-white border-amber-600'
                      : 'bg-white text-amber-700 border-amber-200'
                  }`}
                >
                  <MinusCircle className="w-3.5 h-3.5" />
                  <span>تسوية إدارية</span>
                </button>
              )}
            </div>
          </div>

          {((walletActionMode === 'topup' && (isAdmin || hasPermission('customers.wallet.topup') || hasPermission('customers.edit')))
            || (walletActionMode === 'adjust' && (isAdmin || hasPermission('customers.wallet.adjust')))) && (
            <form onSubmit={handleWalletSubmit} className="p-4 rounded-2xl bg-[#FAF6ED] border border-[#E6DECD] space-y-3">
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-bold text-[#565147] mb-1">المبلغ (ج.م) *</label>
                  <input
                    type="number"
                    min="0.01"
                    step="0.01"
                    required
                    value={walletAmount}
                    onChange={(e) => setWalletAmount(e.target.value)}
                    placeholder="0.00"
                    className="w-full px-3 py-2 rounded-xl border border-[#E6DECD] bg-white text-sm font-bold"
                  />
                </div>
                {walletActionMode === 'topup' ? (
                  <div>
                    <label className="block text-xs font-bold text-[#565147] mb-1">وسيلة التحصيل (تدخل الدرج/البنك)</label>
                    <select
                      value={walletPayMethod}
                      onChange={(e) => setWalletPayMethod(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-[#E6DECD] bg-white text-sm font-bold"
                    >
                      <option value="cash">كاش (نقدي)</option>
                      <option value="card">فيزا / بطاقة</option>
                      <option value="bank_transfer">انستاباي / تحويل بنكي</option>
                      <option value="wallet">محفظة إلكترونية</option>
                    </select>
                  </div>
                ) : (
                  <div>
                    <label className="block text-xs font-bold text-[#565147] mb-1">نوع التسوية</label>
                    <select
                      value={walletAdjustDir}
                      onChange={(e) => setWalletAdjustDir(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-[#E6DECD] bg-white text-sm font-bold"
                    >
                      <option value="credit">إضافة رصيد (+)</option>
                      <option value="debit">خصم / سحب رصيد (-)</option>
                    </select>
                  </div>
                )}
                <div>
                  <label className="block text-xs font-bold text-[#565147] mb-1">ملاحظات</label>
                  <input
                    type="text"
                    value={walletNotes}
                    onChange={(e) => setWalletNotes(e.target.value)}
                    placeholder="سبب الشحن أو التسوية..."
                    className="w-full px-3 py-2 rounded-xl border border-[#E6DECD] bg-white text-sm"
                  />
                </div>
              </div>
              <div className="flex justify-end">
                <Button type="submit" disabled={walletSubmitting}>
                  {walletSubmitting ? 'جاري التنفيذ...' : (walletActionMode === 'topup' ? 'تأكيد شحن المحفظة' : 'تأكيد التسوية الإدارية')}
                </Button>
              </div>
            </form>
          )}

          <div>
            <h4 className="text-sm font-black text-[#24221F] mb-2">سجل حركات المحفظة</h4>
            {walletLoading ? (
              <div className="py-12 text-center text-xs font-bold text-slate-400">جاري تحميل الحركات...</div>
            ) : !walletData.transactions || walletData.transactions.length === 0 ? (
              <p className="text-xs text-[#777266] bg-[#FAF6ED] p-4 rounded-2xl text-center font-bold border border-[#E6DECD]">
                لا توجد حركات مسجلة في محفظة هذا العميل حتى الآن
              </p>
            ) : (
              <div className="overflow-x-auto border border-[#E6DECD] rounded-2xl max-h-80">
                <table className="w-full text-right text-xs">
                  <thead className="bg-[#FAF6ED] border-b border-[#E6DECD] font-bold text-[#777266] sticky top-0">
                    <tr>
                      <th className="p-2.5">التاريخ</th>
                      <th className="p-2.5">النوع</th>
                      <th className="p-2.5">المبلغ</th>
                      <th className="p-2.5">الرصيد بعد</th>
                      <th className="p-2.5">الوسيلة / الملاحظات</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E6DECD]/70">
                    {walletData.transactions.map((tx) => {
                      const isCredit = tx.direction === 'credit';
                      const typeLabel = tx.type === 'return_credit'
                        ? 'مرتجع للمحفظة'
                        : tx.type === 'overpayment'
                        ? 'ترحيل باقي فاتورة'
                        : tx.type === 'payment'
                        ? 'سداد فاتورة/إيجار'
                        : tx.type === 'admin_adjustment'
                        ? 'تسوية إدارية'
                        : 'شحن رصيد';
                      return (
                        <tr key={tx.id} className="hover:bg-[#FAF6ED]/50">
                          <td className="p-2.5 text-[#777266] whitespace-nowrap" dir="ltr">
                            {tx.created_at ? new Date(tx.created_at).toLocaleString('ar-EG', { dateStyle: 'short', timeStyle: 'short' }) : '-'}
                          </td>
                          <td className="p-2.5 font-bold text-[#24221F]">{typeLabel}</td>
                          <td className={`p-2.5 font-black whitespace-nowrap ${isCredit ? 'text-emerald-700' : 'text-rose-700'}`} dir="ltr">
                            {isCredit ? '+' : '-'}{Number(tx.amount || 0).toLocaleString()} ج.م
                          </td>
                          <td className="p-2.5 font-bold text-[#24221F] whitespace-nowrap">
                            <MaskedBalance value={Number(tx.balance_after || 0)} category="customers" suffix="ج.م" showIcon={false} />
                          </td>
                          <td className="p-2.5 text-[#565147]">{tx.notes || tx.payment_method || '-'}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </Modal>

      {/* CUSTOMER HISTORY MODAL */}
      <Modal
        isOpen={showHistoryModal}
        onClose={() => setShowHistoryModal(false)}
        title={`سجل تعاملات: ${selectedCustomer?.name || ''}`}
        subtitle={`الهاتف: ${selectedCustomer?.phone || '-'}`}
        maxWidth="max-w-3xl"
      >
        {historyLoading ? (
          <div className="py-20 text-center text-slate-400 font-bold text-sm">
            جاري تحميل سجل العميل...
          </div>
        ) : (
          <div className="space-y-6">
            {/* Customer Balance Summary */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="p-3.5 rounded-2xl bg-[#FAF6ED] border border-[#E6DECD]">
                <p className="text-[11px] font-bold text-[#777266]">إجمالي المشتريات</p>
                <p className="text-lg font-black text-[#24221F] mt-0.5">
                  <MaskedBalance value={Number(selectedCustomer?.total_spent || 0)} category="customers" suffix="ج.م" />
                </p>
              </div>
              <div className="p-3.5 rounded-2xl bg-emerald-50 border border-emerald-200">
                <p className="text-[11px] font-bold text-emerald-700">رصيد المحفظة</p>
                <p className="text-lg font-black text-emerald-900 mt-0.5">
                  <MaskedBalance value={Number(selectedCustomer?.wallet_balance || 0)} category="customers" suffix="ج.م" />
                </p>
              </div>
            </div>
            {/* Sales Orders */}
            <div>
              <h4 className="text-sm font-black text-[#24221F] mb-3 flex items-center gap-2">
                <ShoppingBag className="w-4 h-4 text-[#151515]" />
                <span>فواتير الشراء السابقة</span>
              </h4>
              {!historyData?.orders || historyData.orders.length === 0 ? (
                <p className="text-xs text-[#777266] bg-[#FAF6ED] p-4 rounded-2xl text-center font-bold border border-[#E6DECD]">
                  لا توجد فواتير شراء مسجلة لهذا العميل
                </p>
              ) : (
                <div className="overflow-x-auto border border-[#E6DECD] rounded-2xl">
                  <table className="w-full text-right text-xs">
                    <thead className="bg-[#FAF6ED] border-b border-[#E6DECD] font-bold text-[#777266]">
                      <tr>
                        <th className="p-3">رقم الفاتورة</th>
                        <th className="p-3">التاريخ</th>
                        <th className="p-3">الإجمالي</th>
                        <th className="p-3">المدفوع</th>
                        <th className="p-3">طريقة الدفع</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E6DECD]/70 font-medium">
                      {historyData.orders.map((o) => (
                        <tr key={o.id} className="hover:bg-[#FAF6ED]/50 transition-colors">
                          <td className="p-3 font-bold text-[#24221F]">#{o.branch_invoice_number || o.id}</td>
                          <td className="p-3 text-[#777266]" dir="ltr">{new Date(o.order_date || o.created_at).toLocaleDateString('ar-EG')}</td>
                          <td className="p-3 font-black text-[#24221F]">{Number(o.total_amount || 0).toLocaleString()} ج.م</td>
                          <td className="p-3 text-emerald-700 font-bold">{Number(o.paid_amount || 0).toLocaleString()} ج.م</td>
                          <td className="p-3 text-[#565147]">{o.payment_method || 'كاش'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            {/* Rentals */}
            <div>
              <h4 className="text-sm font-black text-[#24221F] mb-3 flex items-center gap-2">
                <Clock className="w-4 h-4 text-[#151515]" />
                <span>حجوزات التأجير السابقة</span>
              </h4>
              {!historyData?.rentals || historyData.rentals.length === 0 ? (
                <p className="text-xs text-[#777266] bg-[#FAF6ED] p-4 rounded-2xl text-center font-bold border border-[#E6DECD]">
                  لا توجد حجوزات تأجير مسجلة لهذا العميل
                </p>
              ) : (
                <div className="overflow-x-auto border border-[#E6DECD] rounded-2xl">
                  <table className="w-full text-right text-xs">
                    <thead className="bg-[#FAF6ED] border-b border-[#E6DECD] font-bold text-[#777266]">
                      <tr>
                        <th className="p-3">الحجز</th>
                        <th className="p-3">القطعة</th>
                        <th className="p-3">الفترة</th>
                        <th className="p-3">السعر والتأمين</th>
                        <th className="p-3">الحالة</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E6DECD]/70 font-medium">
                      {historyData.rentals.map((r) => (
                        <tr key={r.id} className="hover:bg-[#FAF6ED]/50 transition-colors">
                          <td className="p-3 font-bold text-[#24221F]">#{r.branch_invoice_number || r.id}</td>
                          <td className="p-3 font-bold text-[#24221F]">{r.inventory_name || r.product_name || 'قطعة تأجير'}</td>
                          <td className="p-3 text-[#777266]">{r.pickup_date} إلى {r.return_date}</td>
                          <td className="p-3">
                            <div className="font-black text-[#24221F]">{Number(r.total_price || 0).toLocaleString()} ج.م</div>
                            <div className="text-[10px] text-emerald-700 font-bold">
                              مدفوع: {Number(r.paid_amount ?? r.deposit ?? 0).toLocaleString()} ج.م
                              {Number(r.remaining || 0) > 0 && (
                                <span className="text-rose-600 mr-1.5">• متبقي: {Number(r.remaining).toLocaleString()} ج.م</span>
                              )}
                            </div>
                          </td>
                          <td className="p-3">
                            {(() => {
                              const isReturnedWithRem = r.status === 'returned' && Number(r.remaining || 0) > 0;
                              const statusMap = {
                                booked: { label: 'محجوزة', variant: 'warning' },
                                active: { label: 'تم الاستلام (نشط)', variant: 'info' },
                                returned: { label: 'تم الإرجاع (خالص)', variant: 'success' },
                                sold: { label: 'محولة لبيع', variant: 'purple' },
                                cancelled: { label: 'ملغي', variant: 'danger' },
                              };
                              const badgeInfo = isReturnedWithRem
                                ? { label: 'مرتجع (غير خالص / عليه متبقي)', variant: 'warning' }
                                : (statusMap[r.status] || { label: r.status || '-', variant: 'neutral' });
                              return (
                                <Badge variant={badgeInfo.variant}>
                                  {badgeInfo.label}
                                </Badge>
                              );
                            })()}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}

export default Customers;
