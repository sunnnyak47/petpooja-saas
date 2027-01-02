/**
 * @fileoverview Close-of-Day (EOD) / day-close service.
 *
 * Day-close semantics:
 *  - One EODReport per outlet per business date (outlet timezone).
 *  - saveDraft snapshots live numbers into a draft; a LOCKED report can
 *    never be overwritten by saveDraft (reopen first).
 *  - lockEOD re-snapshots at lock time (sales between draft and lock are
 *    included), then status='locked'. While locked, billing/edit posting
 *    paths for that business date are refused via assertBusinessDayOpen.
 *  - reopenEOD is owner/manager/super_admin only, requires a reason, and
 *    writes an AuditLog row (EOD_REOPENED). Status becomes 'reopened'
 *    (editable, re-lockable).
 *  - Cash: expected_cash = opening_cash + cash_system (cash collected that
 *    day, net of cash refunds); cash_variance = counted - expected.
 *  - Money bucketing is by PAYMENT date (payments.created_at in the outlet
 *    timezone day), not order date. 'due' tenders are receivables, never
 *    counted as collected. Real POS methods bucket correctly
 *    (card_pine_labs/eftpos→card, upi_razorpay→upi).
 *  - reconcileDay cross-checks payments/refunds/due/discounts/tax against
 *    order totals and flags every mismatch with honest numbers.
 *
 * @module modules/reports/eod.service
 */

const { dropMirroredRefunds } = require('../orders/payment-totals');
const { getDbClient } = require('../../config/database');
const logger = require('../../config/logger');
const { getDateRange, safeTz, dayKeyInTz, DEFAULT_TZ } = require('./report-helpers');
const { BadRequestError, ConflictError, ForbiddenError } = require('../../utils/errors');

function toNum(d) { return Number(d ?? 0); }
function toCents(d) { return Math.round(toNum(d) * 100); }
function toMajor(cents) { return Math.round(cents) / 100; }

async function resolveOutletTz(prisma, outletId, tz) {
  if (tz) return safeTz(tz);
  try {
    if (!prisma.outlet?.findUnique) return DEFAULT_TZ;
    const outlet = await prisma.outlet.findUnique({
      where: { id: outletId }, select: { timezone: true },
    });
    return safeTz(outlet?.timezone);
  } catch (_) {
    return DEFAULT_TZ;
  }
}

/** Business-date key (YYYY-MM-DD) for a date string or instant, in outlet tz. */
function businessDateKey(date, outletTz) {
  if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)) return date;
  const key = dayKeyInTz(date || new Date(), outletTz || DEFAULT_TZ);
  if (!key) throw new BadRequestError(`Invalid date: ${date}`);
  return key;
}

function dayRange(dateKey, outletTz) {
  const { start, end } = getDateRange(dateKey, dateKey, outletTz);
  return { gte: start, lt: end };
}

/** report_date column value for a business-date key (UTC midnight). */
function reportDateValue(dateKey) {
  return new Date(`${dateKey}T00:00:00.000Z`);
}

/**
 * Classify a raw payment method into an EOD bucket. 'due' is its own
 * bucket (receivable, not collected).
 * @returns {'cash'|'card'|'upi'|'due'|'other'}
 */
function classifyMethodBucket(method) {
  const m = String(method || '').toLowerCase();
  if (m === 'cash') return 'cash';
  if (m === 'due') return 'due';
  if (m.includes('card') || m === 'eftpos' || m.includes('eftpos') ||
      m.includes('terminal') || m.includes('tyro') || m.includes('square')) return 'card';
  if (m.includes('upi') || m === 'gpay' || m === 'phonepe' || m === 'paytm') return 'upi';
  return 'other';
}

/* ─── Snapshot ──────────────────────────────────────────────────── */

/**
 * Live day snapshot. Orders are counted by paid_at (sales day); money is
 * bucketed by payment created_at (collection day). Does not persist.
 */
