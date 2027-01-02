/**
 * @fileoverview GST exports (Add Batch 1B): tax split / state-code logic,
 * Indian amount-in-words, invoice model + PDF, Excel workbook generation,
 * GSTR-1 aggregation, and per-order tenant guard. Pure builders only — no DB.
 * @module tests/gst-exports.test
 */

const {
  resolveSupplyType, splitTax, amountInWordsIndian, indianNumberWords,
  formatIndianNumber, isValidGstinFormat, parseDateRange,
} = require('../src/modules/reports/gst-common');
const {
  buildInvoiceModel, renderInvoicePdf, assertOrderAccess,
} = require('../src/modules/reports/gst-invoice.service');
const {
  aggregateSales, aggregateItems, aggregatePayments, aggregateGst, buildWorkbook,
} = require('../src/modules/reports/excel-export.service');
const {
  aggregateGstr1, gstr1ToCsv,
} = require('../src/modules/reports/gstr1-export.service');

const OUTLET_PUNJAB = {
  id: 'outlet-1', head_office_id: 'ho-1', name: 'Test Dhaba',
  address_line1: 'Gill Road', city: 'Ludhiana', state: 'Punjab', pincode: '141003',
  gstin: '03ABCDE1234F1Z5', fssai_number: '12123456000123',
  phone: '9876543210', timezone: 'Asia/Kolkata',
};

function makeOrder(overrides = {}) {
  return {
    id: 'order-1', outlet_id: 'outlet-1', order_number: 'ORD-1001',
    invoice_number: 'INV-1001', order_type: 'dine_in',
    subtotal: 500, discount_amount: 0, loyalty_discount: 0,
    taxable_amount: 500, cgst: 12.5, sgst: 12.5, igst: 0,
    total_tax: 25, round_off: 0, grand_total: 525,
    customer_name: 'Walk-in', created_at: new Date('2026-12-28T10:00:00Z'),
    paid_at: new Date('2026-12-28T10:30:00Z'),
    order_items: [{
      name: 'Dal Makhani', quantity: 2, unit_price: 250, variant_price: 0,
      item_total: 500, gst_rate: 5, item_tax: 25,
      menu_item: { hsn_code: '9963' },
    }],
    ...overrides,
  };
}

describe('state-code supply resolution + tax split', () => {
  test('same-state buyer GSTIN -> intra (CGST+SGST)', () => {
    const s = resolveSupplyType({ outletGstin: '03ABCDE1234F1Z5', buyerGstin: '03PQRSX6789K1Z2' });
    expect(s.supplyType).toBe('intra');
    expect(s.placeOfSupply).toBe('03-Punjab');
  });

  test('other-state buyer GSTIN -> inter (IGST)', () => {
    const s = resolveSupplyType({ outletGstin: '03ABCDE1234F1Z5', buyerGstin: '07PQRSX6789K1Z2' });
    expect(s.supplyType).toBe('inter');
    expect(s.placeOfSupply).toBe('07-Delhi');
  });

  test('walk-in (no buyer details) defaults to outlet state, intra', () => {
    const s = resolveSupplyType({ outletGstin: '03ABCDE1234F1Z5', outletState: 'Punjab' });
    expect(s.supplyType).toBe('intra');
    expect(s.placeOfSupplyCode).toBe('03');
  });

  test('state names and NN-State labels resolve without GSTINs', () => {
    expect(resolveSupplyType({ outletState: 'Punjab', buyerState: 'Haryana' }).supplyType).toBe('inter');
    expect(resolveSupplyType({ outletState: 'Punjab', placeOfSupply: '03-Punjab' }).supplyType).toBe('intra');
    expect(resolveSupplyType({ outletState: 'Punjab', placeOfSupply: '06' }).supplyType).toBe('inter');
  });

  test('splitTax is paise-exact, CGST takes the odd paisa', () => {
    expect(splitTax(25, 'intra')).toEqual({ cgst: 12.5, sgst: 12.5, igst: 0 });
    expect(splitTax(0.05, 'intra')).toEqual({ cgst: 0.03, sgst: 0.02, igst: 0 });
    expect(splitTax(25, 'inter')).toEqual({ cgst: 0, sgst: 0, igst: 25 });
    const odd = splitTax(10.01, 'intra');
    expect(odd.cgst + odd.sgst).toBeCloseTo(10.01, 2);
  });

  test('GSTIN format check', () => {
    expect(isValidGstinFormat('03ABCDE1234F1Z5')).toBe(true);
    expect(isValidGstinFormat('03abcde1234f1z5')).toBe(true);
    expect(isValidGstinFormat('ABCDE1234F')).toBe(false);
    expect(isValidGstinFormat('99ABCDE1234F1Z5')).toBe(false); // unknown state code
    expect(isValidGstinFormat('')).toBe(false);
  });
});

