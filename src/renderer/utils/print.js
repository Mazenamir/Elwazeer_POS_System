// src/renderer/utils/print.js
// Rock-solid unblockable printing mechanism for web browsers and Electron

/**
 * Print arbitrary HTML content using an unblockable invisible iframe.
 * Never blocked by browser popup blockers (unlike window.open) and works reliably in Chrome, Opera, and Edge.
 *
 * @param {string} htmlContent - Full HTML document string or an HTML fragment
 * @param {string} title - Window/Document title for the print job
 * @param {object} options - Optional configuration (iframeId, etc.)
 * @returns {Promise<{ success: boolean }>}
 */
export function printHtml(htmlContent, title = 'طباعة', options = {}) {
  return new Promise((resolve, reject) => {
    if (!htmlContent || typeof htmlContent !== 'string' || !htmlContent.trim()) {
      const err = new Error('لا يوجد محتوى صالح للطباعة');
      console.error(err);
      return reject(err);
    }

    const iframeId = options.iframeId || 'report-print-frame';

    // Remove any previously created print iframe
    const existing = document.getElementById(iframeId);
    if (existing && existing.parentNode) {
      existing.parentNode.removeChild(existing);
    }

    const iframe = document.createElement('iframe');
    iframe.id = iframeId;
    iframe.style.position = 'fixed';
    iframe.style.right = '-9999px';
    iframe.style.bottom = '-9999px';
    iframe.style.width = '10px';
    iframe.style.height = '10px';
    iframe.style.border = '0';
    iframe.style.opacity = '0';
    iframe.style.pointerEvents = 'none';
    iframe.setAttribute('aria-hidden', 'true');
    document.body.appendChild(iframe);

    // Extract active styles from document head (Tailwind, fonts, custom rules)
    let parentHeadStyles = '';
    try {
      const styleNodes = document.querySelectorAll('link[rel="stylesheet"], style');
      styleNodes.forEach((node) => {
        parentHeadStyles += node.outerHTML + '\n';
      });
    } catch {}

    const isA4 = options.isA4 === true || options.format === 'A4' || options.format === 'A4-landscape';
    const isLandscape = options.orientation === 'landscape' || options.format === 'A4-landscape';

    const printStyles = isA4
      ? `
      @page {
        size: A4 ${isLandscape ? 'landscape' : 'portrait'};
        margin: 8mm;
      }
      html, body {
        width: 100% !important;
        max-width: 100% !important;
        margin: 0 !important;
        padding: 0 !important;
        background: #ffffff !important;
        color: #000000 !important;
      }
      .no-print {
        display: none !important;
      }
      .overflow-x-auto, .overflow-y-auto, .overflow-auto {
        overflow: visible !important;
      }
      table {
        width: 100% !important;
      }
    `
      : `
      @page {
        size: 80mm auto;
        margin: 0mm;
      }
      html, body {
        width: 72mm !important;
        max-width: 72mm !important;
        margin: 0 auto !important;
        padding: 0 !important;
        box-sizing: border-box !important;
        overflow-x: hidden !important;
      }
      .receipt-card,
      #printable-receipt,
      #printable-return-receipt,
      #printable-rental-receipt,
      #printable-sale-receipt,
      #tailoring-receipt-ticket,
      #alteration-ticket,
      .receipt-wrapper {
        max-width: 72mm !important;
        width: 72mm !important;
        margin: 0 auto !important;
        padding: 0.5mm 1.5mm !important;
        border: none !important;
        box-shadow: none !important;
        box-sizing: border-box !important;
        line-height: 1.18 !important;
      }
      .receipt-card,
      .receipt-card *,
      #printable-receipt,
      #printable-receipt *,
      #printable-return-receipt,
      #printable-return-receipt *,
      #printable-rental-receipt,
      #printable-rental-receipt *,
      #printable-sale-receipt,
      #printable-sale-receipt *,
      #tailoring-receipt-ticket,
      #tailoring-receipt-ticket *,
      #alteration-ticket,
      #alteration-ticket * {
        box-sizing: border-box !important;
        color: #000000 !important;
        -webkit-font-smoothing: none !important;
        -moz-osx-font-smoothing: unset !important;
        text-rendering: geometricPrecision !important;
      }
      .receipt-card p,
      .receipt-card h1,
      .receipt-card h2,
      .receipt-card h3,
      .receipt-card h4 {
        margin-top: 0 !important;
        margin-bottom: 0 !important;
      }
      .receipt-logo {
        max-height: 36px !important;
        max-width: 120px !important;
        width: auto !important;
        height: auto !important;
        object-fit: contain !important;
        margin: 0 auto !important;
        display: block !important;
      }
      .receipt-barcode {
        max-height: 28px !important;
        width: auto !important;
        margin: 0 auto !important;
        display: block !important;
      }
      .receipt-card [class*="border-b"],
      #printable-receipt [class*="border-b"],
      #printable-return-receipt [class*="border-b"],
      #printable-rental-receipt [class*="border-b"],
      #printable-sale-receipt [class*="border-b"],
      #tailoring-receipt-ticket [class*="border-b"],
      #alteration-ticket [class*="border-b"] {
        border-bottom-color: #000000 !important;
        border-bottom-width: 1.5px !important;
      }
      .receipt-card [class*="border-t"],
      #printable-receipt [class*="border-t"],
      #printable-return-receipt [class*="border-t"],
      #printable-rental-receipt [class*="border-t"],
      #printable-sale-receipt [class*="border-t"],
      #tailoring-receipt-ticket [class*="border-t"],
      #alteration-ticket [class*="border-t"] {
        border-top-color: #000000 !important;
        border-top-width: 1.5px !important;
      }
      .receipt-card [class*="border-slate-"],
      .receipt-card [class*="border-gray-"],
      .receipt-card hr,
      #printable-receipt [class*="border-slate-"],
      #printable-receipt [class*="border-gray-"],
      #printable-receipt hr,
      #alteration-ticket [class*="border-slate-"],
      #alteration-ticket [class*="border-gray-"] {
        border-color: #000000 !important;
      }
    `;

    const baseHref = typeof window !== 'undefined' ? window.location.href.split('?')[0].split('#')[0] : '';
    const fullHtml = htmlContent.includes('<html') || htmlContent.includes('<!DOCTYPE')
      ? htmlContent
      : `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="utf-8" />
  ${baseHref ? `<base href="${baseHref}" />` : ''}
  <title>${title}</title>
  <link href="https://fonts.googleapis.com/css2?family=Cairo:wght@400;500;600;700;800;900&display=swap" rel="stylesheet" />
  ${parentHeadStyles}
  <style>
    * {
      box-sizing: border-box;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }
    html, body {
      font-family: 'Cairo', 'Segoe UI', Tahoma, Arial, sans-serif;
      direction: rtl;
      margin: 0;
      padding: 0;
      color: #000000 !important;
      background: #ffffff !important;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }
    img, svg {
      max-width: 100% !important;
      height: auto !important;
      display: block;
      margin-left: auto;
      margin-right: auto;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }
    .no-print, button {
      display: none !important;
    }
    ${printStyles}
    @media print {
      ${printStyles}
      * {
        page-break-inside: avoid !important;
        break-inside: avoid !important;
      }
    }
  </style>
</head>
<body>
  ${htmlContent}
</body>
</html>`;

    try {
      const doc = iframe.contentWindow?.document || iframe.contentDocument;
      if (!doc) {
        throw new Error('تعذر الوصول إلى مستند إطار الطباعة');
      }

      doc.open();
      doc.write(fullHtml);
      doc.close();

      let printed = false;
      const doPrint = () => {
        if (printed) return;
        printed = true;
        try {
          if (iframe.contentWindow) {
            iframe.contentWindow.focus();
            iframe.contentWindow.print();
            resolve({ success: true });
          } else {
            throw new Error('تعذر العثور على نافذة إطار الطباعة');
          }
        } catch (e) {
          console.error('Print iframe execution error:', e);
          reject(e);
        } finally {
          setTimeout(() => {
            if (iframe.parentNode) {
              iframe.parentNode.removeChild(iframe);
            }
          }, 60000);
        }
      };

      const fallbackTimer = setTimeout(doPrint, 2500);

      // Wait for fonts and images
      const readyPromises = [];
      if (doc.fonts && doc.fonts.ready) {
        readyPromises.push(doc.fonts.ready);
      }
      const imgs = Array.from(doc.images || []);
      const pendingImgs = imgs.filter((i) => !i.complete);
      if (pendingImgs.length > 0) {
        readyPromises.push(
          new Promise((res) => {
            let done = 0;
            const onDone = () => {
              done++;
              if (done >= pendingImgs.length) res();
            };
            pendingImgs.forEach((i) => {
              i.onload = onDone;
              i.onerror = onDone;
            });
          })
        );
      }

      if (readyPromises.length > 0) {
        Promise.all(readyPromises)
          .then(() => {
            clearTimeout(fallbackTimer);
            setTimeout(doPrint, 150);
          })
          .catch(() => {});
      }
    } catch (err) {
      console.error('Failed to initialize print via iframe:', err);
      if (iframe.parentNode) {
        iframe.parentNode.removeChild(iframe);
      }
      reject(err);
    }
  });
}