async function generateSnapshot(outletId, date = new Date(), tz) {
  const prisma = getDbClient();
  const outletTz = await resolveOutletTz(prisma, outletId, tz);
  const dateKey = businessDateKey(date, outletTz);
  const range = dayRange(dateKey, outletTz);

  const orders = await prisma.order.findMany({
    where: {
      outlet_id: outletId,
      is_deleted: false,
      is_paid: true,
      paid_at: range,
      status: { notIn: ['cancelled', 'voided'] },
    },
    include: { order_items: { where: { is_deleted: false } } },
  });

  // Payments collected (or refunded / put on due) on this business date,
  // whichever day their order was created/paid.
  const payments = await dropMirroredRefunds(prisma, await prisma.payment.findMany({
    where: {
      outlet_id: outletId,
      is_deleted: false,
      created_at: range,
      status: { in: ['success', 'completed', 'refunded', 'pending'] },
    },
    include: { splits: true },
  }));

  const voidedOrders = await prisma.order.findMany({
    where: {
      outlet_id: outletId,
      is_deleted: false,
      OR: [
        { status: 'cancelled', cancelled_at: range },
        { status: 'voided', updated_at: range },
      ],
    },
    select: { grand_total: true },
  });

  let totalTaxCents = 0, totalDiscountCents = 0, orderTotalCents = 0;
  let subtotalCents = 0, cgstCents = 0, sgstCents = 0, igstCents = 0;
  let dineInOrders = 0, dineInRevenueCents = 0;
  let takeawayOrders = 0, takeawayRevenueCents = 0;
  let deliveryOrders = 0, deliveryRevenueCents = 0;
  let onlineOrders = 0, onlineRevenueCents = 0;
  const itemMap = {};

  for (const order of orders) {
    const gtCents = toCents(order.grand_total);
    orderTotalCents += gtCents;
    subtotalCents += toCents(order.subtotal);
    totalTaxCents += toCents(order.total_tax);
    cgstCents += toCents(order.cgst);
    sgstCents += toCents(order.sgst);
    igstCents += toCents(order.igst);
    totalDiscountCents += toCents(order.discount_amount) + toCents(order.loyalty_discount);
    switch (order.order_type) {
      case 'dine_in': dineInOrders++; dineInRevenueCents += gtCents; break;
      case 'takeaway': takeawayOrders++; takeawayRevenueCents += gtCents; break;
      case 'delivery': deliveryOrders++; deliveryRevenueCents += gtCents; break;
      default: onlineOrders++; onlineRevenueCents += gtCents; break;
    }
    for (const oi of order.order_items || []) {
      const key = oi.name;
      if (!itemMap[key]) itemMap[key] = { name: key, qty: 0, revenueCents: 0 };
      itemMap[key].qty += oi.quantity;
      itemMap[key].revenueCents += toCents(oi.item_total);
    }
  }

  const buckets = { cash: 0, card: 0, upi: 0, other: 0, due: 0 };
  let grossCollectedCents = 0;
  let refundTotalCents = 0;
  let refundCount = 0;

  const addToBucket = (method, cents) => { buckets[classifyMethodBucket(method)] += cents; };

  for (const p of payments) {
    const amountCents = toCents(p.amount);
    const refundFieldCents = toCents(p.refund_amount);

    if (p.status === 'pending') {
      // Only 'due' pendings are receivables; other pendings are not money.
      if (classifyMethodBucket(p.method) === 'due') buckets.due += amountCents;
      continue;
    }
    if (p.status === 'refunded') {
      // Reversing row: negative amount is the refund. Net it into its
      // method bucket so expected cash reflects cash actually handed back.
      const magnitude = refundFieldCents > 0 ? refundFieldCents : -amountCents;
      if (magnitude > 0) { refundTotalCents += magnitude; refundCount++; }
      addToBucket(p.method, amountCents < 0 ? amountCents : -magnitude);
      continue;
    }
    // success / completed
    grossCollectedCents += amountCents;
    if (refundFieldCents > 0) { refundTotalCents += refundFieldCents; refundCount++; }
    const netCents = amountCents - refundFieldCents;
    if (String(p.method || '').toLowerCase() === 'split') {
      const splits = (p.splits || []).filter((s) => !s.is_deleted);
      if (splits.length) {
        const splitTotal = splits.reduce((s, sp) => s + toCents(sp.amount), 0);
        let remainingRefund = refundFieldCents;
        splits.forEach((s, idx) => {
          const raw = toCents(s.amount);
          const splitRefund = idx === splits.length - 1
            ? remainingRefund
            : (splitTotal > 0 ? Math.round((raw / splitTotal) * refundFieldCents) : 0);
          remainingRefund -= splitRefund;
          addToBucket(s.method, raw - splitRefund);
        });
      } else {
        buckets.other += netCents;
      }
    } else {
      addToBucket(p.method, netCents);
    }
  }

  const netCollectedCents = buckets.cash + buckets.card + buckets.upi + buckets.other;
  const topItems = Object.values(itemMap)
    .sort((a, b) => b.revenueCents - a.revenueCents)
    .slice(0, 10)
    .map((i) => ({ name: i.name, qty: i.qty, revenue: toMajor(i.revenueCents) }));

  return {
    report_date: dateKey,
    timezone: outletTz,
    total_orders: orders.length,
    // total_revenue keeps its historical meaning: net money collected.
    total_revenue: toMajor(netCollectedCents),
    net_collected: toMajor(netCollectedCents),
    gross_collected: toMajor(grossCollectedCents),
    order_total: toMajor(orderTotalCents),
    subtotal: toMajor(subtotalCents),
    total_tax: toMajor(totalTaxCents),
    cgst: toMajor(cgstCents),
    sgst: toMajor(sgstCents),
    igst: toMajor(igstCents),
    total_discount: toMajor(totalDiscountCents),
    void_count: voidedOrders.length,
    void_amount: toMajor(voidedOrders.reduce((s, o) => s + toCents(o.grand_total), 0)),
    refund_count: refundCount,
    refund_amount: toMajor(refundTotalCents),
    dine_in_orders: dineInOrders, dine_in_revenue: toMajor(dineInRevenueCents),
    takeaway_orders: takeawayOrders, takeaway_revenue: toMajor(takeawayRevenueCents),
    delivery_orders: deliveryOrders, delivery_revenue: toMajor(deliveryRevenueCents),
    online_orders: onlineOrders, online_revenue: toMajor(onlineRevenueCents),
    cash_system: toMajor(buckets.cash),
    card_system: toMajor(buckets.card),
    upi_system: toMajor(buckets.upi),
    other_system: toMajor(buckets.other),
    due_system: toMajor(buckets.due),
    net_revenue: toMajor(netCollectedCents),
    top_items: topItems,
  };
}