describe('amount in words (Indian numbering)', () => {
  test('lakh/crore scale, not million', () => {
    expect(indianNumberWords(100000)).toBe('One Lakh');
    expect(indianNumberWords(123456)).toBe('One Lakh Twenty Three Thousand Four Hundred Fifty Six');
    expect(indianNumberWords(10000000)).toBe('One Crore');
    expect(indianNumberWords(250000)).toBe('Two Lakh Fifty Thousand');
    expect(indianNumberWords(0)).toBe('Zero');
    expect(indianNumberWords(525)).toBe('Five Hundred Twenty Five');
  });

  test('full invoice phrasing with paise', () => {
    expect(amountInWordsIndian(525)).toBe('Rupees Five Hundred Twenty Five Only');
    expect(amountInWordsIndian(123456.5)).toBe(
      'Rupees One Lakh Twenty Three Thousand Four Hundred Fifty Six and Paise Fifty Only'
    );
    expect(amountInWordsIndian(0)).toBe('Rupees Zero Only');
  });

  test('Indian digit grouping', () => {
    expect(formatIndianNumber(1234567.5)).toBe('12,34,567.50');
    expect(formatIndianNumber(525)).toBe('525.00');
    expect(formatIndianNumber(100000)).toBe('1,00,000.00');
  });
});

