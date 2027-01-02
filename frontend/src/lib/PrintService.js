/**
 * PrintService — production-ready print abstraction for MSRM receipts and KOTs.
 *
 * Supports three output paths:
 *   1. Browser print dialog  — window.open() + window.print() (universal fallback)
 *   2. ESC/POS thermal USB  — Web USB API (Chrome/Edge on supported hardware)
 *   3. Electron IPC         — window.electron.printReceiptHTML() in the desktop shell
 *
 * All HTML generators use inline styles only (no external CSS dependencies).
 * Paper widths: 58mm (narrow thermal) and 80mm (wide thermal / desk printers).
 */
import { normalizeBill, billAdjustments } from './billData';
import { outletPrefs, receiptFooter } from './outletPrefs';

// ---------------------------------------------------------------------------
// ESC/POS byte constants
// ---------------------------------------------------------------------------
const ESC = 0x1b; // Escape prefix for most commands
const GS  = 0x1d; // Group Separator prefix for advanced commands
const LF  = 0x0a; // Line Feed — advance one line

// Alignment modes (used after ESC a N)
const ALIGN_LEFT   = 0;
const ALIGN_CENTER = 1;
const ALIGN_RIGHT  = 2;

// Common thermal printer USB vendor IDs
const THERMAL_VENDOR_IDS = [
  0x0416, // Bixolon
  0x04b8, // Epson
  0x0525, // PLX Devices / Star
  0x1504, // Citizen
  0x6868, // Generic ESC/POS
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Zero-pad a number to given width. */
function pad(num, width = 2) {
  return String(num).padStart(width, '0');
}

/** Format a JS Date or ISO string as DD/MM/YYYY HH:MM */
function formatDateTime(date) {
  const d = new Date(date);
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * Right-align `right` within a fixed total width by padding `left` with spaces.
 * Used to produce "Item Name            ₹ 100" rows in ESC/POS text.
 */
function alignColumns(left, right, totalWidth = 32) {
  const gap = totalWidth - left.length - right.length;
  return left + ' '.repeat(Math.max(1, gap)) + right;
}

/**
 * Append an ESC/POS command sequence to a byte array.
 * Accepts numbers or nested arrays of numbers.
 */
function append(buf, ...bytes) {
  for (const b of bytes.flat(Infinity)) buf.push(b);
}

/**
 * Build the printed label for a tax component from the order's ACTUAL tax data —
 * never a hardcoded slab. Prefers an explicit rate field on the order; otherwise
 * backs the effective rate out of the component amount vs. the taxable base.
 * Returns e.g. "CGST (2.5%)", "IGST (18%)", or the bare name when no rate can
 * be derived (multi-slab orders with no base still print the honest amount).
 *
 * @param {string} name         — "CGST" | "SGST" | "IGST"
 * @param {number} explicitRate — rate field from the order, if the API sent one
 * @param {number} amount       — the tax component amount
 * @param {number} taxBase      — order's taxable base (taxable_amount, else subtotal)
 */
function taxLabel(name, explicitRate, amount, taxBase) {
  const r = Number(explicitRate);
  let rate = Number.isFinite(r) && r > 0 ? r : null;
  if (rate == null) {
    const amt = Number(amount || 0);
    const base = Number(taxBase || 0);
    if (base > 0 && amt > 0) rate = (amt / base) * 100;
  }
  if (rate == null) return name;
  return `${name} (${Number(rate.toFixed(2))}%)`;
}

// ---------------------------------------------------------------------------
// HTML generators
// ---------------------------------------------------------------------------

/**
 * generateBillHTML — returns a full self-contained HTML string for a receipt.
 *
 * @param {object} order   — order object from backend (includes order_items, outlet, etc.)
 * @param {object} outlet  — outlet / branding object (name, address, phone, gstin, abn)
 * @param {object} options — { paperWidth: 58|80, region: 'IN'|'AU', currency: '₹'|'A$' }
 * @returns {string} HTML string ready for window.open + document.write
 */
function generateBillHTML(rawOrder, rawOutlet, options = {}) {
  const order = normalizeBill(rawOrder, rawOutlet);
  const { outlet } = order;
  const saved = outletPrefs(order?.outlet_id || undefined);
  // Region resolution order: explicit option/outlet.region → the order's outlet currency
  // (AUD) → IN. Falling back to the order's currency means even a caller that forgets to
  // pass region still prints the right symbol.
  const resolvedRegion = order.isAU ? 'AU' : 'IN';
  const {
    paperWidth = Number(saved.paper_width) === 80 ? 80 : 58,
    region = resolvedRegion,
    currency = region === 'AU' ? 'A$' : '₹',
  } = options;

  const isAU = region === 'AU';
  const mmWidth = paperWidth === 80 ? '80mm' : '58mm';
  const fontSize = paperWidth === 80 ? '13px' : '11px';

  const outletName  = outlet?.name  ?? order?.outlet?.name  ?? 'Restaurant';
  const outletAddr  = outlet?.address ?? order?.outlet?.address ?? '';
  const outletPhone = outlet?.phone   ?? order?.outlet?.phone   ?? '';
  const outletGSTIN = outlet?.gstin   ?? order?.outlet?.gstin   ?? '';
  const outletABN   = outlet?.abn     ?? order?.outlet?.abn     ?? '';

  const items = order?.order_items ?? [];
  const subtotal   = Number(order?.subtotal   ?? 0);
  const cgst       = Number(order?.cgst       ?? 0);
  const sgst       = Number(order?.sgst       ?? 0);
  const igst       = Number(order?.igst       ?? order?.gst ?? 0);
  const grandTotal = Number(order?.grand_total ?? 0);
  const payMethod  = order?.payment_method ?? order?.payments?.[0]?.method ?? '';

  // Multi-tender breakdown — list each tender (and split sub-tenders) plus any
  // outstanding balance, so a split-bill / part-paid receipt is self-explanatory.
  const successfulPayments = (order?.payments || []).filter(p => (p.status ?? 'success') !== 'failed');
  const tenderLines = [];
  for (const p of successfulPayments) {
    if (p.method === 'split' && Array.isArray(p.splits) && p.splits.length) {
      for (const s of p.splits) tenderLines.push([String(s.method || 'split').toUpperCase(), Number(s.amount || 0)]);
    } else {
      tenderLines.push([String(p.method || '').toUpperCase(), Number(p.amount || 0)]);
    }
  }
  const tenderedTotal = tenderLines.reduce((s, [, amt]) => s + amt, 0);
  const balanceDue = Math.max(grandTotal - tenderedTotal, 0);

  const divider = `<div style="border-top:1px dashed #555;margin:6px 0;"></div>`;

  const itemRows = items.map((item) => {
    const name   = item.name ?? item.menu_item?.name ?? '';
    const qty    = item.quantity ?? 1;
    const total  = Number(item.item_total ?? 0).toFixed(2);
    return `
      <tr>
        <td style="padding:2px 0;vertical-align:top;">${name}${
          item.variant_name ? `<br><span style="font-size:9px;opacity:.7"> - ${item.variant_name}</span>` : ''
        }${
          (item.addons ?? []).map((a) => `<br><span style="font-size:9px;opacity:.6">+ ${a.name}</span>`).join('')
        }</td>
        <td style="text-align:center;padding:2px 4px;vertical-align:top;">${qty}</td>
        <td style="text-align:right;padding:2px 0;vertical-align:top;">${currency}${total}</td>
      </tr>`;
  }).join('');

  // Taxable base for deriving effective component rates on IN receipts.
  const taxBase = Number(order?.taxable_amount ?? subtotal);
  // AU stores its flat 10% GST in the igst field (see backend tax.service) — on an
  // AU receipt that amount is ALWAYS labelled "GST (10%)", never "IGST". Prefer the
  // stored amount; fall back to backing 1/11th out of the inclusive total.
  const auGst = igst > 0 ? igst : (Math.round(grandTotal * 100 / 11) / 100);
  const taxRow = (label, amount) =>
    `<tr><td colspan="2" style="opacity:.7">${label}</td><td style="text-align:right;opacity:.7">${currency}${amount.toFixed(2)}</td></tr>`;
  const taxSection = isAU
    ? (grandTotal > 0 ? taxRow('GST (10%) incl.', auGst) : '')
    : `
      ${cgst > 0 ? taxRow(taxLabel('CGST', order?.cgst_rate ?? order?.cgst_percent, cgst, taxBase), cgst) : ''}
      ${sgst > 0 ? taxRow(taxLabel('SGST', order?.sgst_rate ?? order?.sgst_percent, sgst, taxBase), sgst) : ''}
      ${igst > 0 ? taxRow(taxLabel('IGST', order?.igst_rate ?? order?.igst_percent, igst, taxBase), igst) : ''}
    `;

  const taxId = isAU
    ? (outletABN ? `<p style="margin:2px 0;">ABN: ${outletABN}</p>` : '')
    : (outletGSTIN ? `<p style="margin:2px 0;">GSTIN: ${outletGSTIN}</p>` : '');

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>Bill - ${order?.invoice_number ?? ''}</title>
<style>
  @media print {
    body { margin: 0; }
    @page { margin: 4mm; size: ${mmWidth} auto; }
  }
  * { box-sizing: border-box; }
</style>
</head>
<body style="font-family:'Courier New',Courier,monospace;font-size:${fontSize};width:${mmWidth};margin:0 auto;padding:4px;color:#000;background:#fff;">

  <!-- Header -->
  <div style="text-align:center;margin-bottom:6px;">
    <div style="font-size:${paperWidth === 80 ? '16px' : '13px'};font-weight:bold;text-transform:uppercase;letter-spacing:1px;">${outletName}</div>
    ${outletAddr && saved.print_address !== false ? `<div style="margin-top:2px;font-size:9px;">${outletAddr}</div>` : ''}
    ${outletPhone ? `<div style="font-size:9px;">Tel: ${outletPhone}</div>` : ''}
    ${taxId}
  </div>

  ${divider}
  <div style="font-weight:bold;text-align:center;text-decoration:underline;margin-bottom:4px;">${(isAU ? outletABN : outletGSTIN) ? 'TAX INVOICE' : 'BILL'}</div>
  ${divider}

  <!-- Order meta -->
  <table style="width:100%;font-size:${fontSize};border-collapse:collapse;">
    <tr>
      <td>Bill No: <b>${order?.invoice_number ?? order?.order_number ?? '#—'}</b></td>
      <td style="text-align:right;">${formatDateTime(order?.created_at ?? new Date())}</td>
    </tr>
    <tr>
      <td>Table: ${order?.table?.table_number ?? order?.table_number ?? 'N/A'}</td>
      <td style="text-align:right;">Covers: ${order?.covers ?? 1}</td>
    </tr>
    ${order?.staff?.full_name || order?.staff_name ? `<tr><td colspan="2">Cashier: ${order?.staff?.full_name ?? order?.staff_name}</td></tr>` : ''}
  </table>

  ${divider}

  <!-- Items -->
  <table style="width:100%;font-size:${fontSize};border-collapse:collapse;">
    <thead>
      <tr style="font-weight:bold;font-size:9px;text-transform:uppercase;">
        <th style="text-align:left;padding-bottom:3px;">Item</th>
        <th style="text-align:center;padding-bottom:3px;">Qty</th>
        <th style="text-align:right;padding-bottom:3px;">Amt</th>
      </tr>
    </thead>
    <tbody>${itemRows}</tbody>
  </table>

  ${divider}

  <!-- Totals -->
  <table style="width:100%;font-size:${fontSize};border-collapse:collapse;">
    <tr>
      <td colspan="2">Subtotal</td>
      <td style="text-align:right;">${currency}${subtotal.toFixed(2)}</td>
    </tr>
    ${isAU ? '' : taxSection}
    ${billAdjustments(order).map(([label, amount]) => `<tr><td colspan="2" style="opacity:.8;">${label}</td><td style="text-align:right;opacity:.8;">${amount < 0 ? '-' : ''}${currency}${Math.abs(amount).toFixed(2)}</td></tr>`).join('')}
    <tr style="font-weight:bold;border-top:2px solid #000;">
      <td colspan="2" style="padding-top:4px;font-size:${paperWidth === 80 ? '15px' : '13px'};">TOTAL</td>
      <td style="text-align:right;padding-top:4px;font-size:${paperWidth === 80 ? '15px' : '13px'};">${currency}${grandTotal.toFixed(2)}</td>
    </tr>
    ${isAU ? taxSection : ''}
  </table>

  ${divider}

  <!-- Payment / tenders -->
  ${tenderLines.length
    ? `<table style="width:100%;font-size:${fontSize};border-collapse:collapse;">
         ${tenderLines.map(([m, amt]) => `<tr><td colspan="2">${m}</td><td style="text-align:right;">${currency}${amt.toFixed(2)}</td></tr>`).join('')}
         ${balanceDue > 0.009 ? `<tr style="font-weight:bold;color:#b91c1c;"><td colspan="2">BALANCE DUE</td><td style="text-align:right;">${currency}${balanceDue.toFixed(2)}</td></tr>` : ''}
       </table>`
    : payMethod ? `<div style="margin:4px 0;font-size:${fontSize};">Payment: <b>${payMethod}</b></div>` : ''}
  ${divider}

  <!-- Footer -->
  <div style="text-align:center;margin-top:6px;font-size:9px;">
    <p style="font-weight:bold;text-transform:uppercase;letter-spacing:1px;">${receiptFooter(saved)}</p>
    <p>Order #${order?.order_number ?? ''}</p>
  </div>

</body>
</html>`;
}

/**
 * generateKOTHTML — returns HTML for a kitchen order ticket.
 *
 * @param {object} order          — order with table, covers, order_number
 * @param {Array}  kotItems       — subset of items being fired to kitchen
 * @param {string} kitchenStation — e.g. "Main Kitchen", "Grill", "Bakery"
 * @param {object} outlet         — outlet info (name)
 */
function generateKOTHTML(order, kotItems, kitchenStation, outlet) {
  const outletName = outlet?.name ?? order?.outlet?.name ?? 'Kitchen';
  const kotNumber  = order?.kot_number ?? order?.order_number ?? '—';
  const timeStr    = formatDateTime(new Date());

  const itemRows = (kotItems ?? []).map((item) => {
    const name  = item.name ?? item.menu_item?.name ?? '';
    const qty   = item.quantity ?? 1;
    const cat   = item.category ?? item.menu_item?.category?.name ?? '';
    const notes = item.notes ?? item.special_instructions ?? '';
    return `
      <tr>
        <td style="font-size:16px;font-weight:bold;padding:4px 0;">${qty}x ${name}</td>
        <td style="text-align:right;font-size:11px;opacity:.8;padding:4px 0;">${cat ? `[${cat}]` : ''}</td>
      </tr>
      ${notes ? `<tr><td colspan="2" style="font-size:11px;padding:0 0 4px 16px;opacity:.8;">${notes}</td></tr>` : ''}`;
  }).join('');

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>KOT - ${kotNumber}</title>
<style>
  @media print {
    body { margin: 0; }
    @page { margin: 4mm; size: 80mm auto; }
  }
  * { box-sizing: border-box; }
</style>
</head>
<body style="font-family:'Courier New',Courier,monospace;font-size:13px;width:80mm;margin:0 auto;padding:4px;color:#000;background:#fff;">

  <div style="text-align:center;border:2px solid #000;padding:4px;margin-bottom:6px;">
    <div style="font-size:11px;opacity:.7;">${outletName}</div>
    <div style="font-size:17px;font-weight:bold;letter-spacing:2px;">KITCHEN ORDER</div>
    ${kitchenStation ? `<div style="font-size:11px;font-weight:bold;">${kitchenStation.toUpperCase()}</div>` : ''}
  </div>

  <table style="width:100%;font-size:13px;border-collapse:collapse;">
    <tr>
      <td>KOT #: <b>${kotNumber}</b></td>
      <td style="text-align:right;">Time: <b>${timeStr.split(' ')[1]}</b></td>
    </tr>
    <tr>
      <td>Table: <b>${order?.table?.table_number ?? order?.table_number ?? 'N/A'}</b></td>
      <td style="text-align:right;">Covers: <b>${order?.covers ?? 1}</b></td>
    </tr>
  </table>

  <div style="border-top:2px solid #000;border-bottom:2px solid #000;margin:6px 0;">
    <table style="width:100%;border-collapse:collapse;padding:4px 0;">
      ${itemRows}
    </table>
  </div>

  <div style="text-align:center;font-size:10px;margin-top:4px;opacity:.6;">${formatDateTime(new Date())}</div>

</body>
</html>`;
}

/**
 * generateEFTPOSReceiptHTML — wrap a raw EFTPOS receipt text block (as returned
 * by the Tyro iClient merchantReceipt / customerReceipt) in a self-contained,
 * print-ready HTML document. The terminal has already line-formatted the text,
 * so we render it verbatim inside a monospace <pre> and only add a thin header.
 *
 * @param {string} receiptText — preformatted receipt text (newline separated)
 * @param {object} [opts] — { paperWidth: 58|80, copy: 'customer'|'merchant', merchantName }
 * @returns {string} HTML string ready for window.open + document.write
 */
function generateEFTPOSReceiptHTML(receiptText, opts = {}) {
  const { paperWidth = 58, copy = 'customer', merchantName = '' } = opts;
  const mmWidth  = paperWidth === 80 ? '80mm' : '58mm';
  const fontSize = paperWidth === 80 ? '13px' : '11px';
  const esc = (s) => String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const copyLabel = copy === 'merchant' ? 'MERCHANT COPY' : 'CUSTOMER COPY';

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>EFTPOS Receipt${merchantName ? ' - ' + esc(merchantName) : ''}</title>
<style>
  @media print {
    body { margin: 0; }
    @page { margin: 4mm; size: ${mmWidth} auto; }
  }
  * { box-sizing: border-box; }
</style>
</head>
<body style="font-family:'Courier New',Courier,monospace;font-size:${fontSize};width:${mmWidth};margin:0 auto;padding:4px;color:#000;background:#fff;">
  ${merchantName ? `<div style="text-align:center;font-weight:bold;text-transform:uppercase;letter-spacing:1px;margin-bottom:2px;">${esc(merchantName)}</div>` : ''}
  <div style="text-align:center;font-size:9px;opacity:.7;margin-bottom:4px;">${copyLabel}</div>
  <pre style="white-space:pre-wrap;word-break:break-word;margin:0;font-family:'Courier New',Courier,monospace;font-size:${fontSize};line-height:1.35;">${esc(receiptText)}</pre>
</body>
</html>`;
}

/**
 * encodeEFTPOSReceiptESCPOS — encode a raw EFTPOS receipt text block as ESC/POS
 * bytes for a thermal printer. The terminal already formatted the lines, so we
 * emit them verbatim, left-aligned, then feed + partial cut.
 *
 * @param {string} receiptText
 * @returns {Uint8Array}
 */
function encodeEFTPOSReceiptESCPOS(receiptText) {
  const buf = [];
  append(buf, ESC, 0x40);               // ESC @ — reset to defaults
  append(buf, ESC, 0x61, ALIGN_LEFT);   // ESC a 0 — left align
  const lines = String(receiptText ?? '').split(/\r?\n/);
  for (const line of lines) {
    append(buf, ...encodeText(line), LF);
  }
  append(buf, LF, LF, LF);              // feed 3 lines before cut
  append(buf, GS, 0x56, 0x42, 0x00);    // GS V — partial cut with feed
  return new Uint8Array(buf);
}

// ---------------------------------------------------------------------------
// ESC/POS encoder
// ---------------------------------------------------------------------------

/**
 * encodeBillESCPOS — encodes a bill as raw ESC/POS bytes for thermal printers.
 *
 * Supports 58mm (32 chars/line) and 80mm (48 chars/line) paper widths.
 * Returns a Uint8Array ready to send via USB bulk transfer.
 *
 * @param {object} order
 * @param {object} outlet
 * @param {number} paperWidth — 58 or 80 (mm)
 * @returns {Uint8Array}
 */
function encodeBillESCPOS(rawOrder, rawOutlet, paperWidth = 58) {
  const order = normalizeBill(rawOrder, rawOutlet);
  const { outlet } = order;
  const lineWidth  = paperWidth === 80 ? 48 : 32;
  const dividerStr = '-'.repeat(lineWidth);
  // Same region resolution as the HTML bill: outlet.region → order's AUD currency → IN.
  const auRegion   = order.isAU;
  const currency   = auRegion ? 'A$' : 'Rs';

  const outletName  = (outlet?.name ?? order?.outlet?.name ?? 'Restaurant').toUpperCase();
  const outletAddr  = outlet?.address ?? order?.outlet?.address ?? '';
  const outletPhone = outlet?.phone   ?? order?.outlet?.phone   ?? '';
  const items       = order?.order_items ?? [];

  const buf = [];

  // -- Initialize printer: ESC @ --
  append(buf, ESC, 0x40);                     // ESC @ — reset to defaults

  // ---- Header: outlet name (centered, double height) ----
  append(buf, ESC, 0x61, ALIGN_CENTER);        // ESC a 1 — center align
  append(buf, GS,  0x21, 0x11);               // GS ! 0x11 — double width + double height
  append(buf, ESC, 0x45, 1);                  // ESC E 1 — bold on
  append(buf, ...encodeText(outletName), LF);
  append(buf, GS,  0x21, 0x00);               // GS ! 0x00 — normal size
  append(buf, ESC, 0x45, 0);                  // ESC E 0 — bold off

  if (outletAddr) {
    append(buf, ...encodeText(outletAddr), LF);
  }
  if (outletPhone) {
    append(buf, ...encodeText(`Tel: ${outletPhone}`), LF);
  }
  const registration = auRegion ? outlet?.abn : outlet?.gstin;
  if (registration) append(buf, ...encodeText(`${auRegion ? 'ABN' : 'GSTIN'}: ${registration}`), LF);
  if (!auRegion && outlet?.fssai_number) append(buf, ...encodeText(`FSSAI: ${outlet.fssai_number}`), LF);
  append(buf, ...encodeText(dividerStr), LF);

  // ---- Title ----
  append(buf, ESC, 0x45, 1);                  // ESC E 1 — bold on
  append(buf, ...encodeText(registration ? 'TAX INVOICE' : 'BILL'), LF);
  append(buf, ESC, 0x45, 0);                  // ESC E 0 — bold off
  append(buf, ...encodeText(dividerStr), LF);

  // ---- Meta: left-aligned ----
  append(buf, ESC, 0x61, ALIGN_LEFT);          // ESC a 0 — left align
  append(buf, ...encodeText(`Bill: ${order?.invoice_number ?? order?.order_number ?? '#'}`), LF);
  append(buf, ...encodeText(`Date: ${formatDateTime(order?.created_at ?? new Date())}`), LF);
  append(buf, ...encodeText(`Table: ${order?.table?.table_number ?? 'N/A'}  Covers: ${order?.covers ?? 1}`), LF);
  if (order?.staff?.full_name) {
    append(buf, ...encodeText(`Cashier: ${order.staff.full_name}`), LF);
  }
  append(buf, ...encodeText(dividerStr), LF);

  // ---- Items ----
  for (const item of items) {
    const name  = (item.name ?? item.menu_item?.name ?? '').substring(0, lineWidth - 10);
    const qty   = item.quantity ?? 1;
    const total = `${currency} ${Number(item.item_total ?? 0).toFixed(2)}`;
    append(buf, ...encodeText(alignColumns(`${qty}x ${name}`, total, lineWidth)), LF);
    if (item.variant_name) {
      append(buf, ...encodeText(`  - ${item.variant_name}`), LF);
    }
  }

  append(buf, ...encodeText(dividerStr), LF);

  // ---- Totals ----
  const subtotal   = Number(order?.subtotal   ?? 0);
  const cgst       = Number(order?.cgst       ?? 0);
  const sgst       = Number(order?.sgst       ?? 0);
  const igst       = Number(order?.igst       ?? order?.gst ?? 0);
  const grandTotal = Number(order?.grand_total ?? 0);
  const isAU       = auRegion;

  append(buf, ...encodeText(alignColumns('Subtotal', `${currency} ${subtotal.toFixed(2)}`, lineWidth)), LF);

  if (isAU) {
    if (grandTotal > 0) {
      // AU keeps its flat 10% GST in the igst field — label it "GST (10%)", never "IGST".
      const auGst = igst > 0 ? igst : (Math.round(grandTotal * 100 / 11) / 100);
      append(buf, ...encodeText(alignColumns('GST (10%) incl.', `${currency} ${auGst.toFixed(2)}`, lineWidth)), LF);
    }
  } else {
    // Derive each component's printed rate from the order's real tax data.
    const taxBase = Number(order?.taxable_amount ?? subtotal);
    if (cgst > 0) append(buf, ...encodeText(alignColumns(taxLabel('CGST', order?.cgst_rate ?? order?.cgst_percent, cgst, taxBase), `${currency} ${cgst.toFixed(2)}`, lineWidth)), LF);
    if (sgst > 0) append(buf, ...encodeText(alignColumns(taxLabel('SGST', order?.sgst_rate ?? order?.sgst_percent, sgst, taxBase), `${currency} ${sgst.toFixed(2)}`, lineWidth)), LF);
    if (igst > 0) append(buf, ...encodeText(alignColumns(taxLabel('IGST', order?.igst_rate ?? order?.igst_percent, igst, taxBase), `${currency} ${igst.toFixed(2)}`, lineWidth)), LF);
  }

  for (const [label, amount] of billAdjustments(order)) {
    append(buf, ...encodeText(alignColumns(label, `${amount < 0 ? '-' : ''}${currency} ${Math.abs(amount).toFixed(2)}`, lineWidth)), LF);
  }

  append(buf, ...encodeText(dividerStr), LF);

  // Grand total — bold + large
  append(buf, ESC, 0x45, 1);                  // ESC E 1 — bold on
  append(buf, GS,  0x21, 0x11);               // GS ! 0x11 — double size
  append(buf, ...encodeText(alignColumns('TOTAL', `${currency} ${grandTotal.toFixed(2)}`, lineWidth)), LF);
  append(buf, GS,  0x21, 0x00);               // GS ! 0x00 — normal size
  append(buf, ESC, 0x45, 0);                  // ESC E 0 — bold off
  append(buf, ...encodeText(dividerStr), LF);

  // Payment / tenders — itemise each tender (and split sub-tenders) + balance.
  {
    const successfulPayments = (order?.payments || []).filter(p => (p.status ?? 'success') !== 'failed');
    const tenderLines = [];
    for (const p of successfulPayments) {
      if (p.method === 'split' && Array.isArray(p.splits) && p.splits.length) {
        for (const s of p.splits) tenderLines.push([String(s.method || 'split').toUpperCase(), Number(s.amount || 0)]);
      } else {
        tenderLines.push([String(p.method || '').toUpperCase(), Number(p.amount || 0)]);
      }
    }
    if (tenderLines.length) {
      const tendered = tenderLines.reduce((s, [, amt]) => s + amt, 0);
      const balanceDue = Math.max(grandTotal - tendered, 0);
      for (const [m, amt] of tenderLines) {
        append(buf, ...encodeText(alignColumns(m, `${currency} ${amt.toFixed(2)}`, lineWidth)), LF);
      }
      if (balanceDue > 0.009) {
        append(buf, ESC, 0x45, 1);
        append(buf, ...encodeText(alignColumns('BALANCE DUE', `${currency} ${balanceDue.toFixed(2)}`, lineWidth)), LF);
        append(buf, ESC, 0x45, 0);
      }
    } else if (order?.payment_method) {
      append(buf, ...encodeText(`Payment: ${order.payment_method}`), LF);
    }
  }

  // ---- Footer ----
  append(buf, ESC, 0x61, ALIGN_CENTER);        // ESC a 1 — center
  append(buf, LF);
  append(buf, ESC, 0x45, 1);                  // bold on
  append(buf, ...encodeText(receiptFooter(outletPrefs(order?.outlet_id || undefined))), LF);
  append(buf, ESC, 0x45, 0);                  // bold off
  append(buf, ...encodeText(`Order #${order?.order_number ?? ''}`), LF);
  append(buf, LF, LF, LF);                    // feed 3 lines before cut

  // ---- Cut: GS V 66 0 ----
  // GS V — select cut mode; 66 (0x42) = partial cut with feed; 0 = feed amount
  append(buf, GS, 0x56, 0x42, 0x00);

  return new Uint8Array(buf);
}

/**
 * Encode a JS string to Latin-1 bytes (covers most ASCII + basic symbols).
 * ESC/POS printers expect single-byte character encoding.
 */
function encodeText(str) {
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    // Map common Unicode chars to their ESC/POS approximate equivalents
    if (code === 0x20b9) { bytes.push(0x60); continue; } // ₹ → backtick (fallback)
    bytes.push(code > 0xff ? 0x3f : code);                // ? for non-Latin chars
  }
  return bytes;
}

// ---------------------------------------------------------------------------
// USB detection & send
// ---------------------------------------------------------------------------

/**
 * detectUSBPrinter — scans already-granted USB devices for known thermal printers.
 * Returns the first matching USBDevice, or null if none found / API unavailable.
 *
 * NOTE: To grant access the first time, call navigator.usb.requestDevice() from
 * a user gesture (button click). This function only checks already-granted devices.
 *
 * @returns {Promise<USBDevice|null>}
 */
async function detectUSBPrinter() {
  if (typeof navigator === 'undefined' || !navigator.usb) return null;
  try {
    const devices = await navigator.usb.getDevices();
    return devices.find((d) => THERMAL_VENDOR_IDS.includes(d.vendorId)) ?? null;
  } catch {
    return null;
  }
}

/**
 * printESCPOS — sends raw ESC/POS bytes to a USB thermal printer.
 *
 * Opens the device if not already open, claims interface 0, and performs
 * a bulk transfer OUT on endpoint 1 (standard for most thermal printers).
 *
 * @param {Uint8Array} data — ESC/POS byte array (e.g. from encodeBillESCPOS)
 * @returns {Promise<void>}
 * @throws if the device cannot be opened or transfer fails
 */
async function printESCPOS(data) {
  const device = await detectUSBPrinter();
  if (!device) throw new Error('No USB thermal printer detected');

  try {
    await device.open();
    if (device.configuration === null) await device.selectConfiguration(1);
    await device.claimInterface(0);
    // Endpoint number 1 is the bulk OUT endpoint on virtually all thermal printers
    await device.transferOut(1, data);
  } finally {
    try { await device.releaseInterface(0); } catch { /* ignore */ }
    try { await device.close(); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// Public print methods
// ---------------------------------------------------------------------------

/**
 * printBill — open a browser print dialog for a bill/receipt.
 *
 * Tries ESC/POS USB first (if a printer is detected). Falls back to browser
 * window.open() print dialog automatically.
 *
 * @param {object} order
 * @param {object} outlet
 * @param {object} options — { paperWidth, region, currency }
 */
function printBill(order, outlet, options = {}) {
  const html = generateBillHTML(order, outlet, options);

  // Electron: the preload bridge exposes printBill/printReceiptHTML — there
  // is no window.electron.print (checking for it silently fell through to a
  // browser iframe inside the desktop shell). Await the IPC and surface
  // failure instead of resolving as if printed.
  if (typeof window !== 'undefined' && window.electron?.printReceiptHTML) {
    return window.electron.printReceiptHTML(html, `Bill ${order?.invoice_number || ''}`)
      .then((r) => { if (r && r.success === false) throw new Error(r.error || 'Desktop print failed'); });
  }

  // Web USB ESC/POS: attempt thermal print, fall back to browser print.
  // Always returns a Promise so callers can .catch() print failures.
  return detectUSBPrinter().then((device) => {
    if (device) {
      const bytes = encodeBillESCPOS(order, outlet, options.paperWidth ?? 58);
      return printESCPOS(bytes).catch(() => _browserPrint(html));
    }
    return _browserPrint(html);
  }).catch(() => _browserPrint(html));
}

/**
 * printKOT — print a kitchen order ticket.
 *
 * Always uses browser print (KOTs don't need thermal ESC/POS formatting).
 *
 * @param {object} order
 * @param {Array}  kotItems
 * @param {string} kitchenStation
 * @param {object} outlet
 */
function printKOT(order, kotItems, kitchenStation, outlet) {
  const html = generateKOTHTML(order, kotItems, kitchenStation, outlet);

  if (typeof window !== 'undefined' && window.electron?.printReceiptHTML) {
    return window.electron.printReceiptHTML(html, 'KOT')
      .then((r) => { if (r && r.success === false) throw new Error(r.error || 'Desktop print failed'); });
  }

  return _browserPrint(html);
}

/**
 * printEFTPOSReceipt — print a raw EFTPOS receipt text block (the Tyro iClient
 * merchant/customer receipt). Mirrors printBill's output strategy: Electron IPC
 * → USB ESC/POS → browser print dialog. Graceful no-op when there is nothing to
 * print, so callers can fire it unconditionally.
 *
 * @param {string} receiptText — raw receipt text from the terminal / iClient
 * @param {object} [opts] — { paperWidth, copy: 'customer'|'merchant', merchantName }
 */
function printEFTPOSReceipt(receiptText, opts = {}) {
  // Graceful: no receipt string → nothing to do (e.g. terminal returned none).
  if (!receiptText || !String(receiptText).trim()) return Promise.resolve();
  const html = generateEFTPOSReceiptHTML(receiptText, opts);

  // Electron: the preload bridge exposes printReceiptHTML (there is no .print).
  if (typeof window !== 'undefined' && window.electron?.printReceiptHTML) {
    return window.electron.printReceiptHTML(html, 'EFTPOS receipt')
      .then((r) => { if (r && r.success === false) throw new Error(r.error || 'Desktop print failed'); });
  }

  // Web USB ESC/POS: attempt thermal print, fall back to browser on any error.
  return detectUSBPrinter().then((device) => {
    if (device) {
      const bytes = encodeEFTPOSReceiptESCPOS(receiptText);
      return printESCPOS(bytes).catch(() => _browserPrint(html));
    }
    return _browserPrint(html);
  }).catch(() => _browserPrint(html));
}

/**
 * _browserPrint — print HTML via a hidden iframe (no popup, so popup
 * blockers and post-await user-gesture loss cannot silently eat the print).
 * Resolves once the print dialog has been invoked; rejects if printing
 * is impossible so callers can warn the cashier instead of fake-succeeding.
 * @param {string} html
 * @returns {Promise<void>}
 */
function _browserPrint(html) {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.reject(new Error('Printing is not available in this environment'));
  }
  return new Promise((resolve, reject) => {
    const iframe = document.createElement('iframe');
    iframe.style.position = 'fixed';
    iframe.style.right = '0';
    iframe.style.bottom = '0';
    iframe.style.width = '0';
    iframe.style.height = '0';
    iframe.style.border = '0';
    iframe.setAttribute('aria-hidden', 'true');
    let settled = false;
    const cleanup = () => { setTimeout(() => iframe.remove(), 1000); };
    iframe.onload = () => {
      try {
        const win = iframe.contentWindow;
        if (!win) throw new Error('Print frame unavailable');
        win.focus();
        win.print();
        settled = true;
        cleanup();
        resolve();
      } catch (err) {
        cleanup();
        if (!settled) reject(err);
      }
    };
    iframe.onerror = () => { cleanup(); if (!settled) reject(new Error('Print frame failed to load')); };
    document.body.appendChild(iframe);
    const doc = iframe.contentWindow?.document;
    if (!doc) { cleanup(); reject(new Error('Print frame unavailable')); return; }
    doc.open();
    doc.write(html);
    doc.close();
  });
}

// ---------------------------------------------------------------------------
// Exported service object
// ---------------------------------------------------------------------------

export const PrintService = {
  /** Print a bill/receipt — tries ESC/POS USB then falls back to browser print */
  printBill,

  /** Print a KOT (Kitchen Order Ticket) via browser print */
  printKOT,

  /**
   * Print a raw EFTPOS receipt text block (Tyro merchant/customer receipt).
   * Tries ESC/POS USB then falls back to browser print; no-op if empty.
   */
  printEFTPOSReceipt,

  /** Generate EFTPOS receipt HTML string (useful for preview/PDF) */
  generateEFTPOSReceiptHTML,

  /** Encode an EFTPOS receipt text block as ESC/POS bytes */
  encodeEFTPOSReceiptESCPOS,

  /** Generate full receipt HTML string (useful for PDF or preview) */
  generateBillHTML,

  /** Generate KOT HTML string */
  generateKOTHTML,

  /** Check if a USB ESC/POS thermal printer is available via Web USB API */
  detectUSBPrinter,

  /**
   * Send raw ESC/POS bytes directly to a USB thermal printer.
   * Useful if you encode a custom layout with encodeBillESCPOS().
   */
  printESCPOS,

  /**
   * Encode a bill as ESC/POS bytes for 58mm or 80mm thermal paper.
   * Returns Uint8Array; pass to printESCPOS() or Electron IPC.
   */
  encodeBillESCPOS,
};
