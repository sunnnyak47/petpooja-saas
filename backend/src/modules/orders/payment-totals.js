/**
 * @fileoverview Net payment totals for an order (paid / refunded / net).
 *
 * Refunds have been recorded three ways historically: negative Payment rows
 * (legacy refundOrder), Payment.refund_amount (Razorpay webhook), and —
 * from Batch 2 — Refund rows. Each source tracks the cumulative refunded
 * total, so the authoritative figure is the MAX of the sources, never their
 * sum (summing would double-count a refund recorded in two places).
 *
 * @module modules/orders/payment-totals
 */

const { round2 } = require('../../utils/money');

/**
 * @param {object} prisma - Prisma client or tx
 * @param {string} orderId
 * @returns {Promise<{paid:number, refunded:number, net:number, payments:Array}>}
 */
async function getPaymentTotals(prisma, orderId) {
  if (!prisma.payment || typeof prisma.payment.findMany !== 'function') {
    // Minimal test doubles: fall back to the legacy success-sum aggregate.
    const agg = await prisma.payment.aggregate({
      where: { order_id: orderId, status: 'success', is_deleted: false },
      _sum: { amount: true },
    });
    const paid = round2(Number(agg._sum.amount) || 0);
    return { paid, refunded: 0, net: paid, payments: [] };
  }

  const payments = await prisma.payment.findMany({
    where: { order_id: orderId, is_deleted: false },
    orderBy: { created_at: 'asc' },
  });

  let paid = 0;
  let legacyNegative = 0;
  let refundFieldTotal = 0;
  for (const p of payments) {
    const amount = Number(p.amount) || 0;
    if (p.status === 'success' && amount > 0) {
      paid += amount;
      refundFieldTotal += Number(p.refund_amount) || 0;
    }
    if (amount < 0) legacyNegative += -amount;
  }

  let refundRowsTotal = 0;
  if (prisma.refund && typeof prisma.refund.findMany === 'function') {
    const refunds = await prisma.refund.findMany({
      where: { order_id: orderId, is_deleted: false, status: { in: ['processed', 'pending_gateway'] } },
      select: { amount: true },
    });
    refundRowsTotal = refunds.reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
  }

  paid = round2(paid);
  const refunded = round2(Math.max(legacyNegative, refundFieldTotal, refundRowsTotal));
  return { paid, refunded, net: round2(paid - refunded), payments };
}

/**
 * A refund is stored twice: as a negative Payment row (the money going out, on
 * the day it went out) and as refund_amount on the payment it reverses. Money
 * reports net both, so each refund was deducted twice. Returns the payments
 * with refund_amount reduced to the part no negative row accounts for.
 * @param {object} prisma
 * @param {object[]} payments - rows with order_id, status, refund_amount
 * @returns {Promise<object[]>}
 */
async function dropMirroredRefunds(prisma, payments) {
  const isMirrorable = (p) => p.status !== 'refunded' && Number(p.refund_amount) > 0 && p.order_id;
  const orderIds = [...new Set((payments || []).filter(isMirrorable).map((p) => p.order_id))];
  if (!orderIds.length) return payments || [];

  // Looked up by order, not by date: the refund may fall on another day.
  const reversals = await prisma.payment.findMany({
    where: { order_id: { in: orderIds }, is_deleted: false, status: 'refunded', amount: { lt: 0 } },
    select: { order_id: true, amount: true, status: true },
  });
  const reversed = new Map();
  for (const row of reversals) {
    if (row.status !== 'refunded' || !(Number(row.amount) < 0)) continue;
    reversed.set(row.order_id, round2((reversed.get(row.order_id) || 0) - Number(row.amount)));
  }
  return payments.map((p) => {
    if (!isMirrorable(p)) return p;
    const left = reversed.get(p.order_id) || 0;
    const mirrored = Math.min(Number(p.refund_amount), left);
    reversed.set(p.order_id, round2(left - mirrored));
    return { ...p, refund_amount: round2(Number(p.refund_amount) - mirrored) };
  });
}

module.exports = { getPaymentTotals, dropMirroredRefunds };