describe('invoice model', () => {
  test('B2C intra-state: stored CGST/SGST, HSN, words, tax summary', () => {
    const model = buildInvoiceModel(makeOrder(), OUTLET_PUNJAB, null);
    expect(model.buyer.isB2B).toBe(false);
    expect(model.invoice.number).toBe('INV-1001');
    expect(model.invoice.supplyType).toBe('intra');
    expect(model.totals).toMatchObject({ taxable: 500, cgst: 12.5, sgst: 12.5, igst: 0, grandTotal: 525 });
    expect(model.items[0]).toMatchObject({ hsn: '9963', cgst: 12.5, sgst: 12.5, igst: 0 });
    expect(model.taxSummary).toEqual([
      { rate: 5, taxable: 500, cgst: 12.5, sgst: 12.5, igst: 0, totalTax: 25 },
    ]);
    expect(model.amountInWords).toBe('Rupees Five Hundred Twenty Five Only');
    expect(model.seller.gstin).toBe('03ABCDE1234F1Z5');
    expect(model.seller.fssai).toBe('12123456000123');
  });

  test('B2B inter-state with stored IGST', () => {
    const order = makeOrder({
      buyer_gstin: '07PQRSX6789K1Z2', customer_name: 'Delhi Traders',
      cgst: 0, sgst: 0, igst: 25,
    });
    const model = buildInvoiceModel(order, OUTLET_PUNJAB, null);
    expect(model.buyer).toMatchObject({ isB2B: true, gstin: '07PQRSX6789K1Z2' });
    expect(model.invoice.supplyType).toBe('inter');
    expect(model.invoice.placeOfSupply).toBe('07-Delhi');
    expect(model.items[0]).toMatchObject({ igst: 25, cgst: 0, sgst: 0 });
    expect(model.notes).toEqual([]);
  });

  test('stored split wins over buyer-GSTIN implication, with a warning note', () => {
    // Charged CGST/SGST at billing; buyer GSTIN (Delhi) captured later.
    const order = makeOrder({ buyer_gstin: '07PQRSX6789K1Z2' });
    const model = buildInvoiceModel(order, OUTLET_PUNJAB, null);
    expect(model.totals.cgst).toBe(12.5);
    expect(model.totals.igst).toBe(0);
    expect(model.notes.join(' ')).toMatch(/Verify place of supply/);
  });

  test('no stored split -> derived from state codes', () => {
    const order = makeOrder({
      buyer_gstin: '07PQRSX6789K1Z2', cgst: 0, sgst: 0, igst: 0,
    });
    const model = buildInvoiceModel(order, OUTLET_PUNJAB, null);
    expect(model.invoice.taxSource).toBe('derived');
    expect(model.totals.igst).toBe(25);
  });

  test('discount is allocated so line taxable reconciles to order taxable', () => {
    const order = makeOrder({
      subtotal: 1000, discount_amount: 100, taxable_amount: 900,
      cgst: 22.5, sgst: 22.5, total_tax: 45, grand_total: 945,
      order_items: [
        { name: 'A', quantity: 1, unit_price: 600, variant_price: 0, item_total: 600, gst_rate: 5, item_tax: 27, menu_item: { hsn_code: '9963' } },
        { name: 'B', quantity: 1, unit_price: 400, variant_price: 0, item_total: 400, gst_rate: 5, item_tax: 18, menu_item: { hsn_code: '9963' } },
      ],
    });
    const model = buildInvoiceModel(order, OUTLET_PUNJAB, null);
    const lineTaxable = model.items.reduce((a, i) => a + i.taxable, 0);
    expect(lineTaxable).toBeCloseTo(900, 2);
    expect(model.taxSummary[0].taxable).toBeCloseTo(900, 2);
  });

  test('missing outlet GSTIN is flagged, invoice still builds', () => {
    const model = buildInvoiceModel(makeOrder(), { ...OUTLET_PUNJAB, gstin: null }, null);
    expect(model.notes.join(' ')).toMatch(/GSTIN is not set/);
  });

  test('PDF renders to a parseable buffer with invoice text', async () => {
    const model = buildInvoiceModel(
      makeOrder({ buyer_gstin: '07PQRSX6789K1Z2', cgst: 0, sgst: 0, igst: 25 }),
      OUTLET_PUNJAB, null
    );
    const pdf = await renderInvoicePdf(model);
    expect(pdf.length).toBeGreaterThan(1000);
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    // pdf-parse (pdfjs) cannot load inside Jest's VM (dynamic import), so
    // parse in a child Node process — still a real parse of the real buffer.
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { execFileSync } = require('child_process');
    const tmpFile = path.join(os.tmpdir(), `gst-invoice-test-${process.pid}.pdf`);
    fs.writeFileSync(tmpFile, pdf);
    let text;
    try {
      text = execFileSync(process.execPath, ['-e', `
        const fs = require('fs');
        const { PDFParse } = require('pdf-parse');
        new PDFParse({ data: fs.readFileSync(process.argv[1]) }).getText()
          .then((r) => process.stdout.write(r.text))
          .catch((e) => { console.error(e); process.exit(1); });
      `, tmpFile], { encoding: 'utf8', timeout: 60000 });
    } finally {
      fs.unlinkSync(tmpFile);
    }
    const parsed = { text };
    expect(parsed.text).toContain('TAX INVOICE');
    expect(parsed.text).toContain('INV-1001');
    expect(parsed.text).toContain('03ABCDE1234F1Z5');
    expect(parsed.text).toContain('07PQRSX6789K1Z2');
    expect(parsed.text).toContain('9963');
    expect(parsed.text).toContain('Five Hundred Twenty Five');
  });
});

describe('per-order tenant guard', () => {
  const order = { outlet_id: 'outlet-1', outlet: { head_office_id: 'ho-1' } };
  test('own outlet staff and own-chain owner pass', async () => {
    await expect(assertOrderAccess({ role: 'cashier', outlet_id: 'outlet-1', head_office_id: 'ho-1' }, order)).resolves.toBeUndefined();
    await expect(assertOrderAccess({ role: 'owner', outlet_id: 'outlet-2', head_office_id: 'ho-1' }, order)).resolves.toBeUndefined();
    await expect(assertOrderAccess({ role: 'super_admin' }, order)).resolves.toBeUndefined();
  });
  test('foreign outlet staff and foreign-chain owner get 404 (Batch 3A: no existence leak)', async () => {
    await expect(assertOrderAccess({ role: 'cashier', outlet_id: 'outlet-9', head_office_id: 'ho-1' }, order))
      .rejects.toMatchObject({ statusCode: 404 });
    await expect(assertOrderAccess({ role: 'owner', outlet_id: 'outlet-9', head_office_id: 'ho-9' }, order))
      .rejects.toMatchObject({ statusCode: 404 });
    await expect(assertOrderAccess({ role: 'owner' }, order))
      .rejects.toMatchObject({ statusCode: 404 });
  });
});

