/**
 * @fileoverview Excel (.xlsx) report exports — sales (daily), item-wise,
 * payment-mode and GST summary — built with exceljs.
 *
 * Aggregation is pure (rows in, rows out) and separated from the DB fetch so
 * it is unit-testable; the workbook builder takes aggregated rows and returns
 * a Buffer. Money cells are real numbers with an Indian-format number mask
 * so Excel can sum them.
 *
 * @module modules/reports/excel-export.service
 */

const { dropMirroredRefunds } = require('../orders/payment-totals');
const { round2, parseDateRange } = require('./gst-common');
const { dayKeyInTz, classifyPaymentMethod } = require('./report-helpers');

/** Hard cap per export so one request cannot scan unbounded history. */
const MAX_ORDERS = 20000;
const EXPORT_TYPES = ['all', 'sales', 'items', 'payments', 'gst'];

/**
 * Daily sales rows from orders (bucketed on the outlet-local day).
 * @param {Array<object>} orders
 * @param {string} [tz]
 * @returns {Array<object>} sorted by date
 */
function aggregateSales(orders, tz) {
  const byDay = new Map();
  for (const o of orders) {
    const date = dayKeyInTz(o.created_at, tz);
    if (!date) continue;
    const row = byDay.get(date) || {
      date, orders: 0, gross: 0, discount: 0, taxable: 0,
      cgst: 0, sgst: 0, igst: 0, totalTax: 0, grandTotal: 0,
    };
    row.orders += 1;
    row.gross += Number(o.subtotal) || 0;
    row.discount += (Number(o.discount_amount) || 0) + (Number(o.loyalty_discount) || 0);
    row.taxable += Number(o.taxable_amount) || 0;
    row.cgst += Number(o.cgst) || 0;
    row.sgst += Number(o.sgst) || 0;
    row.igst += Number(o.igst) || 0;
    row.totalTax += Number(o.total_tax) || 0;
    row.grandTotal += Number(o.grand_total) || 0;
    byDay.set(date, row);
  }
  return [...byDay.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((r) => ({
      ...r,
      gross: round2(r.gross), discount: round2(r.discount), taxable: round2(r.taxable),
      cgst: round2(r.cgst), sgst: round2(r.sgst), igst: round2(r.igst),
      totalTax: round2(r.totalTax), grandTotal: round2(r.grandTotal),
    }));
}

/**
 * Item-wise rows grouped by item name + HSN + GST rate.
 * @param {Array<object>} orderItems - with menu_item.hsn_code when available
 * @returns {Array<object>} sorted by gross desc
 */
function aggregateItems(orderItems) {
  const byItem = new Map();
  for (const item of orderItems) {
    const hsn = item.hsn_code || item.menu_item?.hsn_code || null;
    const rate = Number(item.gst_rate) || 0;
    const key = `${item.name}|${hsn || ''}|${rate}`;
    const row = byItem.get(key) || {
      item: item.name, hsn, gstRate: rate, quantity: 0, gross: 0, tax: 0,
    };
    row.quantity += Number(item.quantity) || 0;
    row.gross += Number(item.item_total) || 0;
    row.tax += Number(item.item_tax) || 0;
    byItem.set(key, row);
  }
  return [...byItem.values()]
    .map((r) => ({ ...r, gross: round2(r.gross), tax: round2(r.tax) }))
    .sort((a, b) => b.gross - a.gross);
}

/**
 * Payment-mode rows. Split payments count by split (parent row is not
 * double-counted); only successful payments/splits should be passed in.
 * @param {Array<object>} payments - with splits[]
 * @returns {Array<object>} sorted by amount desc
 */
function aggregatePayments(payments) {
  const byMethod = new Map();
  const add = (method, amount) => {
    const raw = String(method || 'unknown');
    const row = byMethod.get(raw) || {
      method: raw, bucket: classifyPaymentMethod(raw), transactions: 0, amount: 0,
    };
    row.transactions += 1;
    row.amount += Number(amount) || 0;
    byMethod.set(raw, row);
  };
  for (const payment of payments) {
    const refund = Number(payment.refund_amount) || 0;
    if (payment.status === 'refunded') {
      const magnitude = refund > 0 ? refund : -(Number(payment.amount) || 0);
      if (magnitude > 0) add(payment.method, -magnitude);
      continue;
    }
    const splits = (payment.splits || []).filter((s) => !s.is_deleted);
    if (splits.length) {
      // Allocate any refund across split legs pro-rata (last leg takes the
      // rounding remainder) so the sheet nets to money actually kept.
      const splitTotal = splits.reduce((a, x) => a + (Number(x.amount) || 0), 0);
      let remaining = refund;
      splits.forEach((split, idx) => {
        const raw = Number(split.amount) || 0;
        const share = idx === splits.length - 1 ? remaining
          : (splitTotal > 0 ? Math.round((raw / splitTotal) * refund * 100) / 100 : 0);
        remaining = Math.round((remaining - share) * 100) / 100;
        add(split.method, raw - share);
      });
    } else {
      add(payment.method, (Number(payment.amount) || 0) - refund);
    }
  }
  return [...byMethod.values()]
    .map((r) => ({ ...r, amount: round2(r.amount) }))
    .sort((a, b) => b.amount - a.amount);
}

/**
 * GST summary: rate-wise and HSN-wise taxable/tax. An order whose stored
 * IGST > 0 attributes its item tax to IGST; otherwise CGST/SGST halves —
 * same convention as reports.service getGstDetailedReport.
 * @param {Array<object>} orders - with order_items[]
 * @returns {{byRate: Array<object>, byHsn: Array<object>}}
 */
function aggregateGst(orders) {
  const byRate = new Map();
  const byHsn = new Map();
  for (const order of orders) {
    const inter = (Number(order.igst) || 0) > 0;
    // Item rows are pre-discount: allocate order discount/tax pro-rata so
    // the GST sheet foots to the Sales sheet (taxable_amount / total_tax).
    const items = order.order_items || [];
    const grossSum = items.reduce((a, i) => a + (Number(i.item_total) || 0), 0);
    const taxSum = items.reduce((a, i) => a + (Number(i.item_tax) || 0), 0);
    const orderTaxable = Number(order.taxable_amount) || (grossSum - (Number(order.discount_amount) || 0));
    const taxableRatio = grossSum > 0 ? orderTaxable / grossSum : 1;
    const taxRatio = taxSum > 0 ? (Number(order.total_tax) || 0) / taxSum : 1;
    for (const item of items) {
      const rate = Number(item.gst_rate) || 0;
      const tax = (Number(item.item_tax) || 0) * taxRatio;
      const taxable = (Number(item.item_total) || 0) * taxableRatio;
      const cgst = inter ? 0 : tax / 2;
      const sgst = inter ? 0 : tax / 2;
      const igst = inter ? tax : 0;

      const r = byRate.get(rate) || { rate, taxable: 0, cgst: 0, sgst: 0, igst: 0, totalTax: 0 };
      r.taxable += taxable; r.cgst += cgst; r.sgst += sgst; r.igst += igst; r.totalTax += tax;
      byRate.set(rate, r);

      const hsn = item.hsn_code || item.menu_item?.hsn_code || null;
      const hKey = `${hsn || 'NO_HSN'}|${rate}`;
      const h = byHsn.get(hKey) || {
        hsn, rate, quantity: 0, taxable: 0, cgst: 0, sgst: 0, igst: 0, totalTax: 0,
      };
      h.quantity += Number(item.quantity) || 0;
      h.taxable += taxable; h.cgst += cgst; h.sgst += sgst; h.igst += igst; h.totalTax += tax;
      byHsn.set(hKey, h);
    }
  }
  const finish = (rows) => rows.map((r) => ({
    ...r,
    taxable: round2(r.taxable), cgst: round2(r.cgst), sgst: round2(r.sgst),
    igst: round2(r.igst), totalTax: round2(r.totalTax),
  }));
  return {
    byRate: finish([...byRate.values()]).sort((a, b) => a.rate - b.rate),
    byHsn: finish([...byHsn.values()]).sort((a, b) => b.taxable - a.taxable),
  };
}

/**
 * Fetches and aggregates everything an export needs for one outlet/range.
 * Caller must tenant-verify outletId first (routes do).
 * @param {object} prisma
 * @param {string} outletId
 * @param {string} [from] YYYY-MM-DD
 * @param {string} [to] YYYY-MM-DD
 * @param {string} [tz] IANA timezone for day boundaries
 * @returns {Promise<object>} {range, sales, items, payments, gst, truncated, orderCount}
 */
async function fetchExportData(prisma, outletId, from, to, tz) {
  const range = parseDateRange(from, to, tz);
  const orders = await prisma.order.findMany({
    where: {
      outlet_id: outletId,
      is_deleted: false,
      status: { notIn: ['cancelled', 'voided'] },
      created_at: { gte: range.start, lt: range.end },
    },
    select: {
      id: true, created_at: true, subtotal: true, discount_amount: true,
      loyalty_discount: true, taxable_amount: true, cgst: true, sgst: true,
      igst: true, total_tax: true, grand_total: true,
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
    take: MAX_ORDERS + 1,
  });
  const truncated = orders.length > MAX_ORDERS;
  const capped = truncated ? orders.slice(0, MAX_ORDERS) : orders;

  const payments = await prisma.payment.findMany({
    where: {
      outlet_id: outletId,
      is_deleted: false,
      status: { in: ['success', 'completed', 'refunded'] },
      created_at: { gte: range.start, lt: range.end },
    },
    select: {
      order_id: true, method: true, amount: true, refund_amount: true, status: true,
      splits: {
        where: { is_deleted: false, status: 'success' },
        select: { method: true, amount: true },
      },
    },
    take: MAX_ORDERS + 1,
  });

  return {
    range: { from: range.from, to: range.to },
    sales: aggregateSales(capped, range.tz),
    items: aggregateItems(capped.flatMap((o) => o.order_items || [])),
    payments: aggregatePayments(await dropMirroredRefunds(prisma, payments.slice(0, MAX_ORDERS))),
    gst: aggregateGst(capped),
    truncated: truncated || payments.length > MAX_ORDERS,
    orderCount: capped.length,
  };
}

// ---------------------------------------------------------------------------
// Workbook rendering
// ---------------------------------------------------------------------------

const MONEY_FMT = '#,##0.00';
const HEADER_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };

/** Writes title/meta block + header row; returns the next free row number. */
function sheetHead(ws, title, meta, columns) {
  ws.mergeCells(1, 1, 1, columns.length);
  const titleCell = ws.getCell(1, 1);
  titleCell.value = title;
  titleCell.font = { bold: true, size: 14 };
  let r = 2;
  if (meta.outletName) { ws.getCell(r, 1).value = meta.outletName; ws.getCell(r, 1).font = { bold: true }; r += 1; }
  ws.getCell(r, 1).value = 'Period';
  ws.getCell(r, 2).value = `${meta.from} to ${meta.to}`;
  r += 1;
  if (meta.truncated) {
    ws.mergeCells(r, 1, r, columns.length);
    const warn = ws.getCell(r, 1);
    warn.value = `WARNING: result capped at ${MAX_ORDERS} orders — narrow the date range for complete figures.`;
    warn.font = { bold: true, color: { argb: 'FFB45309' } };
    r += 1;
  }
  r += 1; // blank row
  const header = ws.getRow(r);
  columns.forEach((col, i) => {
    const cell = header.getCell(i + 1);
    cell.value = col.label;
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = HEADER_FILL;
    cell.alignment = { horizontal: col.align || 'left' };
    ws.getColumn(i + 1).width = col.width || 16;
  });
  ws.autoFilter = { from: { row: r, column: 1 }, to: { row: r, column: columns.length } };
  ws.freezePanes = { rowSplit: r };
  return r + 1;
}

/** Writes data rows + optional TOTAL row. */
function sheetRows(ws, startRow, columns, rows, totalRow) {
  let r = startRow;
  const writeRow = (values, bold) => {
    const row = ws.getRow(r);
    columns.forEach((col, i) => {
      const cell = row.getCell(i + 1);
      const value = values[i];
      cell.value = value === null || value === undefined ? '' : value;
      if (col.money && typeof value === 'number') cell.numFmt = MONEY_FMT;
      cell.alignment = { horizontal: col.align || 'left' };
      if (bold) cell.font = { bold: true };
    });
    r += 1;
  };
  for (const row of rows) writeRow(row, false);
  if (totalRow) writeRow(totalRow, true);
  return r;
}

const sum = (rows, key) => round2(rows.reduce((a, r) => a + (Number(r[key]) || 0), 0));

/**
 * Builds the .xlsx Buffer for the requested export type.
 * @param {object} data - from fetchExportData (or same shape)
 * @param {object} meta - {outletName, from, to, truncated}
 * @param {string} [type] - all|sales|items|payments|gst
 * @returns {Promise<Buffer>}
 */
async function buildWorkbook(data, meta, type = 'all') {
  if (!EXPORT_TYPES.includes(type)) {
    const err = new Error(`type must be one of: ${EXPORT_TYPES.join(', ')}`);
    err.statusCode = 400;
    throw err;
  }
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  wb.creator = 'MSRM';
  wb.created = new Date();
  const want = (t) => type === 'all' || type === t;

  if (want('sales')) {
    const ws = wb.addWorksheet('Sales');
    const cols = [
      { label: 'Date', width: 14 }, { label: 'Orders', width: 10, align: 'right' },
      { label: 'Gross (Rs.)', width: 16, align: 'right', money: true },
      { label: 'Discount (Rs.)', width: 16, align: 'right', money: true },
      { label: 'Taxable (Rs.)', width: 16, align: 'right', money: true },
      { label: 'CGST (Rs.)', width: 14, align: 'right', money: true },
      { label: 'SGST (Rs.)', width: 14, align: 'right', money: true },
      { label: 'IGST (Rs.)', width: 14, align: 'right', money: true },
      { label: 'Total Tax (Rs.)', width: 16, align: 'right', money: true },
      { label: 'Grand Total (Rs.)', width: 18, align: 'right', money: true },
    ];
    const start = sheetHead(ws, 'Sales Report (Daily)', meta, cols);
    sheetRows(ws, start, cols,
      data.sales.map((s) => [s.date, s.orders, s.gross, s.discount, s.taxable,
        s.cgst, s.sgst, s.igst, s.totalTax, s.grandTotal]),
      ['TOTAL', sum(data.sales, 'orders'), sum(data.sales, 'gross'),
        sum(data.sales, 'discount'), sum(data.sales, 'taxable'), sum(data.sales, 'cgst'),
        sum(data.sales, 'sgst'), sum(data.sales, 'igst'), sum(data.sales, 'totalTax'),
        sum(data.sales, 'grandTotal')]);
  }

  if (want('items')) {
    const ws = wb.addWorksheet('Item-wise');
    const cols = [
      { label: 'Item', width: 36 }, { label: 'HSN/SAC', width: 12 },
      { label: 'GST %', width: 10, align: 'right' },
      { label: 'Qty Sold', width: 12, align: 'right' },
      { label: 'Gross (Rs.)', width: 16, align: 'right', money: true },
      { label: 'Tax (Rs.)', width: 14, align: 'right', money: true },
    ];
    const start = sheetHead(ws, 'Item-wise Sales', meta, cols);
    sheetRows(ws, start, cols,
      data.items.map((i) => [i.item, i.hsn || '', i.gstRate, i.quantity, i.gross, i.tax]),
      ['TOTAL', '', '', sum(data.items, 'quantity'), sum(data.items, 'gross'), sum(data.items, 'tax')]);
  }

  if (want('payments')) {
    const ws = wb.addWorksheet('Payment Modes');
    const cols = [
      { label: 'Payment Method', width: 28 }, { label: 'Bucket', width: 14 },
      { label: 'Transactions', width: 16, align: 'right' },
      { label: 'Amount (Rs.)', width: 18, align: 'right', money: true },
    ];
    const start = sheetHead(ws, 'Payment Mode Summary', meta, cols);
    sheetRows(ws, start, cols,
      data.payments.map((p) => [p.method, p.bucket, p.transactions, p.amount]),
      ['TOTAL', '', sum(data.payments, 'transactions'), sum(data.payments, 'amount')]);
  }

  if (want('gst')) {
    const ws = wb.addWorksheet('GST Summary');
    const cols = [
      { label: 'GST Rate %', width: 14, align: 'right' },
      { label: 'Taxable (Rs.)', width: 18, align: 'right', money: true },
      { label: 'CGST (Rs.)', width: 16, align: 'right', money: true },
      { label: 'SGST (Rs.)', width: 16, align: 'right', money: true },
      { label: 'IGST (Rs.)', width: 16, align: 'right', money: true },
      { label: 'Total Tax (Rs.)', width: 18, align: 'right', money: true },
    ];
    let r = sheetHead(ws, 'GST Summary (Rate-wise)', meta, cols);
    r = sheetRows(ws, r, cols,
      data.gst.byRate.map((g) => [g.rate, g.taxable, g.cgst, g.sgst, g.igst, g.totalTax]),
      ['TOTAL', sum(data.gst.byRate, 'taxable'), sum(data.gst.byRate, 'cgst'),
        sum(data.gst.byRate, 'sgst'), sum(data.gst.byRate, 'igst'), sum(data.gst.byRate, 'totalTax')]);

    // HSN-wise table below, same sheet.
    r += 1;
    ws.getCell(r, 1).value = 'HSN-wise Summary';
    ws.getCell(r, 1).font = { bold: true, size: 12 };
    r += 1;
    const hsnCols = [
      { label: 'HSN/SAC', width: 14 }, { label: 'GST Rate %', width: 14, align: 'right' },
      { label: 'Qty', width: 12, align: 'right' },
      { label: 'Taxable (Rs.)', width: 18, align: 'right', money: true },
      { label: 'CGST (Rs.)', width: 16, align: 'right', money: true },
      { label: 'SGST (Rs.)', width: 16, align: 'right', money: true },
      { label: 'IGST (Rs.)', width: 16, align: 'right', money: true },
      { label: 'Total Tax (Rs.)', width: 18, align: 'right', money: true },
    ];
    const header = ws.getRow(r);
    hsnCols.forEach((col, i) => {
      const cell = header.getCell(i + 1);
      cell.value = col.label;
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = HEADER_FILL;
      cell.alignment = { horizontal: col.align || 'left' };
    });
    r += 1;
    sheetRows(ws, r, hsnCols,
      data.gst.byHsn.map((h) => [h.hsn || '', h.rate, h.quantity, h.taxable,
        h.cgst, h.sgst, h.igst, h.totalTax]),
      ['TOTAL', '', sum(data.gst.byHsn, 'quantity'), sum(data.gst.byHsn, 'taxable'),
        sum(data.gst.byHsn, 'cgst'), sum(data.gst.byHsn, 'sgst'),
        sum(data.gst.byHsn, 'igst'), sum(data.gst.byHsn, 'totalTax')]);
  }

  const buffer = await wb.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

module.exports = {
  EXPORT_TYPES,
  MAX_ORDERS,
  aggregateSales,
  aggregateItems,
  aggregatePayments,
  aggregateGst,
  fetchExportData,
  buildWorkbook,
};
