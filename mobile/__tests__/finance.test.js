/**
 * Batch 8 Track A — pure finance helpers (subscription, payments, settlement
 * CSV import, budget create). No React/RN/network.
 */
import {
  extractSubscription, subscriptionStatus, summarizeInvoices, isInvoicePayable,
  isMockPaymentLink, planPrice, paymentRange, filterPayments, summarizePayments,
  paymentsCsv, validateRefund, parseSettlementLines, validateBudget, cleanBudgetLines,
} from '../src/lib/finance';

describe('subscription', () => {
  test('extracts plan + available plans from api body', () => {
    const r = extractSubscription({ data: { subscription: { status: 'trial', plan: { name: 'Trial' } },
      plan: { name: 'Trial' }, available_plans: [{ code: 'PRO' }] } });
    expect(r.plan.name).toBe('Trial');
    expect(r.availablePlans).toHaveLength(1);
    expect(extractSubscription(null).subscription).toBeNull();
  });
  test('trial days-left and overdue/suspended states', () => {
    const now = new Date('2026-12-29T00:00:00Z');
    expect(subscriptionStatus({ status: 'trial', trial_ends_at: '2027-01-05T00:00:00Z' }, now).daysLeft).toBe(7);
    expect(subscriptionStatus({ status: 'past_due' }, now).label).toBe('Payment overdue');
    expect(subscriptionStatus({ status: 'suspended' }, now).tone).toBe('error');
    expect(subscriptionStatus(null, now).key).toBe('none');
  });
  test('invoice summary counts only payable as due', () => {
    const rows = [{ status: 'issued', total_amount: 100 }, { status: 'overdue', total_amount: '50.5' },
      { status: 'paid', total_amount: 200 }, { status: 'draft', total_amount: 999 }];
    expect(summarizeInvoices(rows)).toEqual({ count: 4, dueCount: 2, due: 150.5, paid: 200 });
    expect(isInvoicePayable({ status: 'paid' })).toBe(false);
  });
  test('mock payment links are detected, real links are not', () => {
    expect(isMockPaymentLink({ payment_link_url: 'https://rzp.io/i/mock/abc' })).toBe(true);
    expect(isMockPaymentLink({ razorpay_order_id: 'order_mock_1' })).toBe(true);
    expect(isMockPaymentLink({ payment_link_url: 'https://rzp.io/i/real123' })).toBe(false);
  });
  test('plan price prefers server price, else base+tax', () => {
    expect(planPrice({ price: { total: 1180 }, base_monthly_fee: 999 })).toBe(1180);
    expect(planPrice({ base_monthly_fee: 1000, tax_percent: 18 })).toBe(1180);
  });
});

describe('payments', () => {
  const ref = new Date(2026, 11, 29);
  test('ranges are local-date based', () => {
    expect(paymentRange('today', ref)).toEqual({ from: '2026-12-29', to: '2026-12-29' });
    expect(paymentRange('week', ref).from).toBe('2026-12-22');
    expect(paymentRange('month', ref).from).toBe('2026-12-01');
  });
  const orders = [
    { id: '1', order_number: 'ORD-1', grand_total: 500, customer: { full_name: 'Asha' },
      payments: [{ method: 'cash', amount: 200 }, { method: 'upi', amount: 300 }] },
    { id: '2', order_number: 'ORD-2', grand_total: 400, refund_amount: 100,
      payments: [{ method: 'card', amount: 400 }] },
  ];
  test('split tenders counted once per method, not grand_total per method', () => {
    const s = summarizePayments(orders);
    expect(s.total).toBe(900);
    expect(s.byMethod).toEqual({ cash: 200, upi: 300, card: 400 });
    expect(s.refunded).toBe(100);
  });
  test('filter by method and search', () => {
    expect(filterPayments(orders, { method: 'upi' })).toHaveLength(1);
    expect(filterPayments(orders, { search: 'asha' })).toHaveLength(1);
    expect(filterPayments(orders, { search: 'ORD-2' })).toHaveLength(1);
  });
  test('csv escapes and includes methods', () => {
    const csv = paymentsCsv([{ order_number: 'ORD,1', grand_total: 10, payments: [{ method: 'cash', amount: 10 }] }]);
    expect(csv).toContain('"ORD,1"');
    expect(csv.split('\n')).toHaveLength(2);
  });
  test('refund validation', () => {
    expect(validateRefund({ amount: 0, reason: 'x', pin: '1234' })).toMatch(/above zero/);
    expect(validateRefund({ amount: 600, reason: 'bad food', pin: '1234', max: 500 })).toMatch(/exceed/);
    expect(validateRefund({ amount: 100, reason: 'bad food', pin: '12', max: 500 })).toMatch(/PIN/);
    expect(validateRefund({ amount: 100, reason: 'bad food', pin: '1234', max: 500 })).toBeNull();
  });
});

describe('settlement CSV import', () => {
  test('parses lines, skips header, derives net', () => {
    const { lines, errors } = parseSettlementLines(
      'transaction_id,order_ref,type,amount,fee\ntxn1,ORD-1,payment,500,10\ntxn2,ORD-2,refund,-100,0');
    expect(errors).toEqual([]);
    expect(lines).toEqual([
      { transaction_id: 'txn1', order_ref: 'ORD-1', type: 'payment', amount: 500, fee: 10, net: 490 },
      { transaction_id: 'txn2', order_ref: 'ORD-2', type: 'refund', amount: -100, fee: 0, net: -100 },
    ]);
  });
  test('bad lines are reported, not silently dropped', () => {
    const { lines, errors } = parseSettlementLines('only,three,cols\ntxn,ORD,payment,abc,1');
    expect(lines).toHaveLength(0);
    expect(errors).toHaveLength(2);
  });
});

describe('budget create', () => {
  test('validation + cleaning', () => {
    expect(validateBudget({ name: '', fyYear: 2026, lines: [{ account_code: '5000', amount: 10 }] })).toMatch(/name/);
    expect(validateBudget({ name: 'FY26', fyYear: 99, lines: [{ account_code: '5000', amount: 10 }] })).toMatch(/year/);
    expect(validateBudget({ name: 'FY26', fyYear: 2026, lines: [{ account_code: '', amount: 0 }] })).toMatch(/account line/);
    expect(validateBudget({ name: 'FY26', fyYear: 2026, lines: [{ account_code: '5000', amount: '100.555' }] })).toBeNull();
    expect(cleanBudgetLines([{ account_code: '5000', amount: '100.555' }, { account_code: '', amount: 5 }]))
      .toEqual([{ account_code: '5000', amount: 100.56 }]);
  });
});
