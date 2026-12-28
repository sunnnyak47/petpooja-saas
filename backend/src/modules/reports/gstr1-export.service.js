/**
 * @fileoverview GSTR-1 export in the GSTN offline-tool JSON shape (+ CSV).
 *
 * ⚠️ NOT FILING-READY. This produces the B2B / B2CL / B2CS / HSN / doc-issue
 * sections from POS order data so a CA can review/import instead of
 * re-keying, but several GSTR-1 tables cannot be derived from this system
 * and must be completed/verified by the CA before upload:
 *   - CDNR/CDNUR (credit/debit notes): refunds/voids are not modelled as
 *     GST credit notes here — cancelled/voided orders are only counted in
 *     doc_issue, never netted against supplies.
 *   - EXP / SEZ / DE (exports), AT / ATADJ (advances), NIL (nil/exempt/
 *     non-GST summary), ECO supplies (Zomato/Swiggy TCS): not generated.
 *   - e-invoice IRN fields, shipping-bill data: absent.
 *   - `hash` and the exact offline-utility `version`: the GSTN utility
 *     regenerates/validates these on import; verify against the current
 *     utility version.
 *   - Buyer GSTINs are format-checked only, not verified as active on the
 *     GST portal; place of supply defaults to the outlet state for walk-ins.
 *   - Aggregator (Zomato/Swiggy) orders are included as ordinary B2C sales;
 *     the CA must reconcile ECO/TCS reporting for those channels.
 *   - Composition-scheme dealers file CMP-08/GSTR-4, not GSTR-1 — do not
 *     use this export for a composition outlet.
 * See GST_EXPORTS.md for the full CA-review checklist.
 *
 * @module modules/reports/gstr1-export.service
 */

const {
  round2, normaliseGstin, isValidGstinFormat, resolveSupplyType,
  splitTax, parseDateRange, toCsv,
} = require('./gst-common');
const { resolveOrderTaxSplit } = require('./gst-invoice.service');

/** B2C Large threshold: inter-state B2C invoice value above Rs. 2.5 lakh. */
const B2CL_THRESHOLD = 250000;

/** DD-MM-YYYY (GSTN invoice-date format) in the outlet timezone. */
function gstnDate(date, tz) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz || 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric',
    }).formatToParts(d);
    const get = (t) => parts.find((p) => p.type === t)?.value;
    return `${get('day')}-${get('month')}-${get('year')}`;
  } catch {
    return d.toISOString().slice(0, 10).split('-').reverse().join('-');
  }
}

/**
 * Per-rate item details for one invoice, GSTN `itms` shape. Taxable values
 * are net of the order discount (pro-rata), matching the invoice PDF.
 * @param {object} order - with order_items[]
 * @param {'intra'|'inter'} effectiveType
 * @returns {Array<{num:number, itm_det:object}>}
 */
function invoiceItems(order, effectiveType) {
  const items = (order.order_items || []).filter((i) => !i.is_deleted);
  const gross = items.reduce((a, i) => a + (Number(i.item_total) || 0), 0);
  const taxable = Number(order.taxable_amount) || gross;
  const factor = gross > 0 ? taxable / gross : 1;
  const byRate = new Map();
  for (const item of items) {
    const rate = Number(item.gst_rate) || 0;
    const row = byRate.get(rate) || { rt: rate, txval: 0, tax: 0 };
    row.txval += (Number(item.item_total) || 0) * factor;
    row.tax += Number(item.item_tax) || 0;
    byRate.set(rate, row);
  }
  return [...byRate.values()]
    .sort((a, b) => a.rt - b.rt)
    .map((row, idx) => {
      const split = splitTax(row.tax, effectiveType);
      return {
        num: idx + 1,
        itm_det: {
          rt: row.rt,
          txval: round2(row.txval),
          iamt: split.igst,
          camt: split.cgst,
          samt: split.sgst,
          csamt: 0, // cess is not tracked per item in this system
        },
      };
    });
}

