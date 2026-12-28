/**
 * @fileoverview Server-side GST tax-invoice PDF for a single order.
 *
 * Builds a plain invoice model from the stored order (the tax actually
 * charged at billing is authoritative — see buildInvoiceModel) and renders
 * it with pdfkit. Fetching is tenant-scoped: an order is only readable by
 * its own outlet / head office (super_admin excepted), mirroring the
 * cross-tenant guards in reports.routes.js and gstr.controller.js.
 *
 * CA-review caveats (also in GST_EXPORTS.md): this is a tax invoice layout,
 * not an e-invoice (no IRN/QR — see accounting/einvoice.service), reverse
 * charge is always 'N', and B2B details only appear when a buyer GSTIN was
 * captured on the order/customer.
 *
 * @module modules/reports/gst-invoice.service
 */

const {
  round2, toPaise, toMajor, normaliseGstin, isValidGstinFormat,
  resolveSupplyType, splitTax, amountInWordsIndian, formatIndianNumber,
} = require('./gst-common');
const { ForbiddenError, NotFoundError } = require('../../utils/errors');

/** DD-MMM-YYYY in the outlet timezone (invoice date). */
function formatInvoiceDate(date, tz) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: tz || 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric',
    }).format(d).replace(/ /g, '-');
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

/** Composes a one-line address from outlet/customer-address parts. */
function composeAddress(parts) {
  return parts.filter((p) => p && String(p).trim()).join(', ');
}


/**
 * Resolves an order's CGST/SGST/IGST split. Stored values (tax actually
 * charged) win; when nothing was stored but total_tax > 0 the split is
 * derived from the supply type. Shared by the invoice PDF and GSTR-1 export
 * so both always agree.
 * @param {object} order
 * @param {object} supply - from gst-common resolveSupplyType
 * @returns {{taxSplit:object, taxSource:string, effectiveType:string, mismatch:boolean}}
 */
function resolveOrderTaxSplit(order, supply) {
  const stored = {
    cgst: round2(order.cgst), sgst: round2(order.sgst), igst: round2(order.igst),
  };
  const storedSum = round2(stored.cgst + stored.sgst + stored.igst);
  const totalTax = round2(order.total_tax);
  if (storedSum > 0) {
    const effectiveType = stored.igst > 0 ? 'inter' : 'intra';
    return {
      taxSplit: stored, taxSource: 'stored', effectiveType,
      mismatch: effectiveType !== supply.supplyType,
    };
  }
  if (totalTax > 0) {
    return {
      taxSplit: splitTax(totalTax, supply.supplyType), taxSource: 'derived',
      effectiveType: supply.supplyType, mismatch: false,
    };
  }
  return {
    taxSplit: { cgst: 0, sgst: 0, igst: 0 }, taxSource: 'none',
    effectiveType: supply.supplyType, mismatch: false,
  };
}

/**
 * Builds the invoice model from a loaded order + outlet (+ optional customer).
 * Pure — the PDF renderer and tests consume this shape.
 *
 * Tax authority rule: the CGST/SGST/IGST stored on the order (what the guest
 * was actually charged) wins. Only when nothing was stored but total_tax > 0
 * is the split derived from state codes (intra -> CGST+SGST, inter -> IGST).
 * If the stored split disagrees with the place of supply implied by a buyer
 * GSTIN captured later, the invoice still shows the charged tax and carries
 * a warning note — silently re-splitting would falsify the bill.
 *
 * @param {object} order - Order row with order_items[] (menu_item.hsn_code ok)
 * @param {object} outlet - Outlet row (name, address, gstin, fssai_number…)
 * @param {object} [customer] - Customer row (full_name, gstin, addresses[])
 * @returns {object} invoice model
 */