/* ─── Cash counting ─────────────────────────────────────────────── */

const IN_DENOMS = [2000, 500, 200, 100, 50, 20, 10, 5, 2, 1];
const AU_DENOMS = [100, 50, 20, 10, 5, 2, 1, 0.50, 0.20, 0.10, 0.05];
const DENOM_LIST = IN_DENOMS;

function getDenomsForCurrency(currency) {
  return (currency || '').toUpperCase() === 'AUD' ? AU_DENOMS : IN_DENOMS;
}

/**
 * Validate a denomination count map: known denominations only,
 * non-negative integer counts. Throws BadRequestError otherwise
 * (negative counts previously inflated/deflated the drawer count).
 */
function validateDenominations(denominationCount = {}, currency = 'INR') {
  const allowed = new Set(getDenomsForCurrency(currency).map(String));
  for (const [denom, count] of Object.entries(denominationCount || {})) {
    if (!allowed.has(String(denom))) {
      throw new BadRequestError(`Unknown denomination: ${denom}`);
    }
    if (!Number.isInteger(Number(count)) || Number(count) < 0) {
      throw new BadRequestError(`Denomination count for ${denom} must be a non-negative integer`);
    }
  }
  return true;
}

function computeCashActual(denominationCount = {}, currency = 'INR') {
  validateDenominations(denominationCount, currency);
  const denoms = getDenomsForCurrency(currency);
  const totalCents = denoms.reduce((sum, d) => {
    const count = Number(denominationCount[String(d)] || 0);
    return sum + Math.round(d * 100) * count;
  }, 0);
  return toMajor(totalCents);
}