/**
 * Print a DOM element by its ID or DOM element reference (e.g. thermal receipts, tickets).
 *
 * @param {string|HTMLElement} elementOrId - The element or ID of the element to print
 * @param {string} title - Document title for the print job
 * @param {object} options - Optional configuration
 * @returns {Promise<{ success: boolean }>}
 */
export function printElement(elementOrId, title = 'طباعة', options = {}) {
  const el = typeof elementOrId === 'string' ? document.getElementById(elementOrId) : elementOrId;
  if (!el) {
    console.warn(`[printElement] Element not found: ${elementOrId}`);
    return Promise.reject(new Error(`العنصر المراد طباعته غير موجود: ${elementOrId}`));
  }

  // Clone node to safely remove any elements with .no-print
  const clone = el.cloneNode(true);
  const noPrintElements = clone.querySelectorAll('.no-print, button');
  noPrintElements.forEach((btn) => btn.parentNode?.removeChild(btn));

  // Fix image src attributes to use absolute URLs so they resolve properly in the iframe
  const cloneImages = clone.querySelectorAll('img');
  cloneImages.forEach((cloneImg) => {
    const origImg =
      el.querySelector(`img[src="${cloneImg.getAttribute('src')}"]`) ||
      el.querySelector(`img[alt="${cloneImg.getAttribute('alt')}"]`);
    if (origImg && origImg.src) {
      cloneImg.src = origImg.src;
    }
    cloneImg.setAttribute('onerror', "this.style.display='none';");
  });

  const elId = (typeof elementOrId === 'string' ? elementOrId : el?.id || '').toLowerCase();
  
  // Receipts are specifically 80mm thermal receipts or tickets
  const isReceipt =
    options.format === 'receipt' ||
    options.isThermal === true ||
    options.isA4 === false ||
    elId.includes('receipt') ||
    elId.includes('ticket');

  const isA4 = options.format === 'A4' || options.format === 'A4-landscape' || options.isA4 === true || !isReceipt;

  const contentHtml = clone.outerHTML || clone.innerHTML;
  return printHtml(contentHtml, title, { isA4, ...options });
}

/**
 * Helper to print a receipt (from HTML string or element ID)
 */
export function printReceipt(contentOrElementId, title = 'إيصال') {
  if (typeof contentOrElementId === 'string' && document.getElementById(contentOrElementId)) {
    return printElement(contentOrElementId, title);
  }
  if (contentOrElementId instanceof HTMLElement) {
    return printElement(contentOrElementId, title);
  }
  if (typeof contentOrElementId === 'string') {
    return printHtml(contentOrElementId, title);
  }
  // Fallback
  window.print();
  return Promise.resolve({ success: true });
}

export default {
  printHtml,
  printElement,
  printReceipt,
};
