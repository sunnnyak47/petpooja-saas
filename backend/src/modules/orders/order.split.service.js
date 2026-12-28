/**
 * @fileoverview Split-bill & multi-tender settlement.
 *
 * Adds two capabilities on top of the single-shot full payment in
 * order.service.processPayment:
 *
 *  1. Progressive multi-tender — settle one bill with several payments over time
 *     (e.g. $30 cash now, $20 card later). Each non-closing tender is recorded as
 *     its own successful Payment row; the order stays in its current lifecycle
 *     status (kitchen flow untouched) until the cumulative tenders cover the
 *     grand total, at which point the closing tender is delegated to
 *     processPayment so ALL finalisation (inventory deduction, table free, loyalty
 *     earn, ledger posting, usage metering, sockets) runs in exactly one place.
 *
 *  2. Split the check — divide a bill equally or by custom amounts so each guest
 *     pays their portion as an independent tender.
 *
 * Partial state is derived from the payments themselves (sum vs grand_total), so
 * order.status is never mutated here — an order can be half-paid while the kitchen
 * still shows it "preparing".
 *
 * @module modules/orders/order.split.service
 */

const { getDbClient } = require('../../config/database');
const { getIO } = require('../../socket/index');
const logger = require('../../config/logger');
const { round2 } = require('../../utils/money');
const { BadRequestError, NotFoundError } = require('../../utils/errors');

const TOLERANCE = 0.01;

/** Loads an order for billing, scoped to the outlet when provided. */
async function _loadOrder(prisma, orderId, outletId) {
  const where = { id: orderId, is_deleted: false };
  if (outletId) where.outlet_id = outletId;
  const order = await prisma.order.findFirst({ where });
  if (!order) throw new NotFoundError('Order not found');
  return order;
}

/** Net tendered for an order (successful tenders minus refunds). */
async function _sumPaid(prisma, orderId) {
  const { getPaymentTotals } = require('./payment-totals');
  return (await getPaymentTotals(prisma, orderId)).net;
}

/**
 * Returns the live bill state for an order: total, what has been tendered so far,
 * the outstanding balance, and the individual tenders.
 *
 * @param {string} orderId
 * @param {string} [outletId]
 * @returns {Promise<object>}
 */
async function getBillSummary(orderId, outletId = null) {
  const prisma = getDbClient();
  const order = await _loadOrder(prisma, orderId, outletId);

  const grandTotal = round2(Number(order.grand_total));
  const { getPaymentTotals } = require('./payment-totals');
  const totals = await getPaymentTotals(prisma, orderId);
  const amountPaid = totals.net;
  const balanceDue = round2(Math.max(grandTotal - amountPaid, 0));

  const payments = await prisma.payment.findMany({
    where: { order_id: orderId, is_deleted: false },
    select: { id: true, method: true, amount: true, status: true, transaction_id: true, processed_at: true, created_at: true },
    orderBy: { created_at: 'asc' },
  });

  return {
    order_id: orderId,
    grand_total: grandTotal,
    amount_paid: amountPaid,
    amount_refunded: totals.refunded,
    refundable_remaining: round2(Math.max(totals.paid - totals.refunded, 0)),
    balance_due: balanceDue,
    is_paid: order.is_paid || balanceDue <= TOLERANCE,
    is_partially_paid: amountPaid > TOLERANCE && balanceDue > TOLERANCE,
    payment_count: payments.length,
    payments,
  };
}

/**
 * Computes split portions for a bill. Pure arithmetic — does not touch the DB.
 *
 * @param {number} grandTotal
 * @param {object} opts
 * @param {'equal'|'amount'} opts.mode
 * @param {number} [opts.count]    number of equal portions (mode 'equal')
 * @param {number[]} [opts.amounts] custom portion amounts (mode 'amount')
 * @returns {{mode:string, total:number, portions:{label:string, amount:number}[]}}
 */