function computeDifference(cashActual, openingCash, cashSystem) {
  const expectedCents = toCents(openingCash) + toCents(cashSystem);
  return toMajor(toCents(cashActual) - expectedCents);
}

function expectedCash(openingCash, cashSystem) {
  return toMajor(toCents(openingCash) + toCents(cashSystem));
}

/* ─── Persist draft / lock / reopen ─────────────────────────────── */

function snapshotToReportData(outletId, dateKey, snapshot) {
  return {
    outlet_id: outletId,
    report_date: reportDateValue(dateKey),
    total_orders: snapshot.total_orders,
    total_revenue: snapshot.total_revenue,
    total_tax: snapshot.total_tax,
    total_discount: snapshot.total_discount,
    void_count: snapshot.void_count,
    void_amount: snapshot.void_amount,
    refund_count: snapshot.refund_count,
    refund_amount: snapshot.refund_amount,
    dine_in_orders: snapshot.dine_in_orders,
    dine_in_revenue: snapshot.dine_in_revenue,
    takeaway_orders: snapshot.takeaway_orders,
    takeaway_revenue: snapshot.takeaway_revenue,
    delivery_orders: snapshot.delivery_orders,
    delivery_revenue: snapshot.delivery_revenue,
    online_orders: snapshot.online_orders,
    online_revenue: snapshot.online_revenue,
    cash_system: snapshot.cash_system,
    card_system: snapshot.card_system,
    upi_system: snapshot.upi_system,
    other_system: snapshot.other_system,
    due_system: snapshot.due_system,
    top_items: snapshot.top_items,
  };
}

async function syncDailySummary(prisma, outletId, dateKey, snapshot) {
  if (!prisma.dailySummary?.upsert) return;
  const data = {
    total_orders: snapshot.total_orders,
    total_revenue: snapshot.total_revenue,
    total_tax: snapshot.total_tax,
    total_discount: snapshot.total_discount,
    dine_in_orders: snapshot.dine_in_orders,
    takeaway_orders: snapshot.takeaway_orders,
    delivery_orders: snapshot.delivery_orders,
    online_orders: snapshot.online_orders,
    cash_collected: snapshot.cash_system,
    card_collected: snapshot.card_system,
    upi_collected: snapshot.upi_system,
    other_collected: snapshot.other_system,
    void_count: snapshot.void_count,
    void_amount: snapshot.void_amount,
    refund_count: snapshot.refund_count,
    refund_amount: snapshot.refund_amount,
    avg_order_value: snapshot.total_orders > 0
      ? Math.round((snapshot.total_revenue / snapshot.total_orders) * 100) / 100 : 0,
  };
  await prisma.dailySummary.upsert({
    where: { outlet_id_summary_date: { outlet_id: outletId, summary_date: reportDateValue(dateKey) } },
    create: { outlet_id: outletId, summary_date: reportDateValue(dateKey), ...data },
    update: data,
  });
}

function broadcastEod(outletId, report) {
  try {
    if (typeof global.broadcastToOutlet === 'function') {
      global.broadcastToOutlet(outletId, 'EOD_STATUS', {
        status: report.status, report_date: report.report_date,
      });
    }
  } catch (e) {
    logger.warn('EOD_STATUS broadcast failed', { error: e.message });
  }
}

