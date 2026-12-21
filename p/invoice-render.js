/**
 * Zoona proforma invoice, drawn on a canvas.
 *
 * The invoice has to work everywhere the store runs: a normal browser, the Android
 * WebView inside the Flutter app, and the checkout success screen. A canvas keeps the
 * text sharp, needs no HTML-to-image library, and gives one image that is both the
 * downloadable PDF and the full-screen picture a customer can screenshot.
 *
 * Usage:
 *   ZoonaInvoice.open(order)            // action sheet: صورة / PDF
 *   ZoonaInvoice.showImage(order)       // full-screen image viewer
 *   ZoonaInvoice.downloadPdf(order)     // direct download, no page is opened
 *   ZoonaInvoice.renderInto(el, order)  // inline image (p/invoice.html)
 */
(function (global) {
  'use strict';

  const SUPPORT = { phone: '0110269224', email: 'info@zoonasd.com', site: 'zoonasd.com' };
  const STATUS_LABELS = {
    new: 'جديد',
    processing: 'قيد المعالجة',
    shipped: 'تم الشحن',
    delivered: 'تم التسليم',
    completed: 'مكتمل',
    confirmed: 'مؤكد',
    cancelled: 'ملغي'
  };

  const W = 820;
  const PAD = 28;
  const INK = '#16202a';
  const MUTED = '#6b7c8c';
  const RED = '#d60000';
  const LINE = '#e3e8ee';
  const GREEN = '#1f7a3f';
  const FONT_STACK = "Tajawal, Cairo, 'IBM Plex Sans Arabic', 'Segoe UI', sans-serif";

  const font = (size, weight) => `${weight || 400} ${size}px ${FONT_STACK}`;
  const money = (value) => `${(Number(value) || 0).toLocaleString('en-US')} SDG`;
  const num = (value) => (Number(value) || 0).toLocaleString('en-US');

  function formatDate(value) {
    const date = value ? new Date(value) : new Date();
    if (Number.isNaN(date.getTime())) return '';
    const day = String(date.getDate()).padStart(2, '0');
    const month = String(date.getMonth() + 1).padStart(2, '0');
    return `${day}/${month}/${date.getFullYear()}`;
  }

  function paymentLabel(value) {
    const text = String(value || '');
    return /prepaid|مقدم/i.test(text) ? 'دفع مقدم' : 'الدفع عند الاستلام';
  }

  // Accepts both the API row and the checkout form payload.
  function normalize(order) {
    const source = order || {};
    const products = (Array.isArray(source.products) ? source.products : []).map((item) => ({
      name: String(item.product_name || item.name || ''),
      quantity: Number(item.quantity) || 0,
      price: Number(item.price) || 0,
      warehouse: String(item.warehouse || '')
    }));
    // Also accepts an already normalized object, so callers can pass it along safely.
    return {
      id: String(source.order_id || source.orderId || source.id || ''),
      name: String(source.name || ''),
      phone: String(source.phone || ''),
      city: String(source.city || ''),
      address: String(source.address || ''),
      payment: source.payment || paymentLabel(source.payment_type || source.paymentType),
      status: String(source.status || 'new'),
      createdAt: source.created_at || source.createdAt || new Date().toISOString(),
      shipping: Number(source.shipping_cost ?? source.shippingCost ?? source.shipping) || 0,
      total: Number(source.total_amount ?? source.total) || 0,
      discount: Number(source.discount_amount ?? source.discountAmount ?? source.discount) || 0,
      coupon: String(source.coupon_code || source.couponCode || source.coupon || ''),
      products
    };
  }

  function wrapText(ctx, text, maxWidth, maxLines) {
    const words = String(text || '').split(/\s+/).filter(Boolean);
    if (words.length === 0) return [''];
    const lines = [];
    let current = '';
    for (let i = 0; i < words.length; i += 1) {
      const candidate = current ? `${current} ${words[i]}` : words[i];
      if (ctx.measureText(candidate).width <= maxWidth || !current) {
        current = candidate;
      } else {
        lines.push(current);
        current = words[i];
      }
    }
    if (current) lines.push(current);
    if (maxLines && lines.length > maxLines) {
      const kept = lines.slice(0, maxLines);
      let last = kept[maxLines - 1];
      while (last.length > 1 && ctx.measureText(`${last}…`).width > maxWidth) {
        last = last.slice(0, -1);
      }
      kept[maxLines - 1] = `${last}…`;
      return kept;
    }
    return lines;
  }

  function roundRect(ctx, x, y, w, h, r) {
    if (typeof ctx.roundRect === 'function') {
      ctx.beginPath();
      ctx.roundRect(x, y, w, h, r);
      return;
    }
    const radius = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius);
    ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius);
    ctx.closePath();
  }

  function loadImage(src) {
    return new Promise((resolve) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => resolve(null);
      image.src = src;
    });
  }

  async function drawA4Sheet(order, scale) {
    const data = normalize(order);
    if (document.fonts && document.fonts.ready) {
      await document.fonts.ready.catch(() => {});
    }
    const logo = await loadImage('/assets/splash-logo.png');

    const pageHeight = Math.round((W * 297) / 210);
    const maxHeight = Math.max(pageHeight + 200, 760 + data.products.length * 96);
    const scratch = document.createElement('canvas');
    scratch.width = Math.round(W * scale);
    scratch.height = Math.round(maxHeight * scale);
    const ctx = scratch.getContext('2d');
    ctx.scale(scale, scale);
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, maxHeight);

    let y = 0;

    // ── header ────────────────────────────────────────────────────────────
    const headerH = 124;
    const logoSize = 56;
    const logoX = W - PAD - logoSize;
    if (logo) {
      ctx.save();
      roundRect(ctx, logoX, 24, logoSize, logoSize, 14);
      ctx.clip();
      ctx.drawImage(logo, logoX, 24, logoSize, logoSize);
      ctx.restore();
    } else {
      ctx.fillStyle = RED;
      roundRect(ctx, logoX, 24, logoSize, logoSize, 14);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.font = font(26, 900);
      ctx.textAlign = 'center';
      ctx.fillText('Z', logoX + logoSize / 2, 24 + logoSize / 2 + 9);
    }

    ctx.textAlign = 'right';
    ctx.fillStyle = RED;
    ctx.font = font(26, 900);
    ctx.fillText('ZOONA', logoX - 14, 52);
    ctx.fillStyle = MUTED;
    ctx.font = font(12, 400);
    ctx.fillText('متجر زونا · جمهورية السودان', logoX - 14, 74);

    ctx.textAlign = 'left';
    ctx.fillStyle = RED;
    ctx.font = font(18, 900);
    ctx.fillText('فاتورة مبدئية', PAD, 44);
    ctx.fillStyle = MUTED;
    ctx.font = font(10, 400);
    ctx.fillText('P R O F O R M A   I N V O I C E', PAD, 60);

    const docRight = PAD + 300;
    ctx.font = font(12, 400);
    ctx.fillStyle = MUTED;
    ctx.textAlign = 'left';
    ctx.fillText('رقم الطلب', PAD, 86);
    ctx.fillText('التاريخ', PAD, 106);
    ctx.fillStyle = INK;
    ctx.font = font(12, 700);
    ctx.textAlign = 'right';
    ctx.fillText(data.id, docRight, 86);
    ctx.fillText(formatDate(data.createdAt), docRight, 106);

    y = headerH;
    ctx.fillStyle = RED;
    ctx.fillRect(0, y, W, 3);
    y += 3 + 20;

    // ── customer and order blocks ─────────────────────────────────────────
    const boxGap = 14;
    const boxW = (W - PAD * 2 - boxGap) / 2;
    const rightBoxX = W - PAD - boxW;
    const leftBoxX = PAD;

    const customerRows = [
      { label: 'الاسم', value: data.name || '—' },
      { label: 'الهاتف', value: data.phone || '—' },
      { label: 'المدينة', value: data.city || '—' },
      { label: 'العنوان', value: data.address || '—' }
    ];
    const orderRows = [
      { label: 'الحالة', value: STATUS_LABELS[data.status] || data.status },
      { label: 'الدفع', value: data.payment },
      { label: 'الأصناف', value: String(data.products.length) },
      { label: 'العملة', value: 'جنيه سوداني (SDG)' }
    ];

    const innerPad = 14;
    const labelW = 66;
    const lineH = 19;

    function layoutRows(rows, boxWidth) {
      ctx.font = font(12.5, 700);
      return rows.map((row) => ({
        label: row.label,
        lines: wrapText(ctx, row.value, boxWidth - innerPad * 2 - labelW, 2)
      }));
    }

    function boxHeight(rows) {
      return innerPad + 20 + rows.reduce((sum, row) => sum + row.lines.length * lineH + 4, 0) + innerPad - 4;
    }

    const customerLayout = layoutRows(customerRows, boxW);
    const orderLayout = layoutRows(orderRows, boxW);
    const boxH = Math.max(boxHeight(customerLayout), boxHeight(orderLayout));

    function drawBox(x, title, rows) {
      ctx.fillStyle = '#fafbfc';
      roundRect(ctx, x, y, boxW, boxH, 14);
      ctx.fill();
      ctx.strokeStyle = LINE;
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.textAlign = 'right';
      ctx.fillStyle = RED;
      ctx.font = font(12, 900);
      ctx.fillText(title, x + boxW - innerPad, y + innerPad + 11);

      let rowY = y + innerPad + 20 + 11;
      rows.forEach((row) => {
        ctx.fillStyle = MUTED;
        ctx.font = font(12, 400);
        ctx.textAlign = 'right';
        ctx.fillText(row.label, x + boxW - innerPad, rowY);
        ctx.fillStyle = INK;
        ctx.font = font(12.5, 700);
        ctx.textAlign = 'right';
        row.lines.forEach((line, index) => {
          ctx.fillText(line, x + boxW - innerPad - labelW, rowY + index * lineH);
        });
        rowY += row.lines.length * lineH + 4;
      });
    }

    drawBox(rightBoxX, 'فاتورة إلى', customerLayout);
    drawBox(leftBoxX, 'تفاصيل الطلب', orderLayout);
    y += boxH + 18;

    // ── items table ───────────────────────────────────────────────────────
    const tableX = PAD;
    const tableW = W - PAD * 2;
    const tableRight = tableX + tableW;
    const colIndex = 34;
    const colQty = 62;
    const colUnit = 108;
    const colTotal = 108;
    const colProduct = tableW - colIndex - colQty - colUnit - colTotal;

    const xIndex = tableRight;
    const xProduct = tableRight - colIndex;
    const xQty = xProduct - colProduct;
    const xUnit = xQty - colQty;
    const xTotal = xUnit - colUnit;

    ctx.fillStyle = '#f4f6f9';
    roundRect(ctx, tableX, y, tableW, 34, 10);
    ctx.fill();
    ctx.fillStyle = '#455a64';
    ctx.font = font(11.5, 800);
    ctx.textAlign = 'right';
    ctx.fillText('#', xIndex - 8, y + 22);
    ctx.fillText('المنتج', xProduct - 8, y + 22);
    ctx.fillText('الكمية', xQty - 8, y + 22);
    ctx.fillText('سعر الوحدة', xUnit - 8, y + 22);
    ctx.fillText('الإجمالي', xTotal - 8, y + 22);
    y += 34;

    if (data.products.length === 0) {
      ctx.fillStyle = MUTED;
      ctx.font = font(12.5, 400);
      ctx.textAlign = 'center';
      ctx.fillText('لا توجد منتجات مسجلة على هذا الطلب', tableX + tableW / 2, y + 26);
      y += 46;
    }

    data.products.forEach((item, index) => {
      ctx.font = font(12.5, 700);
      const nameLines = wrapText(ctx, item.name, colProduct - 16, 3);
      const rowH = Math.max(38, nameLines.length * 17 + (item.warehouse ? 18 : 0) + 14);

      ctx.fillStyle = MUTED;
      ctx.font = font(12, 400);
      ctx.textAlign = 'right';
      ctx.fillText(String(index + 1), xIndex - 8, y + 22);

      ctx.fillStyle = INK;
      ctx.font = font(12.5, 700);
      ctx.textAlign = 'right';
      nameLines.forEach((line, lineIndex) => {
        ctx.fillText(line, xProduct - 8, y + 20 + lineIndex * 17);
      });
      if (item.warehouse) {
        ctx.fillStyle = MUTED;
        ctx.font = font(11, 400);
        ctx.fillText(`مستودع ${item.warehouse}`, xProduct - 8, y + 20 + nameLines.length * 17 + 2);
      }

      ctx.fillStyle = INK;
      ctx.font = font(12.5, 700);
      ctx.textAlign = 'right';
      ctx.fillText(num(item.quantity), xQty - 8, y + 22);
      ctx.fillText(money(item.price), xUnit - 8, y + 22);
      ctx.fillText(money(item.price * item.quantity), xTotal - 8, y + 22);

      y += rowH;
      ctx.strokeStyle = LINE;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(tableX, y - 0.5);
      ctx.lineTo(tableRight, y - 0.5);
      ctx.stroke();
    });

    y += 18;

    // ── totals ────────────────────────────────────────────────────────────
    const itemsTotal = data.products.reduce((sum, item) => sum + item.price * item.quantity, 0);
    const totalsW = 340;
    const totalsX = tableX;
    const totalsRight = totalsX + totalsW;
    const totalRows = [
      { label: 'إجمالي المنتجات', value: money(itemsTotal) },
      { label: 'الشحن والتوصيل', value: money(data.shipping) }
    ];
    if (data.discount > 0) {
      totalRows.push({ label: data.coupon ? `الخصم (${data.coupon})` : 'الخصم', value: `- ${money(data.discount)}`, green: true });
    }

    const totalsH = 20 + totalRows.length * 22 + 34 + 16;
    ctx.fillStyle = '#fafbfc';
    roundRect(ctx, totalsX, y, totalsW, totalsH, 14);
    ctx.fill();
    ctx.strokeStyle = LINE;
    ctx.stroke();

    let rowY = y + 24;
    totalRows.forEach((row) => {
      ctx.fillStyle = MUTED;
      ctx.font = font(12.5, 400);
      ctx.textAlign = 'right';
      ctx.fillText(row.label, totalsRight - 16, rowY);
      ctx.fillStyle = row.green ? GREEN : INK;
      ctx.font = font(12.5, 700);
      ctx.textAlign = 'left';
      ctx.fillText(row.value, totalsX + 16, rowY);
      rowY += 22;
    });

    rowY += 6;
    ctx.strokeStyle = LINE;
    ctx.beginPath();
    ctx.moveTo(totalsX + 16, rowY - 14);
    ctx.lineTo(totalsRight - 16, rowY - 14);
    ctx.stroke();

    ctx.fillStyle = INK;
    ctx.font = font(15, 900);
    ctx.textAlign = 'right';
    ctx.fillText('المجموع المستحق', totalsRight - 16, rowY + 6);
    ctx.fillStyle = RED;
    ctx.font = font(17, 900);
    ctx.textAlign = 'left';
    ctx.fillText(money(data.total), totalsX + 16, rowY + 6);

    y += totalsH + 18;

    // ── notes ─────────────────────────────────────────────────────────────
    const noteText = 'ملاحظة: هذه فاتورة مبدئية صادرة تلقائياً عند تسجيل الطلب، وتُستخدم لمراجعة الأصناف والمبالغ، وليست إيصال دفع. '
      + `يتم التحصيل ${data.payment === 'دفع مقدم' ? 'مقدماً' : 'عند الاستلام'}. `
      + 'في حال وجود أي اختلاف يرجى التواصل مع فريق الدعم قبل استلام الطلب.';
    ctx.font = font(12, 400);
    const noteLines = wrapText(ctx, noteText, tableW - 32, 4);
    const noteH = noteLines.length * 20 + 26;

    ctx.fillStyle = '#fffdf5';
    roundRect(ctx, tableX, y, tableW, noteH, 12);
    ctx.fill();
    ctx.strokeStyle = '#ffe8b3';
    ctx.stroke();

    ctx.fillStyle = '#7a5c00';
    ctx.textAlign = 'right';
    noteLines.forEach((line, index) => {
      ctx.fillText(line, tableRight - 16, y + 22 + index * 20);
    });
    y += noteH + 18;

    // ── signature ─────────────────────────────────────────────────────────
    const signH = 88;
    ctx.fillStyle = '#ffffff';
    roundRect(ctx, tableX, y, tableW, signH, 12);
    ctx.fill();
    ctx.strokeStyle = LINE;
    ctx.stroke();

    ctx.fillStyle = MUTED;
    ctx.font = font(12, 700);
    ctx.textAlign = 'right';
    ctx.fillText('توقيع المستلم / الختم', tableRight - 16, y + 24);
    ctx.fillStyle = INK;
    ctx.font = font(11.5, 400);
    ctx.textAlign = 'left';
    ctx.fillText('تاريخ الاستلام:', tableX + 16, y + 24);

    ctx.setLineDash([5, 5]);
    ctx.strokeStyle = '#c8d2db';
    ctx.beginPath();
    ctx.moveTo(tableX + 16, y + 62);
    ctx.lineTo(tableRight - 16, y + 62);
    ctx.stroke();
    ctx.setLineDash([]);
    y += signH + 18;

    // ── footer ────────────────────────────────────────────────────────────
    const footerH = 62;
    if (y + footerH < pageHeight) y = pageHeight - footerH;
    ctx.fillStyle = '#fafbfc';
    ctx.fillRect(0, y, W, footerH);
    ctx.strokeStyle = LINE;
    ctx.beginPath();
    ctx.moveTo(0, y + 0.5);
    ctx.lineTo(W, y + 0.5);
    ctx.stroke();

    const contacts = [
      { label: 'فريق الدعم', value: SUPPORT.phone },
      { label: 'البريد الإلكتروني', value: SUPPORT.email },
      { label: 'الموقع', value: SUPPORT.site }
    ];
    let contactX = tableRight;
    contacts.forEach((contact) => {
      ctx.textAlign = 'right';
      ctx.fillStyle = MUTED;
      ctx.font = font(10.5, 400);
      ctx.fillText(contact.label, contactX, y + 24);
      ctx.fillStyle = INK;
      ctx.font = font(12.5, 800);
      ctx.fillText(contact.value, contactX, y + 44);
      contactX -= Math.max(ctx.measureText(contact.value).width, 70) + 34;
    });

    ctx.textAlign = 'left';
    ctx.fillStyle = RED;
    ctx.font = font(12.5, 800);
    ctx.fillText('شكراً لثقتك بمتجر زونا', tableX, y + 40);

    y += footerH;

    const height = Math.ceil(y);
    const output = document.createElement('canvas');
    output.width = scratch.width;
    output.height = Math.round(height * scale);
    const out = output.getContext('2d');
    out.drawImage(scratch, 0, 0, output.width, output.height, 0, 0, output.width, output.height);
    return output;
  }

  /**
   * Phone sheet: a narrow page with bigger type, stacked cards and a signature
   * block, so the invoice fills a phone screen instead of shrinking A4 text.
   */
  async function drawMobileSheet(order, scale) {
    const data = normalize(order);
    if (document.fonts && document.fonts.ready) {
      await document.fonts.ready.catch(() => {});
    }
    const logo = await loadImage('/assets/splash-logo.png');

    const width = 460;
    const pad = 24;
    const contentW = width - pad * 2;
    const right = width - pad;
    const minHeight = 980;
    const maxHeight = Math.max(minHeight + 260, 1400 + data.products.length * 150);

    const scratch = document.createElement('canvas');
    scratch.width = Math.round(width * scale);
    scratch.height = Math.round(maxHeight * scale);
    const ctx = scratch.getContext('2d');
    ctx.scale(scale, scale);
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, maxHeight);

    let y = 0;

    // ── header ────────────────────────────────────────────────────────────
    const logoSize = 52;
    const logoX = right - logoSize;
    if (logo) {
      ctx.save();
      roundRect(ctx, logoX, 22, logoSize, logoSize, 14);
      ctx.clip();
      ctx.drawImage(logo, logoX, 22, logoSize, logoSize);
      ctx.restore();
    } else {
      ctx.fillStyle = RED;
      roundRect(ctx, logoX, 22, logoSize, logoSize, 14);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.font = font(24, 900);
      ctx.textAlign = 'center';
      ctx.fillText('Z', logoX + logoSize / 2, 22 + logoSize / 2 + 8);
    }

    ctx.textAlign = 'right';
    ctx.fillStyle = RED;
    ctx.font = font(25, 900);
    ctx.fillText('ZOONA', logoX - 12, 48);
    ctx.fillStyle = MUTED;
    ctx.font = font(11.5, 400);
    ctx.fillText('متجر زونا · جمهورية السودان', logoX - 12, 68);

    y = 96;
    ctx.textAlign = 'right';
    ctx.fillStyle = RED;
    ctx.font = font(21, 900);
    ctx.fillText('فاتورة مبدئية', right, y);
    ctx.fillStyle = MUTED;
    ctx.font = font(9.5, 400);
    ctx.fillText('P R O F O R M A   I N V O I C E', right, y + 16);

    y += 40;
    ctx.font = font(12, 400);
    ctx.fillStyle = MUTED;
    ctx.textAlign = 'right';
    ctx.fillText('رقم الطلب', right, y);
    ctx.fillText('التاريخ', right, y + 22);
    ctx.fillStyle = INK;
    ctx.font = font(13, 800);
    ctx.fillText(data.id, right - 72, y);
    ctx.fillText(formatDate(data.createdAt), right - 72, y + 22);

    y += 40;
    ctx.fillStyle = RED;
    ctx.fillRect(0, y, width, 3);
    y += 26;

    // ── cards, stacked ────────────────────────────────────────────────────
    const innerPad = 16;
    const labelW = 62;
    const lineH = 22;

    function drawCard(title, rows) {
      ctx.font = font(14, 700);
      const layout = rows.map((row) => ({
        label: row.label,
        lines: wrapText(ctx, row.value, contentW - innerPad * 2 - labelW, 3)
      }));
      const height = innerPad + 22 + layout.reduce((sum, row) => sum + row.lines.length * lineH + 6, 0) + innerPad - 6;

      ctx.fillStyle = '#fafbfc';
      roundRect(ctx, pad, y, contentW, height, 16);
      ctx.fill();
      ctx.strokeStyle = LINE;
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.textAlign = 'right';
      ctx.fillStyle = RED;
      ctx.font = font(16, 900);
      ctx.fillText(title, right - innerPad, y + innerPad + 14);

      let rowY = y + innerPad + 22 + 16;
      layout.forEach((row) => {
        ctx.fillStyle = MUTED;
        ctx.font = font(12.5, 400);
        ctx.textAlign = 'right';
        ctx.fillText(row.label, right - innerPad, rowY);
        ctx.fillStyle = INK;
        ctx.font = font(14, 700);
        ctx.textAlign = 'right';
        row.lines.forEach((line, index) => {
          ctx.fillText(line, right - innerPad - labelW, rowY + index * lineH);
        });
        rowY += row.lines.length * lineH + 6;
      });

      y += height + 16;
    }

    drawCard('فاتورة إلى', [
      { label: 'الاسم', value: data.name || '—' },
      { label: 'الهاتف', value: data.phone || '—' },
      { label: 'المدينة', value: data.city || '—' },
      { label: 'العنوان', value: data.address || '—' }
    ]);
    drawCard('تفاصيل الطلب', [
      { label: 'الحالة', value: STATUS_LABELS[data.status] || data.status },
      { label: 'الدفع', value: data.payment },
      { label: 'الأصناف', value: String(data.products.length) },
      { label: 'العملة', value: 'جنيه سوداني (SDG)' }
    ]);

    // ── items ─────────────────────────────────────────────────────────────
    const colQty = 60;
    const colTotal = 108;
    const colProduct = contentW - 24 - colQty - colTotal;
    const xProduct = right - 12;
    const xQty = xProduct - colProduct;
    const xTotal = xQty - colQty;

    ctx.fillStyle = '#f4f6f9';
    roundRect(ctx, pad, y, contentW, 38, 12);
    ctx.fill();
    ctx.fillStyle = '#455a64';
    ctx.font = font(12.5, 800);
    ctx.textAlign = 'right';
    ctx.fillText('المنتج', xProduct, y + 25);
    ctx.fillText('الكمية', xQty, y + 25);
    ctx.fillText('الإجمالي', xTotal, y + 25);
    y += 38;

    if (data.products.length === 0) {
      ctx.fillStyle = MUTED;
      ctx.font = font(13.5, 400);
      ctx.textAlign = 'center';
      ctx.fillText('لا توجد منتجات مسجلة على هذا الطلب', width / 2, y + 30);
      y += 52;
    }

    data.products.forEach((item, index) => {
      ctx.font = font(15, 800);
      const nameLines = wrapText(ctx, item.name, colProduct - 10, 3);
      const metaLine = `${money(item.price)} × ${item.quantity}${item.warehouse ? ` · مستودع ${item.warehouse}` : ''}`;
      const rowH = 14 + nameLines.length * 21 + 20 + 12;

      ctx.fillStyle = INK;
      ctx.font = font(15, 800);
      ctx.textAlign = 'right';
      nameLines.forEach((line, lineIndex) => {
        ctx.fillText(line, xProduct, y + 22 + lineIndex * 21);
      });

      ctx.fillStyle = MUTED;
      ctx.font = font(12, 400);
      ctx.fillText(metaLine, xProduct, y + 22 + nameLines.length * 21 + 2);

      ctx.fillStyle = MUTED;
      ctx.font = font(12.5, 400);
      ctx.fillText(String(item.quantity), xQty, y + 24);
      ctx.fillStyle = INK;
      ctx.font = font(15, 800);
      ctx.fillText(money(item.price * item.quantity), xTotal, y + 24);

      y += rowH;
      ctx.strokeStyle = LINE;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(pad, y - 0.5);
      ctx.lineTo(right, y - 0.5);
      ctx.stroke();
      if (index < data.products.length - 1) y += 2;
    });

    y += 20;

    // ── totals ────────────────────────────────────────────────────────────
    const itemsTotal = data.products.reduce((sum, item) => sum + item.price * item.quantity, 0);
    const totalRows = [
      { label: 'إجمالي المنتجات', value: money(itemsTotal) },
      { label: 'الشحن والتوصيل', value: money(data.shipping) }
    ];
    if (data.discount > 0) {
      totalRows.push({ label: data.coupon ? `الخصم (${data.coupon})` : 'الخصم', value: `- ${money(data.discount)}`, green: true });
    }

    const totalsH = 24 + totalRows.length * 26 + 40 + 22;
    ctx.fillStyle = '#fafbfc';
    roundRect(ctx, pad, y, contentW, totalsH, 16);
    ctx.fill();
    ctx.strokeStyle = LINE;
    ctx.stroke();

    let rowY = y + 28;
    totalRows.forEach((row) => {
      ctx.fillStyle = MUTED;
      ctx.font = font(14, 400);
      ctx.textAlign = 'right';
      ctx.fillText(row.label, right - 18, rowY);
      ctx.fillStyle = row.green ? GREEN : INK;
      ctx.font = font(14.5, 800);
      ctx.textAlign = 'left';
      ctx.fillText(row.value, pad + 18, rowY);
      rowY += 26;
    });

    rowY += 4;
    ctx.strokeStyle = LINE;
    ctx.beginPath();
    ctx.moveTo(pad + 18, rowY - 18);
    ctx.lineTo(right - 18, rowY - 18);
    ctx.stroke();

    ctx.fillStyle = INK;
    ctx.font = font(15, 900);
    ctx.textAlign = 'right';
    ctx.fillText('المجموع المستحق', right - 18, rowY + 10);
    ctx.fillStyle = RED;
    ctx.font = font(25, 900);
    ctx.textAlign = 'left';
    ctx.fillText(money(data.total), pad + 18, rowY + 12);

    y += totalsH + 18;

    // ── notes ─────────────────────────────────────────────────────────────
    const noteText = 'ملاحظة: هذه فاتورة مبدئية صادرة تلقائياً عند تسجيل الطلب، وتُستخدم لمراجعة الأصناف والمبالغ، وليست إيصال دفع. '
      + `يتم التحصيل ${data.payment === 'دفع مقدم' ? 'مقدماً' : 'عند الاستلام'}. `
      + 'في حال وجود أي اختلاف يرجى التواصل مع فريق الدعم قبل استلام الطلب.';
    ctx.font = font(13.5, 400);
    const noteLines = wrapText(ctx, noteText, contentW - 36, 8);
    const noteH = noteLines.length * 24 + 30;

    ctx.fillStyle = '#fffdf5';
    roundRect(ctx, pad, y, contentW, noteH, 14);
    ctx.fill();
    ctx.strokeStyle = '#ffe8b3';
    ctx.stroke();

    ctx.fillStyle = '#7a5c00';
    ctx.textAlign = 'right';
    noteLines.forEach((line, index) => {
      ctx.fillText(line, right - 18, y + 26 + index * 24);
    });
    y += noteH + 18;

    // ── signature ─────────────────────────────────────────────────────────
    const signH = 96;
    ctx.fillStyle = '#ffffff';
    roundRect(ctx, pad, y, contentW, signH, 14);
    ctx.fill();
    ctx.strokeStyle = LINE;
    ctx.stroke();

    ctx.fillStyle = MUTED;
    ctx.font = font(12.5, 700);
    ctx.textAlign = 'right';
    ctx.fillText('توقيع المستلم / الختم', right - 18, y + 26);
    ctx.fillStyle = INK;
    ctx.font = font(12, 400);
    ctx.textAlign = 'left';
    ctx.fillText('تاريخ الاستلام:', pad + 18, y + 26);

    ctx.setLineDash([5, 5]);
    ctx.strokeStyle = '#c8d2db';
    ctx.beginPath();
    ctx.moveTo(pad + 18, y + 68);
    ctx.lineTo(right - 18, y + 68);
    ctx.stroke();
    ctx.setLineDash([]);

    y += signH + 20;

    // ── footer, pinned to the bottom ──────────────────────────────────────
    const footerH = 118;
    if (y + footerH < minHeight) y = minHeight - footerH;

    ctx.fillStyle = '#fafbfc';
    ctx.fillRect(0, y, width, footerH);
    ctx.strokeStyle = LINE;
    ctx.beginPath();
    ctx.moveTo(0, y + 0.5);
    ctx.lineTo(width, y + 0.5);
    ctx.stroke();

    const contacts = [
      { label: 'فريق الدعم', value: SUPPORT.phone },
      { label: 'البريد الإلكتروني', value: SUPPORT.email },
      { label: 'الموقع', value: SUPPORT.site }
    ];
    let contactY = y + 26;
    contacts.forEach((contact) => {
      ctx.textAlign = 'right';
      ctx.fillStyle = MUTED;
      ctx.font = font(12, 400);
      ctx.fillText(contact.label, right, contactY);
      ctx.fillStyle = INK;
      ctx.font = font(13, 800);
      ctx.fillText(contact.value, right - 96, contactY);
      contactY += 22;
    });

    ctx.textAlign = 'center';
    ctx.fillStyle = RED;
    ctx.font = font(13, 800);
    ctx.fillText('شكراً لثقتك بمتجر زونا', width / 2, y + footerH - 16);

    y += footerH;

    const height = Math.ceil(y);
    const output = document.createElement('canvas');
    output.width = scratch.width;
    output.height = Math.round(height * scale);
    const out = output.getContext('2d');
    out.drawImage(scratch, 0, 0, output.width, output.height, 0, 0, output.width, output.height);
    return output;
  }

  function drawSheet(order, scale, layout) {
    return layout === 'mobile' ? drawMobileSheet(order, scale) : drawA4Sheet(order, scale);
  }

  // ── PDF ────────────────────────────────────────────────────────────────
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const existing = document.querySelector(`script[src="${src}"]`);
      if (existing) {
        existing.addEventListener('load', () => resolve());
        existing.addEventListener('error', () => reject(new Error('LOAD_FAILED')));
        return;
      }
      const script = document.createElement('script');
      script.src = src;
      script.onload = () => resolve();
      script.onerror = () => reject(new Error('LOAD_FAILED'));
      document.head.appendChild(script);
    });
  }

  async function ensurePdfLibrary() {
    if (!global.jspdf) {
      await loadScript('https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js');
    }
    if (!global.jspdf) throw new Error('PDF_LIBRARY_MISSING');
    return global.jspdf.jsPDF;
  }

  function isEmbeddedApp() {
    const ua = navigator.userAgent || '';
    return /\bwv\b/.test(ua)
      || /Android.*Version\/[\d.]+.*Chrome/.test(ua)
      || /FBAN|FBAV|Instagram|Line\//.test(ua)
      || Boolean(global.ReactNativeWebView)
      || Boolean(global.FlutterBridge);
  }

  async function downloadPdf(order) {
    const data = normalize(order);
    toast('جاري تجهيز ملف الفاتورة…', 4000);
    try {
      const JsPDF = await ensurePdfLibrary();
      const canvas = await drawSheet(data, 3, 'a4');
      const pdf = new JsPDF('p', 'mm', 'a4');
      const pageWidth = pdf.internal.pageSize.getWidth();
      const pageHeight = pdf.internal.pageSize.getHeight();
      const imageData = canvas.toDataURL('image/png');
      const imageHeight = (canvas.height * pageWidth) / canvas.width;

      if (imageHeight <= pageHeight) {
        pdf.addImage(imageData, 'PNG', 0, 0, pageWidth, imageHeight);
      } else {
        let offset = 0;
        let remaining = imageHeight;
        while (remaining > 0) {
          pdf.addImage(imageData, 'PNG', 0, -offset, pageWidth, imageHeight);
          remaining -= pageHeight;
          offset += pageHeight;
          if (remaining > 0) pdf.addPage();
        }
      }

      pdf.save(`${data.id || 'ZOONA-invoice'}.pdf`);
      if (isEmbeddedApp()) {
        toast('إن لم يبدأ التنزيل، استخدم «فتح صورة» ثم التقط صورة للشاشة.', 6000);
      }
    } catch (error) {
      console.error('[Invoice] PDF failed:', error);
      toast('تعذر إنشاء ملف PDF على هذا الجهاز — استخدم «فتح صورة».', 6000);
    }
  }

  // ── UI ─────────────────────────────────────────────────────────────────
  function toast(message, duration) {
    let host = document.getElementById('zoonaInvoiceToast');
    if (!host) {
      host = document.createElement('div');
      host.id = 'zoonaInvoiceToast';
      host.className = 'zi-toast';
      document.body.appendChild(host);
    }
    host.textContent = message;
    host.classList.add('show');
    clearTimeout(host._timer);
    host._timer = setTimeout(() => host.classList.remove('show'), duration || 3000);
  }

  // A second tap must never stack two sheets on top of each other.
  function clearOverlays() {
    document.querySelectorAll('.zi-overlay').forEach((node) => node.remove());
  }

  function closeOverlay(overlay) {
    overlay.classList.add('closing');
    setTimeout(() => overlay.remove(), 180);
  }

  function showImage(order) {
    const data = normalize(order);
    clearOverlays();
    const overlay = document.createElement('div');
    overlay.className = 'zi-overlay';
    overlay.classList.add('zi-capture-overlay');
    overlay.innerHTML = `
      <div class="zi-viewer zi-capture-viewer" role="dialog" aria-modal="true" aria-label="فاتورة الطلب">
        <button type="button" class="zi-close zi-capture-close" aria-label="إغلاق الفاتورة">✕</button>
        <div class="zi-viewer-body zi-capture-body"><div class="zi-loading">جاري تجهيز الفاتورة…</div></div>
      </div>`;
    document.body.appendChild(overlay);

    const body = overlay.querySelector('.zi-viewer-body');
    overlay.querySelector('.zi-close').addEventListener('click', () => closeOverlay(overlay));
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) closeOverlay(overlay);
    });

    const layout = global.innerWidth && global.innerWidth >= 760 ? 'a4' : 'mobile';
    drawSheet(data, 2, layout)
      .then((canvas) => {
        const url = canvas.toDataURL('image/png');
        body.innerHTML = '';
        const image = new Image();
        image.src = url;
        image.alt = `فاتورة ${data.id}`;
        image.className = 'zi-capture-image';
        image.style.width = 'auto';
        image.style.height = 'auto';
        image.style.maxWidth = '100%';
        image.style.maxHeight = '100%';
        body.appendChild(image);
      })
      .catch((error) => {
        console.error('[Invoice] Image failed:', error);
        body.innerHTML = '<div class="zi-loading">تعذر تجهيز الصورة. حاول مرة أخرى.</div>';
      });
  }

  function open(order) {
    const data = normalize(order);
    clearOverlays();
    const overlay = document.createElement('div');
    overlay.className = 'zi-overlay';
    overlay.innerHTML = `
      <div class="zi-sheet-modal">
        <h3>فاتورة الطلب</h3>
        <p class="zi-modal-meta">${data.id}<br><b>${money(data.total)}</b></p>
        <button type="button" class="zi-choice" data-choice="image">
          <span class="zi-choice-icon">🖼️</span>
          <span><b>فتح صورة</b><small>تظهر الفاتورة كاملة ويمكنك التقاط صورة للشاشة</small></span>
        </button>
        <button type="button" class="zi-choice" data-choice="pdf">
          <span class="zi-choice-icon">📄</span>
          <span><b>تنزيل PDF</b><small>ينزل الملف مباشرة دون فتح أي صفحة</small></span>
        </button>
        <button type="button" class="zi-cancel">إلغاء</button>
      </div>`;
    document.body.appendChild(overlay);

    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) closeOverlay(overlay);
    });
    overlay.querySelector('.zi-cancel').addEventListener('click', () => closeOverlay(overlay));
    overlay.querySelector('[data-choice="image"]').addEventListener('click', () => {
      closeOverlay(overlay);
      showImage(data);
    });
    overlay.querySelector('[data-choice="pdf"]').addEventListener('click', () => {
      closeOverlay(overlay);
      downloadPdf(data);
    });
  }

  async function renderInto(container, order) {
    if (!container) return;
    container.innerHTML = '<div class="zi-loading">جاري تجهيز الفاتورة…</div>';
    try {
      const layout = global.innerWidth && global.innerWidth < 760 ? 'mobile' : 'a4';
      const canvas = await drawSheet(normalize(order), 2, layout);
      container.innerHTML = '';
      const image = new Image();
      image.src = canvas.toDataURL('image/png');
      image.alt = 'فاتورة مبدئية';
      image.className = 'zi-inline';
      container.appendChild(image);
    } catch (error) {
      console.error('[Invoice] Render failed:', error);
      container.innerHTML = '<div class="zi-loading">تعذر تجهيز الفاتورة.</div>';
    }
  }

  global.ZoonaInvoice = { open, showImage, downloadPdf, renderInto, normalize };

  // ── styles ─────────────────────────────────────────────────────────────
  const css = `
    .zi-overlay { position:fixed; inset:0; background:rgba(12,18,24,.72); z-index:100002; display:flex; align-items:center; justify-content:center; padding:12px; direction:rtl; font-family:${FONT_STACK}; animation:ziFade .18s ease-out; }
    .zi-overlay.closing { animation:ziFadeOut .18s ease-in forwards; }
    @keyframes ziFade { from { opacity:0 } to { opacity:1 } }
    @keyframes ziFadeOut { to { opacity:0 } }
    .zi-sheet-modal { background:#fff; border-radius:18px; padding:18px; width:100%; max-width:420px; box-shadow:0 20px 50px rgba(0,0,0,.3); }
    .zi-sheet-modal h3 { margin:0 0 4px; font-size:17px; color:${INK}; }
    .zi-modal-meta { margin:0 0 14px; font-size:12px; color:${MUTED}; line-height:1.8; }
    .zi-modal-meta b { color:${RED}; font-size:15px; }
    .zi-choice { display:flex; gap:12px; align-items:center; width:100%; text-align:right; background:#fff; border:1.5px solid ${LINE}; border-radius:14px; padding:13px 14px; margin-bottom:10px; font-family:inherit; cursor:pointer; transition:.2s; }
    .zi-choice:active { transform:scale(.99); background:#fafbfc; }
    .zi-choice-icon { font-size:22px; }
    .zi-choice b { display:block; font-size:14px; color:${INK}; }
    .zi-choice small { display:block; font-size:11.5px; color:${MUTED}; margin-top:2px; }
    .zi-cancel { width:100%; border:none; background:#f4f6f9; color:#546e7a; border-radius:12px; padding:12px; font-family:inherit; font-size:13.5px; font-weight:800; cursor:pointer; }

    .zi-viewer { background:#0f1519; border-radius:16px; width:100%; max-width:900px; height:100%; max-height:96vh; display:flex; flex-direction:column; overflow:hidden; }
    /* Screenshot-first invoice viewer: one fixed viewport, no internal scrolling or chrome. */
    .zi-capture-overlay { padding:0; background:#20242a; }
    .zi-capture-viewer { position:relative; width:100%; max-width:none; height:100%; height:100dvh; max-height:none; border-radius:0; background:#20242a; }
    .zi-capture-body { flex:1; min-height:0; width:100%; height:100%; overflow:hidden; padding:env(safe-area-inset-top) 10px env(safe-area-inset-bottom); box-sizing:border-box; background:#20242a; align-items:center; justify-content:center; }
    .zi-capture-image { display:block; object-fit:contain; max-width:100%; max-height:100%; width:auto; height:auto; border-radius:12px; box-shadow:0 12px 36px rgba(0,0,0,.24); }
    .zi-capture-close { position:absolute; z-index:2; top:calc(env(safe-area-inset-top) + 10px); left:12px; background:rgba(255,255,255,.14); border-color:rgba(255,255,255,.3); }
    .zi-viewer-bar { display:flex; align-items:center; justify-content:space-between; gap:10px; padding:10px 12px; background:#16202a; color:#fff; font-size:12.5px; }
    .zi-viewer-title b { font-weight:800; }
    .zi-viewer-actions { display:flex; gap:6px; }
    .zi-icon, .zi-close { width:34px; height:34px; border-radius:10px; border:1px solid rgba(255,255,255,.2); background:rgba(255,255,255,.08); color:#fff; font-size:16px; font-family:inherit; cursor:pointer; }
    .zi-viewer-body { flex:1; overflow:auto; -webkit-overflow-scrolling:touch; background:#fff; display:flex; align-items:flex-start; justify-content:center; }
    .zi-viewer-body img { display:block; max-width:none; height:auto; }
    .zi-viewer-foot { display:flex; align-items:center; justify-content:space-between; gap:10px; padding:9px 12px; background:#16202a; color:#cfd8dc; font-size:11.5px; }
    .zi-save { background:${RED}; color:#fff; text-decoration:none; padding:8px 12px; border-radius:9px; font-weight:800; font-size:12px; }
    .zi-loading { margin:auto; padding:40px 20px; color:${MUTED}; font-size:13px; text-align:center; }
    .zi-inline { display:block; width:100%; height:auto; border-radius:14px; box-shadow:0 10px 30px rgba(22,32,42,.12); }
    .zi-toast { position:fixed; right:50%; transform:translate(50%,20px); bottom:24px; background:#263238; color:#fff; font-family:${FONT_STACK}; font-size:12.5px; padding:11px 16px; border-radius:12px; z-index:100003; opacity:0; pointer-events:none; transition:.25s; max-width:90vw; text-align:center; }
    .zi-toast.show { opacity:1; transform:translate(50%,0); }
    @media (min-width:700px) { .zi-viewer-body img { width:auto; max-width:100%; } }
  `;

  function injectStyles() {
    if (document.getElementById('zoonaInvoiceStyles')) return;
    const style = document.createElement('style');
    style.id = 'zoonaInvoiceStyles';
    style.textContent = css;
    document.head.appendChild(style);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', injectStyles);
  } else {
    injectStyles();
  }
})(typeof window !== 'undefined' ? window : globalThis);
