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

module.exports = { getPaymentTotals };