async function saveDraft(outletId, userId, { date, openingCash, denominationCount, notes, discrepancyReason }) {
  const prisma = getDbClient();
  const outlet = prisma.outlet?.findFirst
    ? await prisma.outlet.findFirst({ where: { id: outletId }, select: { currency: true, timezone: true } })
    : null;
  const currency = outlet?.currency || 'INR';
  const outletTz = safeTz(outlet?.timezone);
  const dateKey = businessDateKey(date || new Date(), outletTz);
  if (toNum(openingCash) < 0) throw new BadRequestError('opening_cash cannot be negative');
  validateDenominations(denominationCount || {}, currency);

  const existing = await prisma.eODReport.findFirst({
    where: { outlet_id: outletId, report_date: reportDateValue(dateKey) },
  });
  if (existing?.status === 'locked') {
    throw new ConflictError(
      `EOD for ${dateKey} is locked. An owner/manager must reopen it (with a reason) before editing.`
    );
  }

  const snapshot = await generateSnapshot(outletId, dateKey, outletTz);
  const cashActual = computeCashActual(denominationCount || {}, currency);
  const cashDiff = computeDifference(cashActual, toNum(openingCash), snapshot.cash_system);

  const data = {
    ...snapshotToReportData(outletId, dateKey, snapshot),
    status: existing?.status === 'reopened' ? 'reopened' : 'draft',
    opening_cash: toNum(openingCash),
    denomination_count: denominationCount || {},
    cash_actual: cashActual,
    cash_difference: cashDiff,
    discrepancy_reason: discrepancyReason || null,
    notes: notes || null,
  };

  let report;
  if (existing) {
    // Conditional update: never overwrite a report locked concurrently.
    const updated = await prisma.eODReport.updateMany({
      where: { id: existing.id, status: { not: 'locked' } },
      data,
    });
    if (updated.count === 0) {
      throw new ConflictError(`EOD for ${dateKey} was locked concurrently. Reopen it before editing.`);
    }
    report = await prisma.eODReport.findFirst({ where: { id: existing.id } });
  } else {
    report = await prisma.eODReport.create({ data });
  }

  await syncDailySummary(prisma, outletId, dateKey, snapshot);
  broadcastEod(outletId, report);
  return {
    ...report,
    snapshot,
    expected_cash: expectedCash(report.opening_cash, report.cash_system),
    counted_cash: toNum(report.cash_actual),
    cash_variance: toNum(report.cash_difference),
  };
}

async function lockEOD(outletId, reportId, userId) {
  const prisma = getDbClient();
  const existing = await prisma.eODReport.findFirst({ where: { id: reportId, outlet_id: outletId } });
  if (!existing) throw new BadRequestError('EOD report not found');
  if (existing.status === 'locked') throw new ConflictError('Report is already locked');

  const outlet = prisma.outlet?.findFirst
    ? await prisma.outlet.findFirst({ where: { id: outletId }, select: { currency: true, timezone: true } })
    : null;
  const currency = outlet?.currency || 'INR';
  const outletTz = safeTz(outlet?.timezone);
  const dateKey = businessDateKey(existing.report_date, 'UTC');

  // Re-snapshot at lock time so sales after the draft was saved are in the
  // locked numbers; cash variance is recomputed against the fresh
  // cash_system using the counted denominations already recorded.
  const snapshot = await generateSnapshot(outletId, dateKey, outletTz);
  const cashActual = computeCashActual(existing.denomination_count || {}, currency);
  const cashDiff = computeDifference(cashActual, toNum(existing.opening_cash), snapshot.cash_system);

  const locked = await prisma.$transaction(async (tx) => {
    const updated = await tx.eODReport.updateMany({
      where: { id: reportId, outlet_id: outletId, status: { not: 'locked' } },
      data: {
        ...snapshotToReportData(outletId, dateKey, snapshot),
        status: 'locked',
        cash_actual: cashActual,
        cash_difference: cashDiff,
        closed_by: userId,
        closed_at: new Date(),
      },
    });
    if (updated.count === 0) throw new ConflictError('Report is already locked');
    if (tx.auditLog?.create) {
      await tx.auditLog.create({
        data: {
          user_id: userId, outlet_id: outletId,
          action: 'EOD_LOCKED', entity_type: 'eod_report', entity_id: reportId,
          metadata: { report_date: dateKey, total_revenue: snapshot.total_revenue, cash_variance: cashDiff },
        },
      });
    }
    return tx.eODReport.findFirst({
      where: { id: reportId },
      include: { closer: { select: { full_name: true, email: true } } },
    });
  });

  await syncDailySummary(prisma, outletId, dateKey, snapshot);
  broadcastEod(outletId, locked);
  return {
    ...locked,
    expected_cash: expectedCash(locked.opening_cash, locked.cash_system),
    counted_cash: toNum(locked.cash_actual),
    cash_variance: toNum(locked.cash_difference),
  };
}

