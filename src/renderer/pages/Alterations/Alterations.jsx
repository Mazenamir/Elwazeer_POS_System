import React, { useState, useEffect, useCallback } from 'react';
import {
  Ruler,
  Plus,
  Search,
  RotateCcw,
  CheckCircle2,
  Clock,
  Trash2,
  Calendar,
  User,
  Phone,
  Tag,
  Scissors,
  Edit3,
  Printer,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useBranch } from '../../context/BranchContext';
import { useToast } from '../../context/ToastContext';
import api from '../../services/api/client';
import Button from '../../components/ui/Button';
import Input from '../../components/ui/Input';
import Modal from '../../components/ui/Modal';
import Badge from '../../components/ui/Badge';
import { printElement } from '../../utils/print';
import { Card, CardHeader } from '../../components/ui/Card';

const STATUS_MAP = {
  pending: { label: 'تحت التنفيذ', variant: 'warning' },
  in_progress: { label: 'جاري العمل', variant: 'info' },
  ready: { label: 'جاهز للاستلام', variant: 'purple' },
  completed: { label: 'جاهز للاستلام', variant: 'purple' },
  delivered: { label: 'تم التسليم', variant: 'success' },
};

export function Alterations() {
  const { user, isAdmin, hasPermission } = useAuth();
  const { activeBranchId, branches } = useBranch();
  const toast = useToast();

  const [alterations, setAlterations] = useState([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');

  // Create Modal
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [customerName, setCustomerName] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [description, setDescription] = useState('');
  const [dueDate, setDueDate] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() + 2);
    return d.toISOString().split('T')[0];
  });
  const [orderId, setOrderId] = useState('');
  const [matchedInvoice, setMatchedInvoice] = useState(null);
  const [invoiceLookupLoading, setInvoiceLookupLoading] = useState(false);
  const [invoiceLookupError, setInvoiceLookupError] = useState('');
  const [selectedOrderItemId, setSelectedOrderItemId] = useState('');

  // Update Status Modal
  const [showStatusModal, setShowStatusModal] = useState(false);
  const [selectedAlteration, setSelectedAlteration] = useState(null);
  const [newStatus, setNewStatus] = useState('ready');

  // Ticket Print Modal
  const [showTicketModal, setShowTicketModal] = useState(false);
  const [selectedTicketAlt, setSelectedTicketAlt] = useState(null);

  // Load Alterations
  const fetchAlterations = useCallback(async (silent = false) => {
    try {
      if (!silent) setLoading(true);
      const query = new URLSearchParams();
      if (activeBranchId && activeBranchId !== 'all') query.append('branch_id', activeBranchId);
      if (statusFilter !== 'all') query.append('status', statusFilter);
      if (search.trim()) query.append('search', search.trim());

      const data = await api.get(`/alterations?${query.toString()}`);
      setAlterations(Array.isArray(data) ? data : (data?.alterations || data?.data || data?.items || []));
    } catch (err) {
      console.error('Failed to load alterations:', err);
    } finally {
      if (!silent) setLoading(false);
    }
  }, [activeBranchId, statusFilter, search]);

  useEffect(() => {
    fetchAlterations();
    const handleSyncCompleted = () => {
      fetchAlterations(true);
    };
    window.addEventListener('elwazeer:sync-completed', handleSyncCompleted);
    return () => window.removeEventListener('elwazeer:sync-completed', handleSyncCompleted);
  }, [fetchAlterations]);

  // Live branch invoice lookup for Alteration modal
  const effectiveModalBranchId = (activeBranchId && activeBranchId !== 'all')
    ? Number(activeBranchId)
    : (Number(user?.branch_id) || branches[0]?.id || 1);

  useEffect(() => {
    if (!showCreateModal) return;
    const cleanInv = String(orderId || '').trim().replace(/^#/, '');
    if (!cleanInv) {
      setMatchedInvoice(null);
      setInvoiceLookupError('');
      setInvoiceLookupLoading(false);
      setSelectedOrderItemId('');
      return;
    }

    let cancelled = false;
    setInvoiceLookupLoading(true);
    setInvoiceLookupError('');
    const timer = setTimeout(async () => {
      try {
        const res = await api.get(`/orders/by-invoice/${encodeURIComponent(cleanInv)}?branch_id=${effectiveModalBranchId}`);
        if (cancelled) return;
        setMatchedInvoice(res || null);
        const items = Array.isArray(res?.items) ? res.items : [];
        setSelectedOrderItemId(items.length > 0 ? String(items[0].id) : '');
        setInvoiceLookupError('');
      } catch (err) {
        if (cancelled) return;
        setMatchedInvoice(null);
        setSelectedOrderItemId('');
        setInvoiceLookupError(err?.data?.error || err?.message || `لا توجد فاتورة برقم #${cleanInv} في هذا الفرع`);
      } finally {
        if (!cancelled) setInvoiceLookupLoading(false);
      }
    }, 300);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [orderId, showCreateModal, effectiveModalBranchId]);

  // Create Alteration
  const handleCreateSubmit = async (e) => {
    e.preventDefault();
    if (!description.trim()) {
      toast.error('الرجاء إدخال تفاصيل التعديل المطلوب');
      return;
    }

    const cleanInv = String(orderId || '').trim().replace(/^#/, '');
    if (cleanInv && invoiceLookupLoading) {
      toast.info('جاري التحقق من الفاتورة...');
      return;
    }
    if (cleanInv && invoiceLookupError) {
      toast.error(invoiceLookupError);
      return;
    }

    const selectedItem = matchedInvoice?.items?.find((it) => String(it.id) === String(selectedOrderItemId))
      || matchedInvoice?.items?.[0]
      || null;

    setSubmitting(true);
    try {
      const payload = {
        branch_id: effectiveModalBranchId,
        description: description.trim(),
        due_date: dueDate,
        invoice_number: cleanInv || null,
        order_id: matchedInvoice?.id || (cleanInv ? cleanInv : null),
        order_item_id: selectedItem?.id || null,
        inventory_id: selectedItem?.inventory_id || null,
        product_size: selectedItem?.size || selectedItem?.size_cut || null,
        customer_id: matchedInvoice?.customer_id || null,
      };

      await api.post('/alterations', payload);
      toast.success('تم تسجيل طلب التعديل بنجاح! 📐');
      setShowCreateModal(false);

      setDescription('');
      setOrderId('');
      setMatchedInvoice(null);
      setSelectedOrderItemId('');
      setInvoiceLookupError('');
      fetchAlterations();
    } catch (err) {
      toast.error(err?.data?.error || err?.message || 'فشل تسجيل التعديل');
    } finally {
      setSubmitting(false);
    }
  };

  // Update Status
  const handleStatusUpdate = async (e) => {
    e.preventDefault();
    if (!selectedAlteration) return;

    try {
      await api.patch(`/alterations/${selectedAlteration.id}`, {
        status: newStatus,
      });
      toast.success('تم تحديث حالة التعديل بنجاح! ✅');
      setShowStatusModal(false);
      fetchAlterations();
    } catch (err) {
      toast.error(err.message || 'فشل تحديث الحالة');
    }
  };

  // Delete
  const handleDelete = async (id) => {
    if (!confirm('هل تريد حذف هذا التعديل؟')) return;
    try {
      await api.delete(`/alterations/${id}`);
      toast.success('تم حذف طلب التعديل');
      fetchAlterations();
    } catch (err) {
      toast.error(err.message || 'فشل حذف التعديل');
    }
  };

  return (
    <div className="space-y-6 max-w-[1600px] mx-auto select-none" style={{ direction: 'rtl' }}>
      {/* Header & Quick Action */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-black text-slate-900 tracking-tight">
            التعديلات والضبط 📐
          </h1>
          <p className="text-sm font-semibold text-slate-500 mt-1">
            متابعة أوامر تقصير وتضييق وتعديل البدل والجاكيت والبنطلون وتجهيز الحجوزات
          </p>
        </div>
        {(isAdmin || hasPermission('alterations.create')) && (
          <Button
            variant="primary"
            size="lg"
            icon={Plus}
            onClick={() => setShowCreateModal(true)}
            className="!bg-[#151515] hover:!bg-[#24221F] text-white shadow-sm"
          >
            طلب تعديل جديد
          </Button>
        )}
      </div>

      {/* Main Table Card */}
      <Card>
        <CardHeader
          title="سجل التعديلات"
          subtitle="الأوامر الحالية وقيد التنفيذ والتسليم"
          action={
            <div className="flex flex-wrap items-center gap-2.5">
              <div className="relative w-64">
                <Search className="w-4 h-4 absolute right-3 top-1/2 -translate-y-1/2 text-[#777266]" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="ابحث بالعميل، القطعة، الفاتورة..."
                  className="w-full bg-[#FFFDF9] border border-[#E6DECD] rounded-xl pr-9 pl-3 py-1.5 text-xs font-bold outline-none focus:border-[#151515] text-[#24221F]"
                />
              </div>

              <select
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                className="bg-[#FFFDF9] border border-[#E6DECD] rounded-xl px-3 py-1.5 text-xs font-bold outline-none focus:border-[#151515] text-[#24221F] cursor-pointer"
              >
                <option value="all">كل الحالات</option>
                <option value="pending">تحت التنفيذ</option>
                <option value="ready">جاهز للاستلام</option>
                <option value="delivered">تم التسليم</option>
              </select>

              <Button variant="outline" size="sm" onClick={fetchAlterations} icon={RotateCcw}>
                تحديث
              </Button>
            </div>
          }
        />

        {loading ? (
          <div className="py-20 text-center text-slate-400 font-bold text-sm">
            جاري تحميل طلبات التعديل...
          </div>
        ) : alterations.length === 0 ? (
          <div className="py-20 text-center text-slate-400 font-bold text-sm">
            لا توجد طلبات تعديل مسجلة
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-right text-sm">
              <thead>
                <tr className="bg-[#151515] text-white text-xs font-bold">
                  <th className="py-3 px-3 rounded-r-xl">رقم التعديل</th>
                  <th className="py-3 px-2">العميل / الفاتورة</th>
                  <th className="py-3 px-2">القطعة</th>
                  <th className="py-3 px-2">تفاصيل التعديل</th>
                  <th className="py-3 px-2">موعد التسليم</th>
                  <th className="py-3 px-2">الحالة</th>
                  <th className="py-3 px-3 rounded-l-xl">إجراءات</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E6DECD]/60 font-medium">
                {alterations.map((alt) => {
                  const statusInfo = STATUS_MAP[alt.status] || {
                    label: alt.status,
                    variant: 'neutral',
                  };

                  return (
                    <tr key={alt.id} className="hover:bg-[#FAF6ED]/70 transition-colors">
                      <td className="py-3.5 pr-2 font-bold text-slate-900 font-mono">
                        #{alt.id}
                      </td>
                      <td className="py-3.5">
                        <div className="font-bold text-slate-900">
                          {alt.customer_name || 'عميل نقدي'}
                        </div>
                        {(alt.branch_invoice_number || alt.order_id) && (
                          <div className="text-xs text-slate-500 font-mono">
                            فاتورة: #{alt.branch_invoice_number || alt.order_id}
                          </div>
                        )}
                      </td>
                      <td className="py-3.5">
                        <div className="font-bold text-slate-800">
                          {alt.product_name || 'قطعة من الفاتورة'}
                        </div>
                        <div className="flex items-center gap-1.5 text-[11px] text-slate-500 font-bold mt-0.5">
                          {alt.product_color && (
                            <span className="px-1.5 py-0.5 rounded bg-slate-100">
                              {alt.product_color}
                            </span>
                          )}
                          {alt.product_size && (
                            <span className="px-1.5 py-0.5 rounded bg-slate-100">
                              {alt.product_size}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-3.5 text-xs text-slate-700 max-w-sm font-bold">
                        {alt.description}
                      </td>
                      <td className="py-3.5 text-xs font-bold text-indigo-600" dir="ltr">
                        {alt.due_date ? new Date(alt.due_date).toLocaleDateString('ar-EG') : '-'}
                      </td>
                      <td className="py-3.5">
                        <Badge variant={statusInfo.variant} dot>
                          {statusInfo.label}
                        </Badge>
                      </td>
                      <td className="py-3.5 pl-2">
                        <div className="flex items-center gap-2">
                          <button
                            onClick={() => {
                              setSelectedTicketAlt(alt);
                              setShowTicketModal(true);
                            }}
                            className="p-1.5 text-slate-500 hover:text-emerald-600 hover:bg-emerald-50 rounded-lg transition-colors"
                            title="طباعة التيكت"
                          >
                            <Printer className="w-4 h-4" />
                          </button>
                          {(isAdmin || hasPermission('alterations.edit')) && (
                            <button
                              onClick={() => {
                                setSelectedAlteration(alt);
                                setNewStatus(alt.status || 'ready');
                                setShowStatusModal(true);
                              }}
                              className="p-1.5 text-slate-500 hover:text-indigo-600 hover:bg-indigo-50 rounded-lg transition-colors"
                              title="تغيير الحالة"
                            >
                              <Edit3 className="w-4 h-4" />
                            </button>
                          )}
                          {(isAdmin || hasPermission('alterations.delete')) && ['pending', 'in_progress'].includes(alt.status) && (
                            <button
                              onClick={() => handleDelete(alt.id)}
                              className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition-colors"
                              title="حذف"
                            >
                              <Trash2 className="w-4 h-4" />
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
      </Card>

      {/* CREATE ALTERATION MODAL */}
      <Modal
        isOpen={showCreateModal}
        onClose={() => setShowCreateModal(false)}
        title="طلب تعديل جديد 📐"
        subtitle="تسجيل تفاصيل التعديل وموعد التسليم"
        maxWidth="max-w-xl"
      >
        <form onSubmit={handleCreateSubmit} className="space-y-4">
          <div className="space-y-2">
            <Input
              label="رقم فاتورة الفرع المرتبطة (اختياري)"
              type="text"
              inputMode="numeric"
              value={orderId}
              onChange={(e) => setOrderId(e.target.value)}
              placeholder="مثال: 10"
            />
            {invoiceLookupLoading && (
              <div className="text-xs font-bold text-slate-500 px-1">جاري البحث عن الفاتورة بالفرع...</div>
            )}
            {!invoiceLookupLoading && invoiceLookupError && (
              <div className="p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-xs font-bold text-rose-700">
                {invoiceLookupError}
              </div>
            )}
            {!invoiceLookupLoading && matchedInvoice && (
              <div className="p-3 rounded-xl bg-[#FAF6ED] border border-[#E6DECD] space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-bold text-slate-900">
                  <span>
                    فاتورة #{matchedInvoice.branch_invoice_number || matchedInvoice.id} — العميل: {matchedInvoice.customer_name || 'عميل نقدي'}
                  </span>
                  {matchedInvoice.customer_phone && (
                    <span dir="ltr" className="font-mono text-slate-700">{matchedInvoice.customer_phone}</span>
                  )}
                </div>
                {Array.isArray(matchedInvoice.items) && matchedInvoice.items.length > 0 && (
                  <div className="space-y-1.5">
                    <label className="block text-[11px] font-black text-slate-700">
                      اختر القطعة المطلوب تعديلها من الفاتورة:
                    </label>
                    <div className="space-y-1 max-h-40 overflow-y-auto">
                      {matchedInvoice.items.map((item) => {
                        const isSelected = String(selectedOrderItemId) === String(item.id);
                        return (
                          <label
                            key={item.id}
                            className={`flex items-center justify-between gap-2 p-2 rounded-lg border text-xs font-bold cursor-pointer transition-colors ${
                              isSelected ? 'bg-white border-[#151515] text-black' : 'bg-white/60 border-[#E6DECD] text-slate-700'
                            }`}
                          >
                            <div className="flex items-center gap-2">
                              <input
                                type="radio"
                                name="alteration_order_item"
                                value={item.id}
                                checked={isSelected}
                                onChange={() => setSelectedOrderItemId(String(item.id))}
                              />
                              <span>{item.name || item.product_name || `صنف #${item.inventory_id}`}</span>
                            </div>
                            <span className="text-[11px] text-slate-600 font-mono">
                              {[item.color, item.size || item.size_cut].filter(Boolean).join(' / ') || ''} × {item.quantity}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-bold text-slate-700">تفاصيل التعديل المطلوب *</label>
            <textarea
              rows={3}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="مثال: تقصير البنطلون 2 سم وتضييق الجاكيت من الظهر، رفع أكمام البدلة..."
              className="w-full bg-[#FFFDF9] border border-[#E6DECD] rounded-xl p-3 text-xs font-bold outline-none focus:border-[#151515] text-[#24221F]"
              required
            />
          </div>

          <Input
            label="موعد التسليم المتوقع *"
            type="date"
            icon={Calendar}
            value={dueDate}
            onChange={(e) => setDueDate(e.target.value)}
            required
          />

          <div className="flex items-center gap-3 pt-3 border-t border-slate-100">
            <Button
              type="submit"
              variant="primary"
              size="lg"
              isLoading={submitting}
              className="flex-1 !bg-[#151515] hover:!bg-[#24221F] text-white font-black text-base shadow-sm"
            >
              حفظ أمر التعديل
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

      {/* UPDATE STATUS MODAL */}
      <Modal
        isOpen={showStatusModal}
        onClose={() => setShowStatusModal(false)}
        title="تحديث حالة التعديل 🔄"
        subtitle={`التعديل #${selectedAlteration?.id || ''}`}
        maxWidth="max-w-md"
      >
        <form onSubmit={handleStatusUpdate} className="space-y-4">
          <div className="space-y-1.5">
            <label className="text-xs font-bold text-slate-700">اختر الحالة الجديدة</label>
            <select
              value={newStatus}
              onChange={(e) => setNewStatus(e.target.value)}
              className="w-full bg-[#FFFDF9] border border-[#E6DECD] rounded-xl p-3 text-xs font-bold outline-none focus:border-[#151515] text-[#24221F]"
            >
              <option value="pending">تحت التنفيذ</option>
              <option value="in_progress">جاري العمل</option>
              <option value="ready">جاهز للاستلام</option>
              <option value="delivered">تم التسليم</option>
            </select>
          </div>

          <div className="flex items-center gap-3 pt-3 border-t border-slate-100">
            <Button
              type="submit"
              variant="primary"
              size="lg"
              className="flex-1 !bg-[#151515] hover:!bg-[#24221F] text-white font-black shadow-sm"
            >
              حفظ الحالة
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

      {/* TICKET PRINT MODAL */}
      <Modal
        isOpen={showTicketModal}
        onClose={() => setShowTicketModal(false)}
        title="تيكت طلب تعديل 🖨️"
        subtitle="معاينة وطباعة تيكت التعديل الحراري (80mm)"
        maxWidth="max-w-md"
      >
        {selectedTicketAlt && (
          <div className="space-y-4">
            <div
              id="alteration-ticket"
              className="bg-white p-5 rounded-2xl border-2 border-black text-black text-xs leading-relaxed space-y-3 font-mono shadow-sm mx-auto"
              style={{ direction: 'rtl', maxWidth: '80mm', color: '#000000' }}
            >
              <div className="text-center pb-2 border-b-2 border-black space-y-1">
                <h1 className="text-base font-black text-black">
                  {branches.find((b) => b.id?.toString() === selectedTicketAlt.branch_id?.toString())?.name ||
                   branches.find((b) => b.id?.toString() === activeBranchId?.toString())?.name ||
                   'Bebyoon Center'}
                </h1>
                {(() => {
                  const ticketBranch = branches.find((b) => b.id?.toString() === selectedTicketAlt.branch_id?.toString())
                    || branches.find((b) => b.id?.toString() === activeBranchId?.toString());
                  return ticketBranch?.phone ? (
                    <p className="text-xs font-black text-black" style={{ color: '#000000', fontWeight: 900 }}>
                      <span>للتواصل: </span>
                      <span dir="ltr" className="inline-block font-mono font-black">{ticketBranch.phone}</span>
                    </p>
                  ) : null;
                })()}
                <p className="text-xs font-black text-black">تيكت طلب تعديل</p>
                <div className="text-xs font-black text-black">
                  كود التعديل: #{selectedTicketAlt.id}
                </div>
              </div>

              <div className="space-y-1 text-xs font-bold text-black border-b border-black pb-2">
                {(selectedTicketAlt.branch_invoice_number || selectedTicketAlt.order_id) && (
                  <p>
                    <span className="font-black">رقم الفاتورة:</span> #{selectedTicketAlt.branch_invoice_number || selectedTicketAlt.order_id}
                  </p>
                )}
                <p>
                  <span className="font-black">اسم العميل:</span> {selectedTicketAlt.customer_name || 'عميل نقدي'}
                </p>
                {selectedTicketAlt.customer_phone && (
                  <p>
                    <span className="font-black">هاتف العميل:</span>{' '}
                    <span dir="ltr" className="inline-block font-mono font-black">{selectedTicketAlt.customer_phone}</span>
                  </p>
                )}
                <p>
                  <span className="font-black">القطعة:</span> {selectedTicketAlt.product_name || 'قطعة من الفاتورة'}
                  {selectedTicketAlt.product_color ? ` (${selectedTicketAlt.product_color})` : ''}
                  {selectedTicketAlt.product_size ? ` - مقاس ${selectedTicketAlt.product_size}` : ''}
                </p>
              </div>

              <div className="pt-1 text-right">
                <p className="text-sm font-black underline mb-1 text-black">المطلوب:</p>
                <p className="text-xs font-black text-black whitespace-pre-wrap leading-relaxed p-2 bg-white rounded-lg border border-black">
                  {selectedTicketAlt.description}
                </p>
              </div>

              <div className="pt-2 border-t border-dashed border-black text-center">
                <p className="text-[11px] font-black text-black">تاريخ الاستلام (المتوقع):</p>
                <p className="text-sm font-black text-black mt-0.5">
                  {selectedTicketAlt.due_date ? new Date(selectedTicketAlt.due_date).toLocaleDateString('ar-EG') : 'غير محدد'}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-3">
              <Button
                variant="primary"
                size="lg"
                icon={Printer}
                onClick={() => printElement('alteration-ticket', `تيكت تعديل #${selectedTicketAlt.id}`)}
                className="flex-1 !bg-[#151515] hover:!bg-[#24221F] text-white font-black shadow-sm"
              >
                طباعة التيكت
              </Button>
              <Button
                variant="outline"
                size="lg"
                onClick={() => setShowTicketModal(false)}
              >
                إغلاق
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}

export default Alterations;
