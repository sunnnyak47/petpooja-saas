/**
 * Batch 6 Track C regression tests: net-collected definition, Excel
 * aggregates footing, CSV import parsing, payroll guards.
 */
jest.mock('../src/config/logger', () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }));

const { netCollectedFromPayments } = require('../src/modules/reports/reports.service');
const { aggregatePayments, aggregateGst } = require('../src/modules/reports/excel-export.service');
const { parseCsv } = require('../src/utils/csv-import');
const india = require('../src/modules/payroll/india-payroll.service');

describe('netCollectedFromPayments (EOD definition)', () => {
  const payments = [
    { method: 'cash', amount: 567, status: 'success' },
    { method: 'upi_razorpay', amount: 420, status: 'success' },
    { method: 'split', amount: 380, status: 'success', splits: [
      { method: 'cash', amount: 200 }, { method: 'card_pine_labs', amount: 180 }] },
    { method: 'card', amount: 5250, status: 'success' },
    { method: 'upi', amount: 1050, status: 'success' },
    { method: 'cash', amount: 210, status: 'success', refund_amount: 60 },
    { method: 'due', amount: 315, status: 'pending' },
  ];
  test('buckets splits, nets refunds, excludes due', () => {
    expect(netCollectedFromPayments(payments)).toEqual({
      cash: 917, card: 5430, upi: 1470, other: 0,
      total: 7817, gross: 7877, refunds: 60,
    });
  });
  test('refunded reversing row nets into its bucket', () => {
    const net = netCollectedFromPayments([
      { method: 'cash', amount: 500, status: 'success' },
      { method: 'cash', amount: -100, status: 'refunded', refund_amount: 100 },
    ]);
    expect(net.cash).toBe(400);
    expect(net.refunds).toBe(100);
  });
});

describe('Excel aggregates foot to order totals', () => {
  test('payments net of refund', () => {
    const rows = aggregatePayments([
      { method: 'cash', amount: 210, refund_amount: 60, status: 'success', splits: [] },
      { method: 'split', amount: 380, refund_amount: 0, status: 'success', splits: [
        { method: 'cash', amount: 200 }, { method: 'card', amount: 180 }] },
    ]);
    const total = rows.reduce((a, r) => a + r.amount, 0);
    expect(total).toBe(530);
  });
  test('GST taxable is discount-allocated', () => {
    const gst = aggregateGst([{
      taxable_amount: 540, discount_amount: 60, total_tax: 27, igst: 0,
      order_items: [{ gst_rate: 5, item_total: 600, item_tax: 30, hsn_code: '9963', quantity: 2, name: 'Paneer' }],
    }]);
    expect(gst.byRate[0].taxable).toBe(540);
    expect(gst.byRate[0].totalTax).toBe(27);
    expect(gst.byHsn[0].taxable).toBe(540);
  });
});

describe('CSV import parser', () => {
  test('quoted commas and headers', () => {
    const rows = parseCsv('name,phone,note\n"Asha, S",9810000001,"hi, there"\nRavi,9810000002,');
    expect(rows).toHaveLength(2);
    expect(rows[0].name).toBe('Asha, S');
    expect(rows[0].note).toBe('hi, there');
  });
});

describe('India payroll guards', () => {
  test('negative net pay is rejected', () => {
    expect(() => india.calcIndiaPayslip(
      { monthly_gross: 10000, working_days: 26, present_days: 26, other_deductions: 20000 },
      india.resolveIndiaConfig({ pt_state: 'MH', tds_rate: 0.1, working_days: 26 }),
      { month: 12 },
    )).toThrow(/net pay cannot be negative/);
  });
  test('present days bucketed in outlet timezone', () => {
    // 2026-12-01 00:30 IST = 2026-11-30 UTC; must count as Dec 1 in IST.
    const present = india.presentDaysByUser([
      { user_id: 'u1', clock_in: '2026-11-30T19:00:00.000Z' },
      { user_id: 'u1', clock_in: '2026-12-01T10:00:00.000Z' },
    ], 'Asia/Kolkata');
    expect(present.get('u1')).toBe(1); // both are Dec 1 in IST (UTC would say 2 days)
  });
  test('hand-checked payslip', () => {
    const slip = india.calcIndiaPayslip(
      { monthly_gross: 26000, working_days: 26, present_days: 24 },
      india.resolveIndiaConfig({ pt_state: 'MH', tds_rate: 0.1, working_days: 26 }),
      { month: 12 },
    );
    expect(slip.gross).toBe(24000);
    expect(slip.pf_employee).toBe(1440);
    expect(slip.net).toBe(19960);
    expect(slip.employer_cost).toBe(25440);
  });
});