const REOPEN_ROLES = ['owner', 'manager', 'super_admin'];

/**
 * Reopen a locked day. Owner/manager only, reason mandatory, audited.
 * @param {object} user - req.user ({id, role})
 */
async function reopenEOD(outletId, reportId, user, reason) {
  const prisma = getDbClient();
  if (!user || !REOPEN_ROLES.includes(user.role)) {
    throw new ForbiddenError('Only an owner or manager can reopen a locked EOD day');
  }
  const cleanReason = String(reason || '').trim();
  if (cleanReason.length < 3) {
    throw new BadRequestError('A reason is required to reopen a locked EOD day');
  }
  const existing = await prisma.eODReport.findFirst({ where: { id: reportId, outlet_id: outletId } });
  if (!existing) throw new BadRequestError('EOD report not found');
  if (existing.status !== 'locked') {
    throw new ConflictError(`EOD report is not locked (status: ${existing.status})`);
  }

  const reopened = await prisma.$transaction(async (tx) => {
    const updated = await tx.eODReport.updateMany({
      where: { id: reportId, outlet_id: outletId, status: 'locked' },
      data: {
        status: 'reopened',
        reopened_by: user.id,
        reopened_at: new Date(),
        reopen_reason: cleanReason,
        reopen_count: { increment: 1 },
      },
    });
    if (updated.count === 0) throw new ConflictError('EOD report is not locked');
    if (tx.auditLog?.create) {
      await tx.auditLog.create({
        data: {
          user_id: user.id, outlet_id: outletId,
          action: 'EOD_REOPENED', entity_type: 'eod_report', entity_id: reportId,
          old_values: {
            status: 'locked',
            closed_by: existing.closed_by,
            closed_at: existing.closed_at,
            total_revenue: toNum(existing.total_revenue),
          },
          new_values: { status: 'reopened' },
          metadata: { reason: cleanReason, reopened_by_role: user.role },
        },
      });
    }
    return tx.eODReport.findFirst({ where: { id: reportId } });
  });

  broadcastEod(outletId, reopened);
  logger.warn('EOD day reopened', { outletId, reportId, by: user.id, role: user.role });
  return reopened;
}

/* ─── Day-close guard for posting paths ─────────────────────────── */

/**
 * Refuse a billing/edit posting whose business date is EOD-locked.
 * No-ops when the Prisma delegate is absent (unit-test mocks); a real DB
 * error propagates (fail closed — other queries in the flow would fail too).
 * @param {object} prisma
 * @param {string} outletId
 * @param {Date|string} [instant] - posting instant (default now)
 */
async function assertBusinessDayOpen(prisma, outletId, instant = new Date()) {
  if (!prisma?.eODReport?.findFirst || !outletId) return { locked: false };
  const outletTz = await resolveOutletTz(prisma, outletId);
  const dateKey = businessDateKey(instant, outletTz);
  const locked = await prisma.eODReport.findFirst({
    where: { outlet_id: outletId, report_date: reportDateValue(dateKey), status: 'locked' },
    select: { id: true },
  });
  if (locked) {
    const err = new ConflictError(
      `Business day ${dateKey} is closed for this outlet (EOD locked). ` +
      'An owner/manager must reopen the day before further billing or edits.'
    );
    err.code = 'DAY_CLOSED';
    throw err;
  }
  return { locked: false, report_date: dateKey };
}

/**
 * Financial edits to an already-paid order post into its paid business
 * date; refuse when that date is locked. (Refunds/cancels post on the
 * current date instead and use assertBusinessDayOpen(now).)
 */