function buildInvoiceModel(order, outlet, customer) {
  const notes = [];
  const buyerGstin = normaliseGstin(order.buyer_gstin || customer?.gstin);
  const buyerState = order.buyer_state || null;
  const supply = resolveSupplyType({
    outletGstin: outlet?.gstin,
    outletState: outlet?.state,
    buyerGstin,
    buyerState,
    placeOfSupply: order.place_of_supply,
  });

  const totalTax = round2(order.total_tax);
  const { taxSplit, taxSource, effectiveType, mismatch } = resolveOrderTaxSplit(order, supply);
  if (buyerGstin && mismatch) {
    notes.push(
      'Tax was charged as '
      + (effectiveType === 'inter' ? 'IGST' : 'CGST/SGST')
      + ' at billing, but the buyer GSTIN implies '
      + (supply.supplyType === 'inter' ? 'inter-state (IGST)' : 'intra-state (CGST/SGST)')
      + ' supply. Verify place of supply before filing.'
    );
  }

  const subtotal = round2(order.subtotal);
  const discount = round2((Number(order.discount_amount) || 0) + (Number(order.loyalty_discount) || 0));
  const taxable = round2(order.taxable_amount) || round2(Math.max(subtotal - discount, 0));
  const roundOff = round2(order.round_off);
  const grandTotal = round2(order.grand_total)
    || round2(taxable + totalTax + roundOff);

  // Line taxable values are net of the order-level discount (allocated
  // pro-rata in paise, remainder on the largest line) so lines, tax summary
  // and order totals reconcile.
  const rawItems = (order.order_items || []).filter((i) => !i.is_deleted);
  const grossPaise = rawItems.map((i) => toPaise(i.item_total));
  const grossSum = grossPaise.reduce((a, b) => a + b, 0);
  const taxablePaiseTotal = toPaise(taxable);
  const lineTaxablePaise = grossPaise.map((g) => (
    grossSum > 0 ? Math.round((g * taxablePaiseTotal) / grossSum) : 0
  ));
  if (lineTaxablePaise.length) {
    const drift = taxablePaiseTotal - lineTaxablePaise.reduce((a, b) => a + b, 0);
    if (drift !== 0) {
      const idx = grossPaise.indexOf(Math.max(...grossPaise));
      lineTaxablePaise[idx] += drift;
    }
  }

  const items = rawItems.map((item, idx) => {
    const rate = Number(item.gst_rate) || 0;
    const itemTax = round2(item.item_tax);
    const split = splitTax(itemTax, effectiveType);
    return {
      name: item.variant_name ? `${item.name} (${item.variant_name})` : item.name,
      hsn: item.hsn_code || item.menu_item?.hsn_code || null,
      quantity: Number(item.quantity) || 0,
      unitPrice: round2((Number(item.unit_price) || 0) + (Number(item.variant_price) || 0)),
      taxable: toMajor(lineTaxablePaise[idx]),
      gstRate: rate,
      cgst: split.cgst,
      sgst: split.sgst,
      igst: split.igst,
      totalTax: itemTax,
      amount: round2(toMajor(lineTaxablePaise[idx]) + itemTax),
    };
  });

  // Rate-wise tax summary (GST invoice requirement).
  const summaryMap = new Map();
  for (const item of items) {
    const row = summaryMap.get(item.gstRate) || {
      rate: item.gstRate, taxable: 0, cgst: 0, sgst: 0, igst: 0, totalTax: 0,
    };
    row.taxable = round2(row.taxable + item.taxable);
    row.cgst = round2(row.cgst + item.cgst);
    row.sgst = round2(row.sgst + item.sgst);
    row.igst = round2(row.igst + item.igst);
    row.totalTax = round2(row.totalTax + item.totalTax);
    summaryMap.set(item.gstRate, row);
  }
  const taxSummary = [...summaryMap.values()].sort((a, b) => a.rate - b.rate);

  const sellerGstin = normaliseGstin(outlet?.gstin);
  if (!sellerGstin) notes.push('Outlet GSTIN is not set in outlet settings — add it before issuing B2B invoices.');
  else if (!isValidGstinFormat(sellerGstin)) notes.push('Outlet GSTIN on file does not match the 15-character GSTIN format — verify it in outlet settings.');
  if (buyerGstin && !isValidGstinFormat(buyerGstin)) {
    notes.push('Buyer GSTIN does not match the 15-character GSTIN format — verify before claiming/reporting B2B.');
  }

  const defaultAddress = (customer?.addresses || []).find((a) => a.is_default)
    || (customer?.addresses || [])[0];

  return {
    seller: {
      name: outlet?.name || 'Restaurant',
      address: composeAddress([
        outlet?.address_line1, outlet?.address_line2, outlet?.city,
        outlet?.state, outlet?.pincode,
      ]),
      gstin: sellerGstin,
      fssai: outlet?.fssai_number || null,
      phone: outlet?.phone || null,
      email: outlet?.email || null,
      state: outlet?.state || null,
    },
    buyer: {
      name: order.customer_name || customer?.full_name || 'Walk-in Customer',
      gstin: buyerGstin,
      state: buyerState,
      phone: order.customer_phone || customer?.phone || null,
      address: order.delivery_address || (defaultAddress
        ? composeAddress([
          defaultAddress.address_line1, defaultAddress.address_line2,
          defaultAddress.city, defaultAddress.state, defaultAddress.pincode,
        ])
        : null),
      isB2B: !!buyerGstin,
    },
    invoice: {
      number: order.invoice_number || order.order_number,
      date: formatInvoiceDate(order.paid_at || order.created_at, outlet?.timezone),
      orderNumber: order.order_number,
      orderType: order.order_type || null,
      supplyType: effectiveType,
      placeOfSupply: supply.placeOfSupply,
      reverseCharge: 'N',
      taxSource,
    },
    items,
    taxSummary,
    totals: {
      subtotal, discount, taxable,
      cgst: taxSplit.cgst, sgst: taxSplit.sgst, igst: taxSplit.igst,
      totalTax, roundOff, grandTotal,
    },
    amountInWords: amountInWordsIndian(grandTotal),
    footer: outlet?.bill_footer || null,
    notes,
  };
}

