import React, { useState } from 'react';
import { Printer, Download, FileText } from 'lucide-react';
import Modal from './Modal';
import Button from '../ui/Button';
import { printHtml } from '../../utils/print';
import { useToast } from '../../context/ToastContext';

export default function PdfActionModal({ isOpen, onClose, pdfData }) {
  const { toast } = useToast();
  const [saving, setSaving] = useState(false);
  const [printing, setPrinting] = useState(false);

  const html = pdfData?.html || '';
  const title = pdfData?.title || 'تقرير للطباعة';
  const subtitle = pdfData?.subtitle || 'اختر طباعة فورية على الطابعة أو حفظ نسخة PDF على الجهاز';
  const defaultFileName = pdfData?.defaultFileName || 'report.pdf';
  const isLandscape = Boolean(
    pdfData?.orientation === 'landscape'
      || /@page\s*\{[^}]*size:\s*A4\s+landscape/i.test(html)
  );
  const orientation = isLandscape ? 'landscape' : 'portrait';

  const handleDirectPrint = async () => {
    if (!html || !html.trim()) {
      toast.error('لا يوجد محتوى صالح للطباعة');
      return;
    }
    try {
      setPrinting(true);
      await printHtml(html, title, {
        iframeId: 'report-print-frame',
        isA4: true,
        orientation,
      });
      onClose?.();
    } catch (err) {
      toast.error(err?.message || 'تعذر فتح نافذة الطباعة');
    } finally {
      setPrinting(false);
    }
  };

  const handleSavePdf = async () => {
    if (!html || !html.trim()) {
      toast.error('لا يوجد محتوى صالح للحفظ');
      return;
    }
    if (!window.electronAPI?.exportPdf) {
      await handleDirectPrint();
      return;
    }
    try {
      setSaving(true);
      const result = await window.electronAPI.exportPdf({
        html,
        defaultFileName,
        dialogTitle: title,
        pageSize: 'A4',
        preferCSSPageSize: true,
        landscape: isLandscape,
      });
      if (result?.success) {
        toast.success('تم حفظ ملف PDF بنجاح');
        onClose?.();
      } else if (result && !result.canceled && result.error) {
        toast.error(result.error);
      }
    } catch (err) {
      toast.error(err?.message || 'تعذر حفظ ملف PDF');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      isOpen={Boolean(isOpen && pdfData)}
      onClose={onClose}
      title={title}
      subtitle={subtitle}
      maxWidth="max-w-md"
    >
      <div className="space-y-4">
        <div className="flex items-start gap-3 p-3.5 rounded-2xl bg-[#FAF6ED] border border-[#E6DECD]">
          <div className="p-2 rounded-xl bg-white border border-[#E6DECD] text-[#24221F] shrink-0">
            <FileText className="w-5 h-5" />
          </div>
          <div className="text-xs font-bold text-[#4A463F] leading-relaxed">
            التقرير جاهز بالكامل بصيغة A4 ({isLandscape ? 'بالعرض Landscape' : 'بالطول Portrait'}) مع جميع الأصناف والمقاسات والتوتالات النهائية.
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3">
          <Button
            variant="primary"
            icon={Printer}
            isLoading={printing}
            disabled={saving || printing}
            onClick={handleDirectPrint}
            className="w-full py-3 font-black text-sm"
          >
            طباعة فورية على الطابعة
          </Button>

          <Button
            variant="outline"
            icon={Download}
            isLoading={saving}
            disabled={saving || printing}
            onClick={handleSavePdf}
            className="w-full py-3 font-black text-sm border-indigo-200 text-indigo-700 hover:bg-indigo-50"
          >
            حفظ كملف PDF على الجهاز
          </Button>
        </div>
      </div>
    </Modal>
  );
}