async function assertPaidOrderDayOpen(prisma, order) {
  if (!order?.is_paid) return { locked: false };
  return assertBusinessDayOpen(prisma, order.outlet_id, order.paid_at || order.created_at || new Date());
}

/* ─── Reconciliation ────────────────────────────────────────────── */

/**
 * Cross-check the day: payments/refunds/due/discounts/tax vs order totals.
 * Every check reports expected vs actual; mismatches are flagged, never
 * hidden or force-balanced.
 */
async function reconcileDay(outletId, date = new Date(), tz) {
  const prisma = getDbClient();
  const outletTz = await resolveOutletTz(prisma, outletId, tz);
  const dateKey = businessDateKey(date, outletTz);
  const range = dayRange(dateKey, outletTz);
  const snapshot = await generateSnapshot(outletId, dateKey, outletTz);

  const orders = await prisma.order.findMany({
    where: {
      outlet_id: outletId, is_deleted: false, is_paid: true,
      paid_at: range, status: { notIn: ['cancelled', 'voided'] },
    },
    include: {
      payments: { where: { is_deleted: false } },
      order_items: { where: { is_deleted: false }, select: { item_total: true } },
    },
  });

  const checks = [];
  const addCheck = (code, expectedCents, actualCents, message, extra = {}) => {
    const difference = toMajor(actualCents - expectedCents);
    checks.push({
      code,
      ok: Math.abs(actualCents - expectedCents) <= 100, // ≤1.00 rounding tolerance
      expected: toMajor(expectedCents),
      actual: toMajor(actualCents),
      difference,
      message,
      ...extra,
    });
  };

  // 1. Per-order: net tenders recorded for the order (any date) vs amount
  //    owed (grand_total less loyalty discount already netted in tender).
  let owedCents = 0, tenderedCents = 0;
  const orderMismatches = [];
  for (const order of orders) {
    const owed = toCents(order.grand_total) - toCents(order.loyalty_discount) - toCents(order.refunded_amount);
    let collected = 0, refundOnPayment = 0, refundRows = 0;
    for (const p of order.payments || []) {
      if (p.status === 'success' || p.status === 'completed') {
        collected += toCents(p.amount);
        refundOnPayment += toCents(p.refund_amount);
      } else if (p.status === 'refunded') {
        refundRows += toCents(p.amount) < 0 ? -toCents(p.amount) : toCents(p.refund_amount);
      }
    }
    // One refund may be recorded in both places; it was paid out once.
    const tendered = collected - Math.max(refundOnPayment, refundRows);
    owedCents += owed;
    tenderedCents += tendered;
    if (Math.abs(tendered - owed) > 100) {
      orderMismatches.push({
        order_id: order.id,
        order_number: order.order_number,
        expected: toMajor(owed),
        actual: toMajor(tendered),
        difference: toMajor(tendered - owed),
      });
    }
  }
  addCheck('payments_vs_order_totals', owedCents, tenderedCents,
    'Net tenders on orders paid this day vs their grand totals (less loyalty discount)',
    { mismatched_orders: orderMismatches.slice(0, 50), mismatched_order_count: orderMismatches.length });

  // 2. Method buckets sum to net collected.
  addCheck('method_buckets_vs_net_collected',
    toCents(snapshot.net_collected),
    toCents(snapshot.cash_system) + toCents(snapshot.card_system) +
    toCents(snapshot.upi_system) + toCents(snapshot.other_system),
    'Cash+card+UPI+other buckets vs net collected (due excluded)');

  // 3. Gross - refunds = net.
  addCheck('gross_minus_refunds_vs_net',
    toCents(snapshot.net_collected),
    toCents(snapshot.gross_collected) - toCents(snapshot.refund_amount),
    'Gross collected less refunds vs net collected');

  // 4. Tax split sums to total tax.
  addCheck('tax_split_vs_total_tax',
    toCents(snapshot.total_tax),
    toCents(snapshot.cgst) + toCents(snapshot.sgst) + toCents(snapshot.igst),
    'CGST+SGST+IGST vs total tax on orders paid this day');

  // 5. Item totals vs subtotal; discount sanity (discount ≤ subtotal).
  let itemTotalCents = 0;
  for (const order of orders) {
    for (const oi of order.order_items || []) itemTotalCents += toCents(oi.item_total);
  }
  addCheck('item_totals_vs_subtotal', toCents(snapshot.subtotal), itemTotalCents,
    'Sum of order item totals vs order subtotals');
  checks.push({
    code: 'discount_within_subtotal',
    ok: toCents(snapshot.total_discount) <= toCents(snapshot.subtotal) + 100,
    expected: snapshot.subtotal,
    actual: snapshot.total_discount,
    difference: toMajor(toCents(snapshot.total_discount) - toCents(snapshot.subtotal)),
    message: 'Total discounts (incl. loyalty) must not exceed subtotal',
  });

  // 6. Due receivables created this day (informational, never collected).
  checks.push({
    code: 'due_receivables',
    ok: true,
    expected: 0,
    actual: snapshot.due_system,
    difference: snapshot.due_system,
    message: 'Due/credit tenders recorded this day — receivable, excluded from collected',
  });

  // 7. Locked snapshot vs live numbers (post-lock leakage detector).
  const stored = prisma.eODReport?.findFirst
    ? await prisma.eODReport.findFirst({
      where: { outlet_id: outletId, report_date: reportDateValue(dateKey) },
    })
    : null;
  if (stored?.status === 'locked') {
    addCheck('locked_snapshot_vs_live',
      toCents(stored.total_revenue), toCents(snapshot.net_collected),
      'Locked EOD total vs live net collected — a mismatch means money posted after lock');
    addCheck('locked_cash_vs_live_cash',
      toCents(stored.cash_system), toCents(snapshot.cash_system),
      'Locked cash_system vs live cash collected');
  }

  const mismatches = checks.filter((c) => !c.ok);
  return {
    outlet_id: outletId,
    report_date: dateKey,
    timezone: outletTz,
    status: stored?.status || 'not_started',
    snapshot,
    checks,
    mismatches,
    reconciled: mismatches.length === 0,
  };
}

