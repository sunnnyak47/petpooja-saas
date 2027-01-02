/**
 * finance — pure helpers for Batch 8 Track A mobile finance parity.
 * No React/RN/api imports: subscription, payments, settlement CSV import and
 * budget-create validation are unit-testable against the real backend shapes.
 */
export const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
export const round2 = (v) => Math.round((num(v) + Number.EPSILON) * 100) / 100;
const payload = (b) => b?.data ?? b ?? null;

// ── Subscription (/billing/me/*) ────────────────────────────────────────────
export function extractSubscription(body) {
  const p = payload(body) || {};
  return { subscription: p.subscription || null, plan: p.plan || p.subscription?.plan || null,
    availablePlans: Array.isArray(p.available_plans) ? p.available_plans : [] };
}
export function subscriptionStatus(sub, now = new Date()) {
  if (!sub) return { key: 'none', label: 'No subscription', tone: 'muted', detail: 'No subscription record for this account yet.' };
  const s = String(sub.status || '').toLowerCase();
  const trialEnd = sub.trial_ends_at ? new Date(sub.trial_ends_at) : null;
  if (s === 'trial' || s === 'trialing') {
    const days = trialEnd ? Math.ceil((trialEnd - now) / 86400000) : null;
    return { key: 'trial', label: 'Trial', tone: days != null && days <= 3 ? 'warning' : 'accent',
      detail: days == null ? 'Trial plan' : days < 0 ? 'Trial ended' : `${days} day${days === 1 ? '' : 's'} left in trial`, daysLeft: days };
  }
  const map = { active: ['Active', 'success'], past_due: ['Payment overdue', 'warning'],
    grace: ['Grace period', 'warning'], suspended: ['Suspended', 'error'],
    cancelled: ['Cancelled', 'error'], canceled: ['Cancelled', 'error'], expired: ['Expired', 'error'] };
  const [label, tone] = map[s] || [s ? s.replace(/_/g, ' ') : 'Unknown', 'muted'];
  return { key: s || 'unknown', label, tone, detail: sub.current_period_end ? `Period ends ${String(sub.current_period_end).slice(0, 10)}` : '' };
}
export const invoiceAmount = (inv = {}) => round2(inv.total_amount ?? inv.amount ?? inv.total ?? inv.grand_total);
export const isInvoicePayable = (inv = {}) => ['issued', 'overdue', 'past_due'].includes(String(inv.status || '').toLowerCase());
export function summarizeInvoices(rows = []) {
  const list = Array.isArray(rows) ? rows : [];
  return list.reduce((a, inv) => { a.count += 1; if (isInvoicePayable(inv)) { a.dueCount += 1; a.due += invoiceAmount(inv); }
    if (String(inv.status).toLowerCase() === 'paid') a.paid += invoiceAmount(inv); return a; },
    { count: 0, dueCount: 0, due: 0, paid: 0 });
}
/** True when backend returned its mock payment link (Razorpay unconfigured). */
export function isMockPaymentLink(res = {}) {
  const url = res.payment_link_url || '';
  return !!res.mock || /\/mock\//.test(url) || String(res.razorpay_order_id || '').includes('mock');
}
export const planPrice = (plan = {}) => round2(plan.price?.total ?? (num(plan.base_monthly_fee) * (1 + num(plan.tax_percent) / 100)));

