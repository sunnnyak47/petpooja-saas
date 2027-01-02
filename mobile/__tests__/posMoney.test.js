import { round2, netPaidSoFar, balanceDue, splitEqual, estimateCartTotals, cashChange } from '../src/lib/posMoney';

describe('posMoney paise-exact (mirrors backend)', () => {
  test('net paid subtracts refunds max-of-sources, not summed', () => {
    const payments = [
      { status: 'success', amount: 500, refund_amount: 100 },
      { status: 'success', amount: -100 },
      { status: 'failed', amount: 999 },
    ];
    expect(netPaidSoFar(payments)).toBe(400);
    expect(balanceDue(735, payments)).toBe(335);
  });
  test('split equal remainder paise sum exactly', () => {
    expect(splitEqual(100, 3)).toEqual([33.34, 33.33, 33.33]);
    expect(splitEqual(735.55, 4).reduce((a, b) => round2(a + b), 0)).toBe(735.55);
    expect(splitEqual(100, 0)).toEqual([]);
  });
  test('IN estimate: per-line 5% tax, whole-rupee round-off', () => {
    const t = estimateCartTotals([{ price: 199, qty: 2 }, { price: 99.5, qty: 1 }], 0.05, false);
    expect(t.subtotal).toBe(497.5);
    expect(t.tax).toBe(24.88); // 19.90 + 4.98 (per-line paise)
    expect(t.total).toBe(522);
    expect(t.roundOff).toBe(-0.38);
  });
  test('AU estimate keeps cents', () => {
    const t = estimateCartTotals([{ price: 11, qty: 1 }], 0.10, true);
    expect(t).toEqual({ subtotal: 11, tax: 1.1, total: 12.1, roundOff: 0 });
  });
  test('cash change never negative', () => {
    expect(cashChange(500, 335.5)).toBe(164.5);
    expect(cashChange(100, 335.5)).toBe(0);
  });
});