/* ─── Reads ─────────────────────────────────────────────────────── */

async function getReportByDate(outletId, date) {
  const prisma = getDbClient();
  const outletTz = await resolveOutletTz(prisma, outletId);
  const dateKey = businessDateKey(date, outletTz);
  const existing = await prisma.eODReport.findFirst({
    where: { outlet_id: outletId, report_date: reportDateValue(dateKey) },
    include: { closer: { select: { full_name: true, email: true } } },
  });
  if (existing) {
    return {
      ...existing,
      expected_cash: expectedCash(existing.opening_cash, existing.cash_system),
      counted_cash: toNum(existing.cash_actual),
      cash_variance: toNum(existing.cash_difference),
    };
  }
  const snapshot = await generateSnapshot(outletId, dateKey, outletTz);
  return { id: null, status: 'not_started', ...snapshot };
}

async function getHistory(outletId, limit = 30) {
  const prisma = getDbClient();
  return prisma.eODReport.findMany({
    where: { outlet_id: outletId },
    orderBy: { report_date: 'desc' },
    take: Math.min(Math.max(Number(limit) || 30, 1), 100),
    include: { closer: { select: { full_name: true } } },
  });
}

async function previewToday(outletId) {
  return generateSnapshot(outletId, new Date());
}

module.exports = {
  generateSnapshot,
  saveDraft,
  lockEOD,
  reopenEOD,
  reconcileDay,
  getReportByDate,
  getHistory,
  previewToday,
  assertBusinessDayOpen,
  assertPaidOrderDayOpen,
  classifyMethodBucket,
  businessDateKey,
  computeCashActual,
  computeDifference,
  expectedCash,
  validateDenominations,
  getDenomsForCurrency,
  DENOM_LIST,
  IN_DENOMS,
  AU_DENOMS,
  REOPEN_ROLES,
};