// ── Payments (paid orders, web PaymentsPage contract) ───────────────────────
export function paymentRange(range, ref = new Date()) {
  const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  if (range === 'week') { const w = new Date(ref); w.setDate(w.getDate() - 7); return { from: ymd(w), to: ymd(ref) }; }
  if (range === 'month') return { from: ymd(new Date(ref.getFullYear(), ref.getMonth(), 1)), to: ymd(ref) };
  return { from: ymd(ref), to: ymd(ref) }; // today
}
export const orderPayments = (o = {}) => (Array.isArray(o.payments) ? o.payments : []);
export function filterPayments(rows = [], { method = 'all', search = '' } = {}) {
  const q = String(search || '').trim().toLowerCase();
  return (Array.isArray(rows) ? rows : []).filter((o) => {
    if (method !== 'all' && !orderPayments(o).some((p) => String(p.method).toLowerCase() === method)) return false;
    if (!q) return true;
    return [o.order_number, o.invoice_number, o.customer?.full_name, o.customer_name]
      .some((v) => String(v || '').toLowerCase().includes(q));
  });
}
/** Totals from actual payment rows (split tenders counted once, per method). */
export function summarizePayments(rows = []) {
  const byMethod = {}; let total = 0; let refunded = 0;
  for (const o of Array.isArray(rows) ? rows : []) {
    refunded += num(o.refund_amount);
    const pays = orderPayments(o);
    if (!pays.length) { total += num(o.grand_total); byMethod.unknown = round2((byMethod.unknown || 0) + num(o.grand_total)); continue; }
    for (const p of pays) { const m = String(p.method || 'unknown').toLowerCase(); const amt = num(p.amount);
      total += amt; byMethod[m] = round2((byMethod[m] || 0) + amt); }
  }
  return { count: (rows || []).length, total: round2(total), refunded: round2(refunded), byMethod };
}
export function paymentsCsv(rows = []) {
  const esc = (v) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const out = [['Order', 'Invoice', 'Customer', 'Methods', 'Amount', 'Refunded', 'Date'].join(',')];
  for (const o of rows || []) out.push([o.order_number || '', o.invoice_number || '',
    o.customer?.full_name || o.customer_name || 'Walk-in',
    orderPayments(o).map((p) => p.method).join('+') || '', num(o.grand_total), num(o.refund_amount),
    String(o.created_at || '').slice(0, 10)].map(esc).join(','));
  return out.join('\n');
}
export function validateRefund({ amount, reason, pin, max } = {}) {
  if (!(num(amount) > 0)) return 'Enter a refund amount above zero.';
  if (max != null && num(amount) > num(max) + 0.001) return 'Refund cannot exceed the order total.';
  if (String(reason || '').trim().length < 3) return 'Give a short refund reason.';
  if (String(pin || '').length < 4) return 'Manager PIN (4+ digits) is required.';
  return null;
}

// ── Settlement CSV import (web paste format) ────────────────────────────────
/** Parse pasted lines: transaction_id,order_ref,type,amount,fee[,net] — header optional. */
export function parseSettlementLines(text) {
  const lines = []; const errors = [];
  String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).forEach((row, i) => {
    const c = row.split(',').map((x) => x.trim());
    if (i === 0 && /transaction|amount/i.test(row) && Number.isNaN(Number(c[3]))) return; // header
    const amount = Number(c[3]);
    if (c.length < 4 || !Number.isFinite(amount)) { errors.push(`Line ${i + 1}: need transaction_id,order_ref,type,amount,fee`); return; }
    const type = ['payment', 'refund', 'chargeback', 'adjustment'].includes((c[2] || '').toLowerCase())
      ? c[2].toLowerCase() : 'payment';
    const fee = Number(c[4]) || 0;
    lines.push({ transaction_id: c[0] || null, order_ref: c[1] || null, type, amount, fee,
      net: c[5] != null && c[5] !== '' && Number.isFinite(Number(c[5])) ? Number(c[5]) : round2(amount - fee) });
  });
  return { lines, errors };
}

// ── Budget create ────────────────────────────────────────────────────────────
export function validateBudget({ name, fyYear, lines } = {}) {
  if (!String(name || '').trim()) return 'Budget name is required.';
  const y = Number(fyYear);
  if (!Number.isInteger(y) || y < 2000 || y > 2100) return 'Financial year must be a year like 2026.';
  const clean = (lines || []).filter((l) => l.account_code && Number(l.amount) > 0);
  if (!clean.length) return 'Add at least one account line with an amount above zero.';
  return null;
}
export const cleanBudgetLines = (lines = []) => lines
  .filter((l) => l.account_code && Number(l.amount) > 0)
  .map((l) => ({ account_code: String(l.account_code), amount: round2(l.amount) }));