/**
 * Tenant guard for one order. Fail-closed: a caller whose outlet/head-office
 * cannot be matched to the order's outlet is denied (super_admin excepted).
 * @param {object} user - req.user ({role, outlet_id, head_office_id})
 * @param {object} order - order with outlet_id and outlet.head_office_id
 * @throws {ForbiddenError}
 */
function assertOrderAccess(user, order) {
  if (!user) throw new ForbiddenError('Authentication required');
  if (user.role === 'super_admin') return;
  const orderHeadOfficeId = order.outlet?.head_office_id || null;
  if (user.role !== 'owner' && user.outlet_id && order.outlet_id !== user.outlet_id) {
    throw new ForbiddenError('Access denied: that order belongs to another outlet.');
  }
  if (user.head_office_id && orderHeadOfficeId
    && user.head_office_id !== orderHeadOfficeId) {
    throw new ForbiddenError('Access denied: that order belongs to another account.');
  }
  const verified = (user.outlet_id && order.outlet_id === user.outlet_id)
    || (user.head_office_id && orderHeadOfficeId
      && user.head_office_id === orderHeadOfficeId);
  if (!verified) {
    throw new ForbiddenError('Access denied: cannot verify access to that order.');
  }
}

/**
 * Loads an order with everything the invoice needs and tenant-checks it.
 * @param {object} prisma
 * @param {string} orderId
 * @param {object} user - req.user
 * @returns {Promise<object>} invoice model (see buildInvoiceModel)
 */
async function getInvoiceModel(prisma, orderId, user) {
  const order = await prisma.order.findFirst({
    where: { id: orderId, is_deleted: false },
    include: {
      outlet: true,
      customer: {
        include: {
          addresses: { where: { is_deleted: false }, orderBy: { is_default: 'desc' } },
        },
      },
      order_items: {
        where: { is_deleted: false },
        include: { menu_item: { select: { hsn_code: true } } },
        orderBy: { created_at: 'asc' },
      },
    },
  });
  if (!order) throw new NotFoundError('Order not found');
  assertOrderAccess(user, order);
  return buildInvoiceModel(order, order.outlet, order.customer);
}

/**
 * Renders the invoice model to a PDF Buffer (A4, pdfkit).
 * Amounts print as "Rs." — pdfkit's built-in Helvetica has no rupee glyph.
 * @param {object} model - from buildInvoiceModel
 * @returns {Promise<Buffer>}
 */