describe('excel aggregation + workbook', () => {
  const orders = [
    makeOrder(),
    makeOrder({
      id: 'order-2', order_number: 'ORD-1002', invoice_number: 'INV-1002',
      subtotal: 1000, taxable_amount: 1000, cgst: 0, sgst: 0, igst: 50,
      total_tax: 50, grand_total: 1050,
      created_at: new Date('2026-12-28T12:00:00Z'),
      order_items: [{
        name: 'Butter Chicken', quantity: 1, unit_price: 1000, variant_price: 0,
        item_total: 1000, gst_rate: 5, item_tax: 50, menu_item: { hsn_code: '9963' },
      }],
    }),
  ];

  test('sales aggregation buckets by outlet-local day', () => {
    const sales = aggregateSales(orders, 'Asia/Kolkata');
    expect(sales).toHaveLength(1);
    expect(sales[0]).toMatchObject({
      date: '2026-12-28', orders: 2, taxable: 1500, cgst: 12.5, igst: 50, grandTotal: 1575,
    });
  });

  test('item / payment / GST aggregation (splits not double-counted)', () => {
    const items = aggregateItems(orders.flatMap((o) => o.order_items));
    expect(items[0]).toMatchObject({ item: 'Butter Chicken', gross: 1000, tax: 50 });

    const payments = aggregatePayments([
      { method: 'cash', amount: 525, splits: [] },
      {
        method: 'split', amount: 1050,
        splits: [
          { method: 'upi_razorpay', amount: 600 },
          { method: 'card_pine_labs', amount: 450 },
        ],
      },
    ]);
    const total = payments.reduce((a, p) => a + p.amount, 0);
    expect(total).toBe(1575);
    expect(payments.find((p) => p.method === 'upi_razorpay').bucket).toBe('upi');

    const gst = aggregateGst(orders);
    expect(gst.byRate).toEqual([
      { rate: 5, taxable: 1500, cgst: 12.5, sgst: 12.5, igst: 50, totalTax: 75 },
    ]);
    expect(gst.byHsn[0]).toMatchObject({ hsn: '9963', quantity: 3 });
  });

  test('workbook has 4 sheets and re-opens with expected rows', async () => {
    const data = {
      sales: aggregateSales(orders, 'Asia/Kolkata'),
      items: aggregateItems(orders.flatMap((o) => o.order_items)),
      payments: aggregatePayments([{ method: 'cash', amount: 525, splits: [] }]),
      gst: aggregateGst(orders),
    };
    const buffer = await buildWorkbook(data,
      { outletName: 'Test Dhaba', from: '2026-12-01', to: '2026-12-28' }, 'all');
    expect(buffer.length).toBeGreaterThan(1000);
    expect(buffer.subarray(0, 2).toString()).toBe('PK'); // zip/xlsx magic

    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer);
    expect(wb.worksheets.map((w) => w.name)).toEqual(
      ['Sales', 'Item-wise', 'Payment Modes', 'GST Summary']
    );
    const salesText = [];
    wb.getWorksheet('Sales').eachRow((row) => salesText.push(row.values.join('|')));
    expect(salesText.join('\n')).toContain('2026-12-28');
    expect(salesText.join('\n')).toContain('TOTAL');
    const gstText = [];
    wb.getWorksheet('GST Summary').eachRow((row) => gstText.push(row.values.join('|')));
    expect(gstText.join('\n')).toContain('9963');
  });

  test('single-type workbook and bad type rejection', async () => {
    const data = { sales: [], items: [], payments: [], gst: { byRate: [], byHsn: [] } };
    const buffer = await buildWorkbook(data, { from: '2026-12-01', to: '2026-12-28' }, 'gst');
    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['GST Summary']);
    await expect(buildWorkbook(data, {}, 'bogus')).rejects.toThrow(/type must be/);
  });
});