function computeSplit(grandTotal, opts = {}) {
  const total = round2(Number(grandTotal) || 0);
  if (total <= 0) throw new BadRequestError('Order total must be positive to split');
  const mode = opts.mode || 'equal';

  if (mode === 'equal') {
    const count = parseInt(opts.count, 10);
    if (!Number.isInteger(count) || count < 2 || count > 50) {
      throw new BadRequestError('Equal split requires a count between 2 and 50');
    }
    // Paise-exact equal split: distribute the remainder 1 paisa at a time to
    // the first guests (₹839/3 = 279.67/279.67/279.66), never dump it all on
    // the last guest (279.66/279.66/279.68). Portions sum exactly to total.
    const totalPaise = Math.round(total * 100);
    const basePaise = Math.floor(totalPaise / count);
    const remainder = totalPaise - basePaise * count;
    const portions = Array.from({ length: count }, (_, i) => ({
      label: `Guest ${i + 1}`,
      amount: (basePaise + (i < remainder ? 1 : 0)) / 100,
    }));
    return { mode, total, portions };
  }

  if (mode === 'amount') {
    const amounts = Array.isArray(opts.amounts) ? opts.amounts.map((a) => round2(Number(a) || 0)) : [];
    if (amounts.length < 2) throw new BadRequestError('Custom split requires at least 2 amounts');
    if (amounts.some((a) => a < 0)) throw new BadRequestError('Split amounts cannot be negative');
    const sum = round2(amounts.reduce((s, a) => s + a, 0));
    if (Math.abs(sum - total) > TOLERANCE) {
      throw new BadRequestError(`Split amounts (${sum}) must sum to the order total (${total})`);
    }
    return { mode, total, portions: amounts.map((amount, i) => ({ label: `Guest ${i + 1}`, amount })) };
  }

  throw new BadRequestError(`Unknown split mode: ${mode}`);
}


/**
 * Split-by-item portions. Each guest group claims quantities of order
 * items; every item quantity must be claimed exactly once. A portion's
 * amount is its share of the item subtotal applied to the amount being
 * split (balance due), so discount/tax/round-off spread proportionally
 * and portions sum exactly (last portion absorbs rounding).
 *
 * @param {Array} orderItems - DB rows { id, quantity, item_total }
 * @param {number} amountToSplit - balance due being divided
 * @param {Array} groups - [{ label?, items: [{ order_item_id, quantity }] }]
 * @returns {{mode:string, total:number, portions:Array}}
 */
function computeItemSplit(orderItems, amountToSplit, groups) {
  const total = round2(Number(amountToSplit) || 0);
  if (total <= 0) throw new BadRequestError('Nothing due to split');
  if (!Array.isArray(groups) || groups.length < 2) {
    throw new BadRequestError('Item split requires at least 2 guest groups');
  }
  const byId = new Map(orderItems.map((i) => [i.id, i]));
  const claimed = new Map();
  const groupSubtotals = groups.map((group, gi) => {
    if (!Array.isArray(group.items) || group.items.length === 0) {
      throw new BadRequestError(`Guest group ${gi + 1} has no items`);
    }
    let subtotal = 0;
    for (const claim of group.items) {
      const item = byId.get(claim.order_item_id);
      if (!item) throw new BadRequestError(`Order item not found: ${claim.order_item_id}`);
      const qty = Number(claim.quantity);
      if (!Number.isInteger(qty) || qty < 1) {
        throw new BadRequestError('Split item quantity must be a positive integer');
      }
      claimed.set(item.id, (claimed.get(item.id) || 0) + qty);
      if (claimed.get(item.id) > Number(item.quantity)) {
        throw new BadRequestError(`Split claims more than the ordered quantity of '${item.name || item.id}'`);
      }
      subtotal += (Number(item.item_total) / Number(item.quantity)) * qty;
    }
    return round2(subtotal);
  });
  for (const item of orderItems) {
    if ((claimed.get(item.id) || 0) !== Number(item.quantity)) {
      throw new BadRequestError('Every item quantity must be assigned to exactly one guest');
    }
  }
  const itemsSubtotal = round2(groupSubtotals.reduce((sum, v) => sum + v, 0));
  if (!(itemsSubtotal > 0)) throw new BadRequestError('Order items total must be positive to split');

  let allocated = 0;
  const portions = groups.map((group, i) => {
    const amount = i === groups.length - 1
      ? round2(total - allocated)
      : round2((total * groupSubtotals[i]) / itemsSubtotal);
    allocated = round2(allocated + amount);
    return {
      label: group.label || `Guest ${i + 1}`,
      amount,
      items_subtotal: groupSubtotals[i],
      items: group.items,
    };
  });
  return { mode: 'items', total, portions };
}