/**
 * Aggregates orders into the GSTN GSTR-1 shape. Pure — no DB.
 * @param {Array<object>} orders - valid (non-cancelled) orders with
 *   order_items[] (+menu_item.hsn_code) and optional customer.gstin
 * @param {object} outlet - {gstin, state, timezone}
 * @param {object} period - {from, to} YYYY-MM-DD (fp derives from `to`)
 * @param {object} [opts] - {cancelledCount}
 * @returns {{gstn: object, warnings: string[], summary: object}}
 */
function aggregateGstr1(orders, outlet, period, opts = {}) {
  const warnings = [];
  const outletGstin = normaliseGstin(outlet?.gstin);
  if (!outletGstin) warnings.push('Outlet GSTIN is not set — gstin field is empty; GSTN will reject the file until it is filled.');
  else if (!isValidGstinFormat(outletGstin)) warnings.push('Outlet GSTIN does not match the 15-character format — verify in outlet settings.');

  const b2bByCtin = new Map();
  const b2clByPos = new Map();
  const b2csByKey = new Map();
  const hsnByKey = new Map();
  let invalidBuyerGstins = 0;
  let missingHsnLines = 0;
  let longInvoiceNumbers = 0;
  let taxMismatchOrders = 0;
  const invoiceNumbers = [];

  for (const order of orders) {
    const rawBuyerGstin = normaliseGstin(order.buyer_gstin || order.customer?.gstin);
    const buyerGstin = rawBuyerGstin && isValidGstinFormat(rawBuyerGstin)
      ? rawBuyerGstin : null;
    if (rawBuyerGstin && !buyerGstin) invalidBuyerGstins += 1;

    const supply = resolveSupplyType({
      outletGstin, outletState: outlet?.state,
      buyerGstin, buyerState: order.buyer_state,
      placeOfSupply: order.place_of_supply,
    });
    const { effectiveType, mismatch } = resolveOrderTaxSplit(order, supply);
    if (mismatch && buyerGstin) taxMismatchOrders += 1;

    const inum = String(order.invoice_number || order.order_number || '');
    if (inum.length > 16) longInvoiceNumbers += 1;
    invoiceNumbers.push(inum);
    const val = round2(order.grand_total);
    const pos = supply.placeOfSupplyCode || '';

    if (buyerGstin) {
      const entry = b2bByCtin.get(buyerGstin) || { ctin: buyerGstin, inv: [] };
      entry.inv.push({
        inum,
        idt: gstnDate(order.paid_at || order.created_at, outlet?.timezone),
        val,
        pos,
        rchrg: 'N',
        inv_typ: 'R',
        itms: invoiceItems(order, effectiveType),
      });
      b2bByCtin.set(buyerGstin, entry);
    } else if (effectiveType === 'inter' && val > B2CL_THRESHOLD) {
      const entry = b2clByPos.get(pos) || { pos, inv: [] };
      entry.inv.push({
        inum,
        idt: gstnDate(order.paid_at || order.created_at, outlet?.timezone),
        val,
        itms: invoiceItems(order, effectiveType),
      });
      b2clByPos.set(pos, entry);
    } else {
      for (const { itm_det: det } of invoiceItems(order, effectiveType)) {
        const splyTy = effectiveType === 'inter' ? 'INTER' : 'INTRA';
        const key = `${splyTy}|${det.rt}|${pos}`;
        const row = b2csByKey.get(key) || {
          sply_ty: splyTy, rt: det.rt, typ: 'OE', pos,
          txval: 0, iamt: 0, camt: 0, samt: 0, csamt: 0,
        };
        row.txval = round2(row.txval + det.txval);
        row.iamt = round2(row.iamt + det.iamt);
        row.camt = round2(row.camt + det.camt);
        row.samt = round2(row.samt + det.samt);
        b2csByKey.set(key, row);
      }
    }

    // HSN summary (Table 12) across all supplies.
    const items = (order.order_items || []).filter((i) => !i.is_deleted);
    const gross = items.reduce((a, i) => a + (Number(i.item_total) || 0), 0);
    const factor = gross > 0 ? (Number(order.taxable_amount) || gross) / gross : 1;
    for (const item of items) {
      const hsn = item.hsn_code || item.menu_item?.hsn_code || null;
      if (!hsn) missingHsnLines += 1;
      const rate = Number(item.gst_rate) || 0;
      const key = `${hsn || ''}|${rate}`;
      const row = hsnByKey.get(key) || {
        hsn_sc: hsn || '', desc: item.name || '', uqc: 'NOS',
        qty: 0, rt: rate, txval: 0, iamt: 0, camt: 0, samt: 0, csamt: 0,
      };
      const split = splitTax(item.item_tax, effectiveType);
      row.qty += Number(item.quantity) || 0;
      row.txval = round2(row.txval + (Number(item.item_total) || 0) * factor);
      row.iamt = round2(row.iamt + split.igst);
      row.camt = round2(row.camt + split.cgst);
      row.samt = round2(row.samt + split.sgst);
      hsnByKey.set(key, row);
    }
  }

  if (invalidBuyerGstins) {
    warnings.push(`${invalidBuyerGstins} order(s) had a buyer GSTIN that fails the 15-character format check and were reported as B2C — correct the GSTIN and re-export for B2B.`);
  }
  if (missingHsnLines) {
    warnings.push(`${missingHsnLines} item line(s) have no HSN/SAC code (hsn_sc is blank) — set HSN on the menu items (restaurant services: 9963) before filing.`);
  }
  if (longInvoiceNumbers) {
    warnings.push(`${longInvoiceNumbers} invoice number(s) exceed 16 characters, the GSTN limit — CA to confirm the series before upload.`);
  }
  if (taxMismatchOrders) {
    warnings.push(`${taxMismatchOrders} B2B order(s) were charged CGST/SGST or IGST inconsistent with the buyer GSTIN state — verify place of supply (see invoice notes).`);
  }

  const cancelledCount = Number(opts.cancelledCount) || 0;
  const sortedNumbers = [...invoiceNumbers].sort();
  const fp = period?.to
    ? `${period.to.slice(5, 7)}${period.to.slice(0, 4)}`
    : '';

  const gstn = {
    gstin: outletGstin || '',
    fp,
    // Offline-utility schema version label; the utility validates/regenerates
    // this (and `hash`, intentionally omitted) on import — CA to confirm the
    // current utility version accepts this file.
    version: 'GST3.2.2',
    b2b: [...b2bByCtin.values()],
    b2cl: [...b2clByPos.values()],
    b2cs: [...b2csByKey.values()].sort((a, b) => a.rt - b.rt),
    hsn: {
      data: [...hsnByKey.values()]
        .sort((a, b) => b.txval - a.txval)
        .map((row, idx) => ({ num: idx + 1, ...row })),
    },
    doc_issue: {
      doc_det: [{
        doc_num: 1,
        docs: [{
          num: 1,
          from: sortedNumbers[0] || '',
          to: sortedNumbers[sortedNumbers.length - 1] || '',
          totnum: invoiceNumbers.length + cancelledCount,
          cancel: cancelledCount,
          net_issue: invoiceNumbers.length,
        }],
      }],
    },
  };

  const summary = {
    orders: orders.length,
    b2bInvoices: gstn.b2b.reduce((a, e) => a + e.inv.length, 0),
    b2clInvoices: gstn.b2cl.reduce((a, e) => a + e.inv.length, 0),
    b2csRows: gstn.b2cs.length,
    hsnRows: gstn.hsn.data.length,
    cancelledCount,
  };
  return { gstn, warnings, summary };
}