function renderInvoicePdf(model) {
  const PDFDocument = require('pdfkit');
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4', margin: 40,
      info: { Title: `Tax Invoice ${model.invoice.number}`, Author: model.seller.name },
    });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const left = 40;
    const right = 555; // A4 width 595 - margin 40
    const width = right - left;
    const money = (n) => formatIndianNumber(n);
    const inter = model.invoice.supplyType === 'inter';

    // ── Header ──
    doc.font('Helvetica-Bold').fontSize(16).text('TAX INVOICE', left, 40, { width, align: 'center' });
    doc.font('Helvetica').fontSize(8)
      .text(model.buyer.isB2B ? '(B2B)' : '(B2C)', left, 60, { width, align: 'center' });

    let y = 82;
    doc.font('Helvetica-Bold').fontSize(13).text(model.seller.name, left, y);
    y = doc.y + 2;
    doc.font('Helvetica').fontSize(9);
    if (model.seller.address) { doc.text(model.seller.address, left, y, { width: 300 }); y = doc.y + 1; }
    const sellerIds = [
      model.seller.gstin ? `GSTIN: ${model.seller.gstin}` : null,
      model.seller.fssai ? `FSSAI: ${model.seller.fssai}` : null,
      model.seller.phone ? `Phone: ${model.seller.phone}` : null,
      model.seller.email ? `Email: ${model.seller.email}` : null,
    ].filter(Boolean);
    for (const line of sellerIds) { doc.text(line, left, y); y = doc.y + 1; }

    // Invoice meta, top-right.
    const metaX = 375;
    let metaY = 82;
    const meta = [
      ['Invoice No:', model.invoice.number],
      ['Invoice Date:', model.invoice.date],
      ['Order No:', model.invoice.orderNumber],
      ['Place of Supply:', model.invoice.placeOfSupply || '-'],
      ['Reverse Charge:', model.invoice.reverseCharge],
    ];
    doc.fontSize(9);
    for (const [label, value] of meta) {
      doc.font('Helvetica-Bold').text(label, metaX, metaY, { width: 95 });
      doc.font('Helvetica').text(String(value ?? '-'), metaX + 95, metaY, { width: 85 });
      metaY += 13;
    }
    y = Math.max(y, metaY) + 8;

    // ── Buyer ──
    doc.moveTo(left, y).lineTo(right, y).strokeColor('#999999').stroke();
    y += 6;
    doc.font('Helvetica-Bold').fontSize(10).text('Bill To:', left, y);
    y = doc.y + 1;
    doc.font('Helvetica').fontSize(9).text(model.buyer.name, left, y);
    y = doc.y + 1;
    if (model.buyer.address) { doc.text(model.buyer.address, left, y, { width: 320 }); y = doc.y + 1; }
    if (model.buyer.gstin) { doc.text(`GSTIN: ${model.buyer.gstin}`, left, y); y = doc.y + 1; }
    if (model.buyer.phone) { doc.text(`Phone: ${model.buyer.phone}`, left, y); y = doc.y + 1; }
    y += 6;

    // ── Items table ──
    // Columns adapt: inter-state shows one IGST column, intra CGST+SGST.
    const cols = inter
      ? [
        { label: '#', w: 22, align: 'left' }, { label: 'Item', w: 168, align: 'left' },
        { label: 'HSN/SAC', w: 52, align: 'left' }, { label: 'Qty', w: 32, align: 'right' },
        { label: 'Rate', w: 55, align: 'right' }, { label: 'Taxable', w: 62, align: 'right' },
        { label: 'GST%', w: 36, align: 'right' }, { label: 'IGST', w: 48, align: 'right' },
        { label: 'Amount', w: 40, align: 'right' },
      ]
      : [
        { label: '#', w: 22, align: 'left' }, { label: 'Item', w: 148, align: 'left' },
        { label: 'HSN/SAC', w: 52, align: 'left' }, { label: 'Qty', w: 32, align: 'right' },
        { label: 'Rate', w: 52, align: 'right' }, { label: 'Taxable', w: 60, align: 'right' },
        { label: 'GST%', w: 34, align: 'right' }, { label: 'CGST', w: 42, align: 'right' },
        { label: 'SGST', w: 42, align: 'right' }, { label: 'Amount', w: 31, align: 'right' },
      ];
    // Normalise column widths to the printable width.
    const scale = width / cols.reduce((a, c) => a + c.w, 0);
    cols.forEach((c) => { c.w = Math.floor(c.w * scale); });
    cols[1].w += width - cols.reduce((a, c) => a + c.w, 0);

    const drawHeader = (yy) => {
      doc.rect(left, yy, width, 16).fill('#0f172a');
      doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(8);
      let x = left;
      for (const col of cols) {
        doc.text(col.label, x + 3, yy + 4, { width: col.w - 6, align: col.align, lineBreak: false });
        x += col.w;
      }
      doc.fillColor('#000000');
      return yy + 16;
    };

    y = drawHeader(y);
    doc.font('Helvetica').fontSize(8.5);
    model.items.forEach((item, idx) => {
      const cells = inter
        ? [String(idx + 1), item.name, item.hsn || '-', String(item.quantity),
          money(item.unitPrice), money(item.taxable), String(item.gstRate),
          money(item.igst), money(item.amount)]
        : [String(idx + 1), item.name, item.hsn || '-', String(item.quantity),
          money(item.unitPrice), money(item.taxable), String(item.gstRate),
          money(item.cgst), money(item.sgst), money(item.amount)];
      const nameHeight = doc.heightOfString(item.name, { width: cols[1].w - 6 });
      const rowHeight = Math.max(14, nameHeight + 5);
      if (y + rowHeight > 770) {
        doc.addPage();
        y = drawHeader(40);
        doc.font('Helvetica').fontSize(8.5);
      }
      let x = left;
      cells.forEach((cell, ci) => {
        doc.text(cell, x + 3, y + 3, { width: cols[ci].w - 6, align: cols[ci].align });
        x += cols[ci].w;
      });
      y += rowHeight;
      doc.moveTo(left, y).lineTo(right, y).strokeColor('#e5e7eb').stroke();
    });

    // ── Totals ──
    y += 8;
    if (y > 690) { doc.addPage(); y = 40; }
    const t = model.totals;
    const totalRows = [
      ['Subtotal', money(t.subtotal)],
      ...(t.discount > 0 ? [['Discount', `-${money(t.discount)}`]] : []),
      ['Taxable Value', money(t.taxable)],
      ...(inter
        ? [['IGST', money(t.igst)]]
        : [['CGST', money(t.cgst)], ['SGST', money(t.sgst)]]),
      ...(t.roundOff !== 0 ? [['Round Off', money(t.roundOff)]] : []),
    ];
    const totalsX = 355;
    doc.fontSize(9);
    for (const [label, value] of totalRows) {
      doc.font('Helvetica').text(label, totalsX, y, { width: 110 });
      doc.text(value, totalsX + 110, y, { width: 90, align: 'right' });
      y += 14;
    }
    doc.moveTo(totalsX, y).lineTo(right, y).strokeColor('#999999').stroke();
    y += 4;
    doc.font('Helvetica-Bold').fontSize(11)
      .text('Grand Total (Rs.)', totalsX, y, { width: 110 });
    doc.text(money(t.grandTotal), totalsX + 110, y, { width: 90, align: 'right' });
    y += 20;

    // ── Amount in words + tax summary ──
    doc.font('Helvetica-Bold').fontSize(9).text('Amount in Words:', left, y);
    y = doc.y + 1;
    doc.font('Helvetica').fontSize(9).text(model.amountInWords, left, y, { width });
    y = doc.y + 10;

    doc.font('Helvetica-Bold').fontSize(9).text('Tax Summary', left, y);
    y = doc.y + 3;
    doc.font('Helvetica').fontSize(8.5);
    const summaryHeader = inter
      ? 'GST Rate    Taxable Value    IGST    Total Tax'
      : 'GST Rate    Taxable Value    CGST    SGST    Total Tax';
    doc.text(summaryHeader, left, y);
    y = doc.y + 2;
    for (const row of model.taxSummary) {
      const line = inter
        ? `${row.rate}%    ${money(row.taxable)}    ${money(row.igst)}    ${money(row.totalTax)}`
        : `${row.rate}%    ${money(row.taxable)}    ${money(row.cgst)}    ${money(row.sgst)}    ${money(row.totalTax)}`;
      doc.text(line, left, y);
      y = doc.y + 2;
    }
    y += 8;

    for (const note of model.notes) {
      doc.font('Helvetica-Oblique').fontSize(8).fillColor('#b45309')
        .text(`Note: ${note}`, left, y, { width });
      doc.fillColor('#000000');
      y = doc.y + 3;
    }
    if (model.footer) {
      doc.font('Helvetica').fontSize(8.5).text(model.footer, left, y, { width, align: 'center' });
      y = doc.y + 3;
    }
    doc.font('Helvetica').fontSize(8).fillColor('#666666')
      .text('This is a computer-generated invoice.', left, y, { width, align: 'center' });

    doc.end();
  });
}

module.exports = {
  resolveOrderTaxSplit,
  buildInvoiceModel,
  assertOrderAccess,
  getInvoiceModel,
  renderInvoicePdf,
  formatInvoiceDate,
};