/** Loads items + balance and computes portions for any split mode. */
async function computeSplitForOrder(orderId, opts, outletId = null) {
  const prisma = getDbClient();
  const summary = await getBillSummary(orderId, outletId);
  const amountToSplit = summary.balance_due > 0 ? summary.balance_due : summary.grand_total;
  if ((opts.mode || 'equal') === 'items') {
    const items = await prisma.orderItem.findMany({
      where: { order_id: orderId, is_deleted: false },
    });
    return { ...computeItemSplit(items, amountToSplit, opts.groups), summary };
  }
  return { ...computeSplit(amountToSplit, opts), summary };
}

/**
 * Records a single tender against an order.
 *
 * If the tender covers the remaining balance it is delegated to
 * order.service.processPayment, which finalises the order. Otherwise it is stored
 * as a partial tender and the order stays open with a reduced balance.
 *
 * Cash overpayment is allowed (change returned); card/other methods may not exceed
 * the balance.
 *
 * @param {string} orderId
 * @param {object} paymentData  { method, amount, transaction_id?, splits?, loyalty_points_redeem? }
 * @param {string} staffId
 * @param {string} [outletId]
 * @returns {Promise<object>}
 */
async function recordTender(orderId, paymentData, staffId, outletId = null) {
  const prisma = getDbClient();
  const order = await _loadOrder(prisma, orderId, outletId);

  const idempotencyKey = paymentData.idempotency_key
    ? String(paymentData.idempotency_key).slice(0, 100) : null;
  if (idempotencyKey && prisma.payment.findFirst) {
    const existing = await prisma.payment.findFirst({
      where: { outlet_id: order.outlet_id, idempotency_key: idempotencyKey, is_deleted: false },
    });
    if (existing) {
      if (existing.order_id !== orderId
        || round2(Number(existing.amount)) !== round2(Number(paymentData.amount))) {
        throw new BadRequestError('Idempotency key already used for a different tender');
      }
      const summary = await getBillSummary(orderId, outletId);
      return {
        closed: summary.balance_due <= TOLERANCE,
        idempotent_replay: true,
        change_due: 0,
        grand_total: summary.grand_total,
        amount_paid: summary.amount_paid,
        balance_due: summary.balance_due,
        payment: existing,
      };
    }
  }

  if (order.is_paid) throw new BadRequestError('Order is already paid');
  if (['cancelled', 'voided'].includes(order.status)) {
    throw new BadRequestError(`Cannot tender against a ${order.status} order`);
  }
  await require('../reports/eod.service').assertBusinessDayOpen(prisma, order.outlet_id);

  // Same manual-tender guard as processPayment (M-P0-3): gateway-labelled
  // methods need a verified gateway payment; online_prepaid/wallet/due and
  // bare loyalty_points tenders are rejected; manual upi_razorpay (the POS
  // UPI-QR button) normalises to 'upi'.
  const paymentService = require('../integrations/payment.service');
  const razorpayPaymentId = paymentData.razorpay_payment_id || null;
  const classified = paymentService.classifyManualPayment({
    method: paymentData.method,
    razorpayPaymentId,
    loyaltyPointsRedeem: paymentData.loyalty_points_redeem,
  });
  if (classified.due) {
    throw new BadRequestError("Method 'due' cannot be recorded as a tender — use the full payment endpoint for a credit sale");
  }
  const method = classified.method;
  const amount = round2(Number(paymentData.amount));
  let gatewayPayment = null;
  if (classified.gateway) {
    gatewayPayment = await paymentService.verifyGatewayPaymentForOrder({
      razorpayPaymentId,
      razorpayOrderId: paymentData.razorpay_order_id || null,
      orderId,
      expectedAmount: amount,
    });
    const reused = await prisma.payment.findFirst({
      where: { transaction_id: razorpayPaymentId, status: 'success', is_deleted: false },
      select: { id: true },
    });
    if (reused) throw new BadRequestError('This Razorpay payment has already been recorded');
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new BadRequestError('Tender amount must be greater than zero');
  }

  const grandTotal = round2(Number(order.grand_total));
  const alreadyPaid = await _sumPaid(prisma, orderId);
  const balanceDue = round2(grandTotal - alreadyPaid);

  // A loyalty redemption can only be reconciled at finalisation (processPayment
  // decrements the balance), so any tender carrying points must be a closing one.
  const redeemingPoints = Number(paymentData.loyalty_points_redeem) > 0;

  // Decide change handling for overpayment.
  let change = 0;
  let closingAmount = amount;
  if (amount > balanceDue + TOLERANCE) {
    if (method === 'cash') {
      change = round2(amount - balanceDue);
      closingAmount = balanceDue; // record only what was owed; rest is change
    } else {
      throw new BadRequestError(
        `Tender ${amount} exceeds the balance due ${balanceDue}. Overpayment is only allowed for cash.`,
      );
    }
  }

  if (Array.isArray(paymentData.splits) && paymentData.splits.length) {
    let legSum = 0;
    for (const leg of paymentData.splits) {
      const c = paymentService.classifyManualPayment({
        method: leg.method, razorpayPaymentId: null, loyaltyPointsRedeem: 0,
      });
      if (c.due) throw new BadRequestError("A split leg cannot use method 'due'");
      leg.method = c.method;
      legSum = round2(legSum + (Number(leg.amount) || 0));
    }
    if (Math.abs(legSum - amount) > TOLERANCE) {
      throw new BadRequestError(`Split legs (${legSum}) must sum to the tender amount (${amount})`);
    }
  }

  const isClosing = redeemingPoints || amount >= balanceDue - TOLERANCE;

  if (isClosing) {
    // Delegate to the single finalisation path. For a capped cash overpayment we
    // pass the balance as the amount so processPayment's reconciliation matches.
    const orderService = require('./order.service');
    const finalizeData = { ...paymentData, method, amount: redeemingPoints ? amount : closingAmount };
    const result = await orderService.processPayment(orderId, finalizeData, staffId, outletId);
    return {
      closed: true,
      change_due: change,
      grand_total: grandTotal,
      amount_paid: grandTotal,
      balance_due: 0,
      payment: result.payment,
    };
  }

  // ── Partial tender — record and keep the order open ──
  // Lock the order row and re-check the balance inside the transaction:
  // two concurrent tenders serialise, so together they can never
  // over-collect (the loser sees the winner's tender and is rejected /
  // must retry against the new balance).
  const payment = await prisma.$transaction(async (tx) => {
    if (typeof tx.$queryRawUnsafe === 'function') {
      await tx.$queryRawUnsafe('SELECT id FROM orders WHERE id = $1::uuid FOR UPDATE', orderId);
    }
    const fresh = await tx.order.findFirst({ where: { id: orderId, is_deleted: false } });
    if (!fresh || fresh.is_paid || ['cancelled', 'voided'].includes(fresh.status)) {
      throw new BadRequestError('Order is no longer open for tenders');
    }
    const netNow = await _sumPaid(tx, orderId);
    const balanceNow = round2(round2(Number(fresh.grand_total)) - netNow);
    if (amount > balanceNow + TOLERANCE) {
      throw new BadRequestError(
        `Tender ${amount} exceeds the balance due ${balanceNow}. Refresh the bill and retry.`,
      );
    }
    if (amount >= balanceNow - TOLERANCE) {
      throw new BadRequestError('Tender now covers the full balance — retry to close the bill');
    }
    const p = await tx.payment.create({
      data: {
        outlet_id: order.outlet_id, order_id: orderId,
        method, amount: closingAmount,
        transaction_id: razorpayPaymentId || paymentData.transaction_id || null,
        ...(gatewayPayment ? {
          gateway_response: {
            gateway: 'razorpay',
            razorpay_payment_id: gatewayPayment.id,
            razorpay_order_id: gatewayPayment.order_id,
            status: gatewayPayment.status,
            amount: Number(gatewayPayment.amount) / 100,
            currency: gatewayPayment.currency,
            method: gatewayPayment.method,
          },
        } : {}),
        status: 'success', processed_by: staffId, processed_at: new Date(),
        idempotency_key: idempotencyKey,
      },
    });
    if (Array.isArray(paymentData.splits) && paymentData.splits.length) {
      for (const s of paymentData.splits) {
        await tx.paymentSplit.create({
          data: { payment_id: p.id, method: s.method, amount: round2(Number(s.amount) || 0), transaction_id: s.transaction_id || null },
        });
      }
    }
    return p;
  });

  const newPaid = round2(alreadyPaid + closingAmount);
  const newBalance = round2(grandTotal - newPaid);

  const io = getIO();
  if (io) {
    io.of('/orders').to(`outlet:${order.outlet_id}`).emit('order_partial_payment', {
      order_id: orderId, amount_paid: newPaid, balance_due: newBalance,
    });
  }

  logger.info('Partial tender recorded', { orderId, method, amount: closingAmount, balance_due: newBalance });

  return {
    closed: false,
    change_due: 0,
    grand_total: grandTotal,
    amount_paid: newPaid,
    balance_due: newBalance,
    payment,
  };
}