/**
 * Flattened CSV of the same aggregation, one section per table, for CA
 * review in a spreadsheet (not a GSTN upload format).
 * @param {object} gstn - from aggregateGstr1
 * @returns {string}
 */
function gstr1ToCsv(gstn) {
  const rows = [];
  rows.push(['GSTR-1 export (CA review — not filing-ready)']);
  rows.push(['GSTIN', gstn.gstin, 'Return period (MMYYYY)', gstn.fp]);
  rows.push([]);
  rows.push(['B2B']);
  rows.push(['Buyer GSTIN', 'Invoice No', 'Invoice Date', 'Invoice Value', 'Place of Supply',
    'Reverse Charge', 'Rate %', 'Taxable Value', 'IGST', 'CGST', 'SGST', 'Cess']);
  for (const entry of gstn.b2b) {
    for (const inv of entry.inv) {
      for (const { itm_det: d } of inv.itms) {
        rows.push([entry.ctin, inv.inum, inv.idt, inv.val, inv.pos, inv.rchrg,
          d.rt, d.txval, d.iamt, d.camt, d.samt, d.csamt]);
      }
    }
  }
  rows.push([]);
  rows.push(['B2C Large (inter-state, invoice value > Rs. 2,50,000)']);
  rows.push(['Place of Supply', 'Invoice No', 'Invoice Date', 'Invoice Value',
    'Rate %', 'Taxable Value', 'IGST', 'CGST', 'SGST', 'Cess']);
  for (const entry of gstn.b2cl) {
    for (const inv of entry.inv) {
      for (const { itm_det: d } of inv.itms) {
        rows.push([entry.pos, inv.inum, inv.idt, inv.val,
          d.rt, d.txval, d.iamt, d.camt, d.samt, d.csamt]);
      }
    }
  }
  rows.push([]);
  rows.push(['B2C Small']);
  rows.push(['Supply Type', 'Place of Supply', 'Rate %', 'Taxable Value',
    'IGST', 'CGST', 'SGST', 'Cess']);
  for (const r of gstn.b2cs) {
    rows.push([r.sply_ty, r.pos, r.rt, r.txval, r.iamt, r.camt, r.samt, r.csamt]);
  }
  rows.push([]);
  rows.push(['HSN Summary']);
  rows.push(['HSN/SAC', 'Description', 'UQC', 'Qty', 'Rate %', 'Taxable Value',
    'IGST', 'CGST', 'SGST', 'Cess']);
  for (const h of gstn.hsn.data) {
    rows.push([h.hsn_sc, h.desc, h.uqc, h.qty, h.rt, h.txval, h.iamt, h.camt, h.samt, h.csamt]);
  }
  rows.push([]);
  rows.push(['Documents Issued']);
  rows.push(['From', 'To', 'Total Number', 'Cancelled', 'Net Issued']);
  for (const det of gstn.doc_issue.doc_det) {
    for (const doc of det.docs) {
      rows.push([doc.from, doc.to, doc.totnum, doc.cancel, doc.net_issue]);
    }
  }
  return toCsv(rows);
}