describe('GSTR-1 aggregation', () => {
  const period = { from: '2026-12-01', to: '2026-12-31' };

  test('classifies B2B / B2CL / B2CS and builds HSN + doc summary', () => {
    const b2b = makeOrder({ buyer_gstin: '03PQRSX6789K1Z2', customer_name: 'Local Traders' });
    const b2cSmall = makeOrder({ id: 'o2', order_number: 'ORD-2', invoice_number: 'INV-2' });
    const b2cLarge = makeOrder({
      id: 'o3', order_number: 'ORD-3', invoice_number: 'INV-3',
      buyer_state: 'Delhi', subtotal: 300000, taxable_amount: 300000,
      cgst: 0, sgst: 0, igst: 15000, total_tax: 15000, grand_total: 315000,
      order_items: [{
        name: 'Banquet', quantity: 1, unit_price: 300000, variant_price: 0,
        item_total: 300000, gst_rate: 5, item_tax: 15000, menu_item: { hsn_code: '9963' },
      }],
    });
    const { gstn, summary, warnings } = aggregateGstr1(
      [b2b, b2cSmall, b2cLarge], OUTLET_PUNJAB, period, { cancelledCount: 1 }
    );
    expect(gstn.gstin).toBe('03ABCDE1234F1Z5');
    expect(gstn.fp).toBe('122026');
    expect(gstn.b2b).toHaveLength(1);
    expect(gstn.b2b[0].ctin).toBe('03PQRSX6789K1Z2');
    expect(gstn.b2b[0].inv[0]).toMatchObject({
      inum: 'INV-1001', val: 525, pos: '03', rchrg: 'N', inv_typ: 'R',
    });
    expect(gstn.b2b[0].inv[0].itms[0].itm_det).toMatchObject({
      rt: 5, txval: 500, camt: 12.5, samt: 12.5, iamt: 0,
    });
    expect(gstn.b2cl).toHaveLength(1);
    expect(gstn.b2cl[0].pos).toBe('07');
    expect(gstn.b2cs).toEqual([{
      sply_ty: 'INTRA', rt: 5, typ: 'OE', pos: '03',
      txval: 500, iamt: 0, camt: 12.5, samt: 12.5, csamt: 0,
    }]);
    expect(gstn.hsn.data[0]).toMatchObject({ hsn_sc: '9963', uqc: 'NOS', rt: 5 });
    expect(gstn.doc_issue.doc_det[0].docs[0]).toMatchObject({
      totnum: 4, cancel: 1, net_issue: 3,
    });
    expect(summary).toMatchObject({ orders: 3, b2bInvoices: 1, b2clInvoices: 1 });
    expect(warnings).toEqual([]);

    const csv = gstr1ToCsv(gstn);
    expect(csv).toContain('B2B');
    expect(csv).toContain('03PQRSX6789K1Z2');
    expect(csv).toContain('not filing-ready');
  });

  test('invalid buyer GSTIN falls back to B2C with a warning; missing HSN warned', () => {
    const order = makeOrder({
      buyer_gstin: 'NOT-A-GSTIN',
      order_items: [{
        name: 'Mystery', quantity: 1, unit_price: 500, variant_price: 0,
        item_total: 500, gst_rate: 5, item_tax: 25, menu_item: { hsn_code: null },
      }],
    });
    const { gstn, warnings } = aggregateGstr1([order], OUTLET_PUNJAB, period);
    expect(gstn.b2b).toHaveLength(0);
    expect(gstn.b2cs).toHaveLength(1);
    expect(warnings.join(' ')).toMatch(/fails the 15-character/);
    expect(warnings.join(' ')).toMatch(/no HSN\/SAC/);
  });

  test('empty range still produces a valid zeroed structure', () => {
    const { gstn, summary } = aggregateGstr1([], OUTLET_PUNJAB, period);
    expect(gstn.b2b).toEqual([]);
    expect(gstn.b2cs).toEqual([]);
    expect(gstn.doc_issue.doc_det[0].docs[0].net_issue).toBe(0);
    expect(summary.orders).toBe(0);
  });
});

describe('date-range validation', () => {
  test('defaults to month-to-date and uses outlet-tz boundaries', () => {
    const range = parseDateRange('2026-12-01', '2026-12-28', 'Asia/Kolkata');
    expect(range.start.toISOString()).toBe('2026-11-30T18:30:00.000Z');
    expect(range.end.toISOString()).toBe('2026-12-28T18:30:00.000Z');
  });
  test('rejects malformed, inverted and over-long ranges', () => {
    expect(() => parseDateRange('28-12-2026', '2026-12-28')).toThrow(/YYYY-MM-DD/);
    expect(() => parseDateRange('2026-12-28', '2026-12-01')).toThrow(/on or after/);
    expect(() => parseDateRange('2025-01-01', '2026-12-31')).toThrow(/366 days/);
  });
});
