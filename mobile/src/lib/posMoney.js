/**
 * posMoney — paise/cent-exact money helpers for Track A POS/billing.
 * Mirrors backend rules (backend/src/utils/money.js, pricing.service.js,
 * payment-totals.js): round2 = Math.round(x*100)/100, IN grand total rounds
 * to whole rupee, AU to cents, refunds are max-of-sources never summed.
 */
export function round2(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}
export const toPaise = (v) => Math.round((Number(v) || 0) * 100);
export const fromPaise = (p) => Math.round(p) / 100;

/** Net already-paid from payment rows, mirroring backend getPaymentTotals. */
export function netPaidSoFar(payments) {
  if (!Array.isArray(payments)) return 0;
  let paid = 0, legacyNegative = 0, refundField = 0;
  for (const p of payments) {
    if (!p) continue;
    const amount = Number(p.amount) || 0;
    if (p.status === 'success' && amount > 0) {
      paid += amount;
      refundField += Number(p.refund_amount) || 0;
    }
    if (amount < 0) legacyNegative += -amount;
  }
  const refunded = Math.max(legacyNegative, refundField);
  return round2(Math.max(paid - refunded, 0));
}

export function balanceDue(grandTotal, payments) {
  return round2(round2(grandTotal) - netPaidSoFar(payments));
}

/** Equal split, remainder paise to the first shares; shares sum exactly. */
export function splitEqual(total, people) {
  const n = Math.floor(Number(people));
  if (!Number.isFinite(n) || n < 1) return [];
  const paise = toPaise(total);
  const base = Math.floor(paise / n);
  const rem = paise - base * n;
  return Array.from({ length: n }, (_, i) => fromPaise(base + (i < rem ? 1 : 0)));
}

/**
 * POS cart estimate mirroring backend shape: per-line tax in integer paise,
 * IN total rounded to whole rupee (round-off shown), AU to cents.
 * Still an estimate — server per-item GST slabs are final.
 */
export function estimateCartTotals(cart, taxRate, isAU) {
  let subtotalPaise = 0, taxPaise = 0;
  for (const i of Array.isArray(cart) ? cart : []) {
    const linePaise = toPaise((Number(i.price) || 0) * (Number(i.qty) || 0));
    subtotalPaise += linePaise;
    taxPaise += Math.round(linePaise * (Number(taxRate) || 0));
  }
  const subtotal = fromPaise(subtotalPaise);
  const tax = fromPaise(taxPaise);
  const rawTotal = round2(subtotal + tax);
  const total = isAU ? rawTotal : Math.round(rawTotal);
  return { subtotal, tax, total, roundOff: round2(total - rawTotal) };
}

/** Cash change, paise-exact, never negative. */
export function cashChange(tendered, due) {
  return round2(Math.max((Number(tendered) || 0) - (Number(due) || 0), 0));
}