/**
 * Fetches orders for one outlet/range and aggregates. Caller must
 * tenant-verify outletId first (routes do).
 * @param {object} prisma
 * @param {string} outletId
 * @param {string} [from]
 * @param {string} [to]
 * @param {string} [tz]
 * @returns {Promise<{gstn:object, warnings:string[], summary:object, range:object}>}
 */
async function fetchGstr1Export(prisma, outletId, from, to, tz) {
  const range = parseDateRange(from, to, tz);
  const outlet = await prisma.outlet.findUnique({
    where: { id: outletId },
    select: { gstin: true, state: true, timezone: true, name: true },
  });
  const where = {
    outlet_id: outletId,
    is_deleted: false,
    created_at: { gte: range.start, lt: range.end },
  };
  const [orders, cancelledCount] = await Promise.all([
    prisma.order.findMany({
      where: { ...where, status: { notIn: ['cancelled', 'voided'] } },
      select: {
        order_number: true, invoice_number: true, created_at: true, paid_at: true,
        subtotal: true, taxable_amount: true, cgst: true, sgst: true, igst: true,
        total_tax: true, grand_total: true,
        buyer_gstin: true, buyer_state: true, place_of_supply: true,
        customer: { select: { gstin: true } },
        order_items: {
          where: { is_deleted: false },
          select: {
            name: true, quantity: true, item_total: true, item_tax: true,
            gst_rate: true, hsn_code: true,
            menu_item: { select: { hsn_code: true } },
          },
        },
      },
      orderBy: { created_at: 'asc' },
      take: 20000,
    }),
    prisma.order.count({
      where: { ...where, status: { in: ['cancelled', 'voided'] } },
    }),
  ]);
  const result = aggregateGstr1(orders, outlet || {}, range, { cancelledCount });
  return { ...result, range: { from: range.from, to: range.to }, outletName: outlet?.name || null };
}

module.exports = {
  B2CL_THRESHOLD,
  aggregateGstr1,
  gstr1ToCsv,
  fetchGstr1Export,
  gstnDate,
};