/**
 * Executes a split bill: computes portions (equal / amount / items) from
 * the live balance, then records one tender per portion. Each tender
 * carries a derived idempotency key (`<split_key>:<index>`) so retrying a
 * half-completed split resumes instead of double-collecting. If a tender
 * fails mid-split, earlier portions stay recorded (real money) and the
 * error reports how many completed.
 *
 * @param {string} orderId
 * @param {object} data - { mode, count?, amounts?, groups?, tenders:
 *   [{ method, transaction_id?, razorpay_payment_id?, razorpay_order_id? }],
 *   idempotency_key? }
 * @param {string} staffId
 * @param {string} [outletId]
 */
async function executeSplit(orderId, data, staffId, outletId = null) {
  const { portions, summary } = await computeSplitForOrder(orderId, data, outletId);
  if (summary.is_paid || summary.balance_due <= TOLERANCE) {
    throw new BadRequestError('Order is already paid');
  }
  const tenders = Array.isArray(data.tenders) ? data.tenders : [];
  if (tenders.length !== portions.length) {
    throw new BadRequestError(
      `Split has ${portions.length} portions but ${tenders.length} tenders were supplied`,
    );
  }
  const splitKey = data.idempotency_key
    ? String(data.idempotency_key).slice(0, 80)
    : `split-${orderId}-${Date.now()}`;

  const results = [];
  for (let i = 0; i < portions.length; i += 1) {
    try {
      const result = await recordTender(orderId, {
        ...tenders[i],
        amount: portions[i].amount,
        idempotency_key: `${splitKey}:${i}`,
      }, staffId, outletId);
      results.push({ label: portions[i].label, amount: portions[i].amount, ...result });
    } catch (err) {
      err.completedPortions = results.length;
      err.message = `Split stopped at portion ${i + 1} of ${portions.length} `
        + `(${results.length} recorded): ${err.message}`;
      throw err;
    }
  }
  const finalSummary = await getBillSummary(orderId, outletId);
  return {
    mode: data.mode || 'equal',
    portions: results,
    grand_total: finalSummary.grand_total,
    amount_paid: finalSummary.amount_paid,
    balance_due: finalSummary.balance_due,
    closed: finalSummary.balance_due <= TOLERANCE,
  };
}

module.exports = {
  getBillSummary,
  computeSplit,
  computeItemSplit,
  computeSplitForOrder,
  recordTender,
  executeSplit,
};
