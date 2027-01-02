/**
 * @fileoverview Refunds — partial/full, manual and Razorpay gateway.
 *
 * Batch 2 (M-P1-5). Guarantees:
 *  - amount must be > 0 and <= (amount actually paid - already refunded);
 *    the check runs inside a transaction that locks the order row, so
 *    concurrent refunds serialise and double/over-refund is impossible.
 *  - idempotency_key: a retry returns the original refund instead of
 *    refunding twice (also forwarded to Razorpay as X-Refund-Idempotency).
 *  - Razorpay refunds only via the real refund API; unconfigured gateway
 *    is an honest 503 BEFORE any DB write, never a mock success. The
 *    refund is reserved in the DB (status pending_gateway, counts against
 *    refundable) before the API call, then marked processed — or the
 *    reservation is rolled back if the gateway rejects.
 *  - manual cash/UPI/card-machine refunds need a manager/owner caller or a
 *    manager PIN, and write Refund + negative Payment + audit rows atomically.
 *  - order state stays consistent: partial refund keeps status 'paid';
 *    full refund of a paid order flips to 'refunded'; refunding tenders on
 *    an unpaid bill re-opens the balance (net-paid maths everywhere).
 *  - loyalty: earned points clawed back proportionally; redeemed points
 *    returned on a full refund.
 *
 * @module modules/orders/refund.service
 */

const { getDbClient } = require('../../config/database');
const logger = require('../../config/logger');
const { BadRequestError, ForbiddenError, NotFoundError, AppError } = require('../../utils/errors');
const { round2 } = require('../../utils/money');
const { getPaymentTotals } = require('./payment-totals');
const { assertOwned } = require('../../utils/tenant-scope');

const MANAGER_ROLES = ['super_admin', 'owner', 'manager'];
const MANUAL_METHODS = ['cash', 'upi', 'card', 'card_pine_labs', 'eftpos', 'paytm'];

function isGatewayPayment(payment) {
  if (!payment) return false;
  if (payment.gateway_response && payment.gateway_response.gateway === 'razorpay') return true;
  return typeof payment.transaction_id === 'string' && payment.transaction_id.startsWith('pay_');
}

/** Loyalty adjustments inside the refund transaction. */
async function adjustLoyalty(tx, order, { amount, paidTotal, isFullRefund }) {
  if (!order.customer_id || !(paidTotal > 0)) return;
  if (!tx.loyaltyTransaction || !tx.loyaltyPoints) return;
  const txns = await tx.loyaltyTransaction.findMany({
    where: { order_id: order.id, type: 'earn' },
    select: { points: true },
  });
  const earned = txns.reduce((sum, t) => sum + (Number(t.points) || 0), 0);
  const clawback = Math.min(earned, Math.floor((earned * amount) / paidTotal));
  const returned = isFullRefund ? (Number(order.loyalty_points_used) || 0) : 0;
  const delta = returned - clawback;
  if (delta === 0) return;

  const loyalty = await tx.loyaltyPoints.findFirst({ where: { customer_id: order.customer_id } });
  if (!loyalty) return;
  // Never drive the balance negative: claw back only what is still there.
  const applied = delta < 0 ? -Math.min(-delta, Number(loyalty.current_balance) || 0) : delta;
  if (applied === 0) return;
  const updated = await tx.loyaltyPoints.update({
    where: { id: loyalty.id },
    data: { current_balance: { increment: applied } },
  });
  await tx.loyaltyTransaction.create({
    data: {
      customer_id: order.customer_id,
      outlet_id: order.outlet_id,
      order_id: order.id,
      type: applied < 0 ? 'refund_clawback' : 'refund_return',
      points: applied,
      balance_after: updated.current_balance,
      description: applied < 0
        ? `Clawed back ${-applied} pts for refund of ${amount}`
        : `Returned ${applied} redeemed pts on full refund`,
    },
  });
}

/**
 * Processes a refund against an order.
 * @param {object} args
 * @param {string} args.orderId
 * @param {object} args.data - { refund_amount|amount, reason, method?, payment_id?,
 *   manager_pin?, idempotency_key? } method: 'original' (default) | manual rail
 * @param {object} args.actor - req.user ({ id, role, outlet_id, head_office_id })
 * @param {object} [deps] - test injection { prisma, razorpayRefund, authorizePin }
 * @returns {Promise<object>} refund result with remaining refundable balance
 */
async function processRefund({ orderId, data, actor }, deps = {}) {
  const prisma = deps.prisma || getDbClient();
  const amount = round2(Number(data.refund_amount ?? data.amount) || 0);
  if (!(amount > 0)) throw new BadRequestError('Refund amount must be greater than zero');
  if (!data.reason || String(data.reason).trim().length < 3) {
    throw new BadRequestError('A refund reason is required');
  }
  const idempotencyKey = data.idempotency_key ? String(data.idempotency_key).slice(0, 100) : null;
  const requestedMethod = String(data.method || 'original').toLowerCase();

  const order = await prisma.order.findFirst({
    where: { id: orderId, is_deleted: false },
    include: { outlet: { select: { head_office_id: true } } },
  });
  // Tenant scope (the route also guards; service must not trust callers).
  // Cross-tenant order id 404s like a missing one (Batch 3A). A synthesised
  // legacy actor with no outlet/HO fails closed here.
  await assertOwned(order, actor, { label: 'Order' });

  // Idempotent retry: return the original outcome, never refund twice.
  if (idempotencyKey && prisma.refund) {
    const existing = await prisma.refund.findFirst({
      where: { outlet_id: order.outlet_id, idempotency_key: idempotencyKey, is_deleted: false },
    });
    if (existing) {
      if (existing.order_id !== orderId || round2(Number(existing.amount)) !== amount) {
        throw new BadRequestError('Idempotency key already used for a different refund');
      }
      const totals = await getPaymentTotals(prisma, orderId);
      return {
        refund: existing, idempotent_replay: true,
        amount_refunded_total: totals.refunded,
        refundable_remaining: round2(Math.max(totals.paid - totals.refunded, 0)),
      };
    }
  }

  // Role gate: manager/owner caller, or a manager PIN for this outlet.
  let authorizedBy = null;
  if (!MANAGER_ROLES.includes(actor?.role)) {
    if (!data.manager_pin) {
      throw new ForbiddenError('Refunds require a manager/owner role or a manager PIN');
    }
    const authorizePin = deps.authorizePin
      || require('./order.service').authorizeManagerPin;
    const manager = await authorizePin(prisma, data.manager_pin, order.outlet_id);
    authorizedBy = manager.user_id;
  } else if (data.manager_pin) {
    const authorizePin = deps.authorizePin
      || require('./order.service').authorizeManagerPin;
    const manager = await authorizePin(prisma, data.manager_pin, order.outlet_id);
    authorizedBy = manager.user_id;
  }

  // ── Reserve inside a transaction that locks the order row ──
  const reservation = await prisma.$transaction(async (tx) => {
    if (typeof tx.$queryRawUnsafe === 'function') {
      await tx.$queryRawUnsafe('SELECT id FROM orders WHERE id = $1::uuid FOR UPDATE', orderId);
    }
    const fresh = await tx.order.findFirst({ where: { id: orderId, is_deleted: false } });
    if (!fresh) throw new NotFoundError('Order not found');
    if (['cancelled', 'voided'].includes(fresh.status)) {
      throw new BadRequestError(`Cannot refund a ${fresh.status} order`);
    }

    // Terminal (Tyro) refund: the money already moved at the EFTPOS terminal.
    // Scoped to this order's outlet so a foreign terminal txn can't be attached,
    // and single-use so one terminal refund can't back two refund rows.
    let terminalTxn = null;
    if (data.terminal_transaction_id) {
      terminalTxn = await tx.terminalTransaction.findFirst({
        where: {
          id: data.terminal_transaction_id, outlet_id: fresh.outlet_id,
          type: 'refund', status: 'approved', payment_id: null,
        },
        select: { id: true, tyro_reference: true, our_ref: true },
      });
      if (!terminalTxn) {
        throw new BadRequestError('Terminal refund transaction not found, not approved or already recorded');
      }
    }

    const totals = await getPaymentTotals(tx, orderId);
    if (!(totals.paid > 0)) throw new BadRequestError('No completed payment found for this order');
    const refundable = round2(totals.paid - totals.refunded);
    if (amount > refundable + 0.001) {
      throw new BadRequestError(
        `Refund amount ${amount} exceeds refundable balance ${refundable} `
        + `(paid ${totals.paid}, already refunded ${totals.refunded})`,
      );
    }

    const successPayments = totals.payments.filter(
      (p) => p.status === 'success' && Number(p.amount) > 0,
    );
    let target = null;
    if (data.payment_id) {
      target = successPayments.find((p) => p.id === data.payment_id) || null;
      if (!target) throw new NotFoundError('Payment not found on this order');
    }

    // Decide the rail.
    let method;
    let gateway = false;
    if (requestedMethod === 'original') {
      target = target
        || successPayments.find((p) => round2(Number(p.amount) - (Number(p.refund_amount) || 0)) >= amount)
        || successPayments[successPayments.length - 1];
      if (isGatewayPayment(target)) {
        gateway = true;
        method = target.method;
      } else {
        method = MANUAL_METHODS.includes(target.method) ? target.method : 'cash';
      }
    } else if (requestedMethod === 'razorpay' || requestedMethod === 'gateway') {
      target = target || successPayments.find((p) => isGatewayPayment(p));
      if (!target || !isGatewayPayment(target)) {
        throw new BadRequestError('No Razorpay gateway payment found on this order');
      }
      gateway = true;
      method = target.method;
    } else if (MANUAL_METHODS.includes(requestedMethod)) {
      method = requestedMethod;
      target = target
        || successPayments.find((p) => round2(Number(p.amount) - (Number(p.refund_amount) || 0)) >= amount)
        || successPayments[successPayments.length - 1];
    } else {
      throw new BadRequestError(
        `Refund method '${requestedMethod}' is not supported — use original, cash or upi`,
      );
    }

    if (gateway) {
      const targetRefundable = round2(Number(target.amount) - (Number(target.refund_amount) || 0));
      if (amount > targetRefundable + 0.001) {
        throw new BadRequestError(
          `Refund amount ${amount} exceeds refundable balance ${targetRefundable} on the gateway payment`,
        );
      }
      // Fail BEFORE writing anything when the gateway is unconfigured.
      if (!deps.razorpayRefund) {
        require('../integrations/payment.service').assertRazorpayConfigured();
      }
    }

    const isFullRefund = round2(totals.refunded + amount) >= totals.paid - 0.001;
    const refund = await tx.refund.create({
      data: {
        outlet_id: fresh.outlet_id,
        order_id: orderId,
        payment_id: target?.id || null,
        amount,
        method,
        status: gateway ? 'pending_gateway' : 'processed',
        reason: data.reason,
        idempotency_key: idempotencyKey,
        processed_by: actor?.id || null,
        authorized_by: authorizedBy,
      },
    });

    // Count the reservation against refundable immediately (both rails):
    // order + target payment cumulative refunded amounts.
    await tx.order.update({
      where: { id: orderId },
      data: {
        refunded_amount: round2((Number(fresh.refunded_amount) || 0) + amount),
        ...(isFullRefund && fresh.is_paid ? { status: 'refunded' } : {}),
      },
    });
    if (target) {
      await tx.payment.update({
        where: { id: target.id },
        data: {
          refund_amount: round2((Number(target.refund_amount) || 0) + amount),
          refund_reason: data.reason,
        },
      });
    }

    let negativePayment = null;
    if (!gateway) {
      negativePayment = await tx.payment.create({
        data: {
          outlet_id: fresh.outlet_id,
          order_id: orderId,
          method,
          amount: -amount,
          status: 'refunded',
          transaction_id: terminalTxn
            ? (terminalTxn.tyro_reference || terminalTxn.our_ref)
            : (idempotencyKey ? `RFND-${idempotencyKey}`.slice(0, 100) : `RFND-${refund.id}`),
          processed_by: actor?.id || null,
          processed_at: new Date(),
          gateway_response: { refund_id: refund.id, manual: true },
        },
      });
      if (terminalTxn) {
        await tx.terminalTransaction.update({
          where: { id: terminalTxn.id },
          data: { payment_id: negativePayment.id },
        });
      }
      await adjustLoyalty(tx, fresh, { amount, paidTotal: totals.paid, isFullRefund });
    }

    await tx.auditLog.create({
      data: {
        user_id: actor?.id || null,
        outlet_id: fresh.outlet_id,
        action: gateway ? 'REFUND_RESERVED_GATEWAY' : 'REFUND_PROCESSED',
        entity_type: 'order',
        entity_id: orderId,
        new_values: {
          refund_id: refund.id, amount, method, reason: data.reason,
          payment_id: target?.id || null, authorized_by: authorizedBy,
          actor_role: actor?.role || null, full_refund: isFullRefund,
        },
      },
    });

    return {
      refund, gateway, method, target, isFullRefund,
      paidTotal: totals.paid, refundedBefore: totals.refunded,
      order: fresh, negativePayment,
    };
  });

  let { refund } = reservation;

  // ── Gateway rail: real Razorpay refund API, outside the DB tx ──
  if (reservation.gateway) {
    const razorpayRefund = deps.razorpayRefund
      || require('../integrations/payment.service').initiateRazorpayRefund;
    try {
      const gatewayRefund = await razorpayRefund(
        reservation.target.transaction_id, amount, data.reason, { idempotencyKey },
      );
      refund = await prisma.$transaction(async (tx) => {
        const updated = await tx.refund.update({
          where: { id: refund.id },
          data: { status: 'processed', gateway_refund_id: gatewayRefund.id },
        });
        await tx.payment.create({
          data: {
            outlet_id: reservation.order.outlet_id,
            order_id: orderId,
            method: reservation.method,
            amount: -amount,
            status: 'refunded',
            transaction_id: gatewayRefund.id,
            refund_id: gatewayRefund.id,
            refund_reason: data.reason,
            processed_by: actor?.id || null,
            processed_at: new Date(),
            gateway_response: {
              gateway: 'razorpay', refund_id: gatewayRefund.id,
              razorpay_payment_id: reservation.target.transaction_id,
              status: gatewayRefund.status,
            },
          },
        });
        if (reservation.target) {
          await tx.payment.update({
            where: { id: reservation.target.id },
            data: { refund_id: gatewayRefund.id },
          });
        }
        await adjustLoyalty(tx, reservation.order, {
          amount, paidTotal: reservation.paidTotal, isFullRefund: reservation.isFullRefund,
        });
        await tx.auditLog.create({
          data: {
            user_id: actor?.id || null,
            outlet_id: reservation.order.outlet_id,
            action: 'REFUND_PROCESSED',
            entity_type: 'order',
            entity_id: orderId,
            new_values: {
              refund_id: refund.id, gateway_refund_id: gatewayRefund.id,
              amount, method: reservation.method, reason: data.reason,
            },
          },
        });
        return updated;
      });
    } catch (err) {
      // Roll the reservation back so the money is refundable again, and
      // keep a failed row + audit for reconciliation. Never fake success.
      try {
        await prisma.$transaction(async (tx) => {
          await tx.refund.update({ where: { id: refund.id }, data: { status: 'failed' } });
          const current = await tx.order.findFirst({ where: { id: orderId } });
          await tx.order.update({
            where: { id: current.id },
            data: {
              refunded_amount: round2(Math.max((Number(current.refunded_amount) || 0) - amount, 0)),
              ...(reservation.isFullRefund && current.status === 'refunded' ? { status: 'paid' } : {}),
            },
          });
          if (reservation.target) {
            const targetNow = await tx.payment.findFirst({ where: { id: reservation.target.id } });
            if (targetNow) {
              await tx.payment.update({
                where: { id: targetNow.id },
                data: { refund_amount: round2(Math.max((Number(targetNow.refund_amount) || 0) - amount, 0)) },
              });
            }
          }
          await tx.auditLog.create({
            data: {
              user_id: actor?.id || null,
              outlet_id: reservation.order.outlet_id,
              action: 'REFUND_GATEWAY_FAILED',
              entity_type: 'order',
              entity_id: orderId,
              new_values: { refund_id: refund.id, amount, error: err.message },
            },
          });
        });
      } catch (rollbackErr) {
        logger.error('Refund reservation rollback failed — pending_gateway row needs reconciliation', {
          refundId: refund.id, error: rollbackErr.message,
        });
      }
      throw err instanceof AppError ? err : new AppError(`Razorpay refund failed: ${err.message}`, 502);
    }
  }

  // Full-refund side effects (existing behaviour): restock + ledger reversal.
  if (reservation.isFullRefund) {
    try {
      const inventoryService = require('../inventory/inventory.service');
      await inventoryService.restockFromCancelledOrder(orderId);
    } catch (invErr) {
      logger.warn('Restock after refund failed (non-fatal)', { orderId, error: invErr.message });
    }
  }
  setImmediate(() => {
    try {
      require('../accounting/accounting.posting.service')
        .reverseOrderRefund(reservation.order, amount)
        .catch((e) => logger.warn('Ledger reverseOrderRefund failed', { error: e.message }));
    } catch (e) { logger.warn('Ledger refund hook error', { error: e.message }); }
  });

  const refundedTotal = round2(reservation.refundedBefore + amount);
  logger.info('Refund processed', { orderId, amount, method: reservation.method, refundId: refund.id });
  return {
    refund,
    payment: reservation.negativePayment,
    amount_refunded_total: refundedTotal,
    refundable_remaining: round2(Math.max(reservation.paidTotal - refundedTotal, 0)),
    full_refund: reservation.isFullRefund,
    order_status: reservation.isFullRefund && reservation.order.is_paid ? 'refunded' : reservation.order.status,
  };
}


/**
 * Finalise a pending_gateway refund the gateway confirms as processed.
 * Idempotent: the pending→processed flip is a conditional updateMany, so
 * only one reconciler (or the original request) wins; the negative Payment
 * row is created only if absent. Loyalty/audit mirror processRefund.
 */
async function finaliseGatewayRefund(prisma, refund, gatewayRefund, actor) {
  const amount = round2(Number(refund.amount));
  return prisma.$transaction(async (tx) => {
    const flipped = await tx.refund.updateMany({
      where: { id: refund.id, status: 'pending_gateway' },
      data: { status: 'processed', gateway_refund_id: gatewayRefund.id },
    });
    if (flipped.count === 0) return { outcome: 'already_finalised' };

    const order = await tx.order.findFirst({ where: { id: refund.order_id } });
    const existingNeg = await tx.payment.findFirst({
      where: { order_id: refund.order_id, transaction_id: gatewayRefund.id, is_deleted: false },
      select: { id: true },
    });
    if (!existingNeg) {
      await tx.payment.create({
        data: {
          outlet_id: refund.outlet_id,
          order_id: refund.order_id,
          method: refund.method,
          amount: -amount,
          status: 'refunded',
          transaction_id: gatewayRefund.id,
          refund_id: gatewayRefund.id,
          refund_reason: refund.reason,
          processed_by: refund.processed_by || actor?.id || null,
          processed_at: new Date(),
          gateway_response: {
            gateway: 'razorpay', refund_id: gatewayRefund.id,
            status: gatewayRefund.status, reconciled: true,
          },
        },
      });
    }
    if (refund.payment_id) {
      await tx.payment.update({
        where: { id: refund.payment_id },
        data: { refund_id: gatewayRefund.id },
      });
    }
    if (order) {
      const totals = await getPaymentTotals(tx, refund.order_id);
      const isFullRefund = totals.paid > 0 && totals.refunded >= totals.paid - 0.001;
      await adjustLoyalty(tx, order, { amount, paidTotal: totals.paid, isFullRefund });
      if (isFullRefund && order.is_paid && order.status !== 'refunded') {
        await tx.order.update({ where: { id: order.id }, data: { status: 'refunded' } });
      }
    }
    await tx.auditLog.create({
      data: {
        user_id: actor?.id || null,
        outlet_id: refund.outlet_id,
        action: 'REFUND_RECONCILED_PROCESSED',
        entity_type: 'order',
        entity_id: refund.order_id,
        new_values: { refund_id: refund.id, gateway_refund_id: gatewayRefund.id, amount },
      },
    });
    return { outcome: 'processed' };
  });
}

/**
 * Roll back a pending_gateway reservation the gateway confirms as failed
 * (or never created): refundable balance is restored exactly once via the
 * conditional pending→failed flip.
 */
async function failGatewayRefund(prisma, refund, reason, actor) {
  const amount = round2(Number(refund.amount));
  return prisma.$transaction(async (tx) => {
    const flipped = await tx.refund.updateMany({
      where: { id: refund.id, status: 'pending_gateway' },
      data: { status: 'failed' },
    });
    if (flipped.count === 0) return { outcome: 'already_finalised' };

    const order = await tx.order.findFirst({ where: { id: refund.order_id } });
    if (order) {
      await tx.order.update({
        where: { id: order.id },
        data: {
          refunded_amount: round2(Math.max((Number(order.refunded_amount) || 0) - amount, 0)),
          ...(order.status === 'refunded' ? { status: 'paid' } : {}),
        },
      });
    }
    if (refund.payment_id) {
      const target = await tx.payment.findFirst({ where: { id: refund.payment_id } });
      if (target) {
        await tx.payment.update({
          where: { id: target.id },
          data: { refund_amount: round2(Math.max((Number(target.refund_amount) || 0) - amount, 0)) },
        });
      }
    }
    await tx.auditLog.create({
      data: {
        user_id: actor?.id || null,
        outlet_id: refund.outlet_id,
        action: 'REFUND_RECONCILED_FAILED',
        entity_type: 'order',
        entity_id: refund.order_id,
        new_values: { refund_id: refund.id, amount, reason },
      },
    });
    return { outcome: 'failed' };
  });
}

/**
 * Reconcile refunds stuck in pending_gateway (process died mid-call, gateway
 * response lost, or gateway still processing). Polls Razorpay per refund:
 *  - gateway processed → finalise locally (idempotent)
 *  - gateway failed    → roll the reservation back (idempotent)
 *  - gateway pending   → leave for the next run
 *  - no gateway_refund_id locally → list the payment's refunds; adopt the
 *    single amount-matching unrecorded one, fail the reservation when
 *    Razorpay holds none (the call never landed), and leave ambiguous
 *    matches pending for a human instead of guessing with money.
 * Unconfigured gateway = honest 503 before any DB write; never mock success.
 *
 * @param {object} [args]
 * @param {?object} [args.actor] - req.user to scope to their tenant; null = job (all)
 * @param {number} [args.limit=50]
 * @param {number} [args.olderThanMinutes=5] - don't race in-flight refunds
 * @param {object} [deps] - test injection { prisma, fetchRefund, fetchPaymentRefunds }
 * @returns {Promise<{checked:number, processed:number, failed:number,
 *   still_pending:number, ambiguous:number, errors:object[]}>}
 */
async function reconcilePendingRefunds(args = {}, deps = {}) {
  const prisma = deps.prisma || getDbClient();
  const paymentService = require('../integrations/payment.service');
  const fetchRefund = deps.fetchRefund || paymentService.fetchRazorpayRefund;
  const fetchPaymentRefunds = deps.fetchPaymentRefunds || paymentService.fetchRazorpayPaymentRefunds;
  if (!deps.fetchRefund && !deps.fetchPaymentRefunds) {
    paymentService.assertRazorpayConfigured(); // 503, no mock success
  }

  const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 200);
  const olderThanMinutes = Math.max(Number(args.olderThanMinutes ?? 5), 0);
  const cutoff = new Date(Date.now() - olderThanMinutes * 60 * 1000);

  const where = {
    status: 'pending_gateway', is_deleted: false,
    created_at: { lt: cutoff },
  };
  const actor = args.actor || null;
  if (actor && actor.role !== 'super_admin') {
    if (actor.role === 'owner' && actor.head_office_id) {
      where.outlet = { head_office_id: actor.head_office_id };
    } else if (actor.outlet_id) {
      where.outlet_id = actor.outlet_id;
    } else {
      where.outlet_id = '__no_scope__'; // fail closed
    }
  }

  const pending = await prisma.refund.findMany({
    where, orderBy: { created_at: 'asc' }, take: limit,
    include: { payment: { select: { id: true, transaction_id: true } } },
  });

  const summary = { checked: pending.length, processed: 0, failed: 0, still_pending: 0, ambiguous: 0, errors: [] };

  for (const refund of pending) {
    try {
      const amount = round2(Number(refund.amount));
      let gatewayRefund = null;

      if (refund.gateway_refund_id) {
        gatewayRefund = await fetchRefund(refund.gateway_refund_id);
      } else if (refund.payment?.transaction_id) {
        const remote = await fetchPaymentRefunds(refund.payment.transaction_id);
        const recorded = await prisma.refund.findMany({
          where: { payment_id: refund.payment_id, gateway_refund_id: { not: null }, is_deleted: false },
          select: { gateway_refund_id: true },
        });
        const recordedIds = new Set(recorded.map((r) => r.gateway_refund_id));
        const candidates = remote.filter(
          (r) => !recordedIds.has(r.id) && Number(r.amount) === Math.round(amount * 100),
        );
        if (candidates.length === 1) {
          gatewayRefund = candidates[0];
        } else if (candidates.length === 0) {
          // Razorpay holds no such refund: the original call never landed.
          const res = await failGatewayRefund(prisma, refund, 'not_found_at_gateway', actor);
          if (res.outcome === 'failed') summary.failed++;
          continue;
        } else {
          summary.ambiguous++;
          logger.warn('Refund reconciliation ambiguous — left pending for manual review', {
            refundId: refund.id, candidates: candidates.map((c) => c.id),
          });
          continue;
        }
      } else {
        summary.ambiguous++;
        continue;
      }

      if (!gatewayRefund || !gatewayRefund.id) { summary.still_pending++; continue; }
      if (Number(gatewayRefund.amount) !== Math.round(amount * 100)) {
        summary.ambiguous++;
        logger.warn('Refund reconciliation amount mismatch — left pending', {
          refundId: refund.id, gatewayRefundId: gatewayRefund.id,
        });
        continue;
      }

      if (gatewayRefund.status === 'processed') {
        const res = await finaliseGatewayRefund(prisma, refund, gatewayRefund, actor);
        if (res.outcome === 'processed') summary.processed++;
      } else if (gatewayRefund.status === 'failed') {
        const res = await failGatewayRefund(prisma, refund, 'gateway_failed', actor);
        if (res.outcome === 'failed') summary.failed++;
      } else {
        summary.still_pending++; // pending at gateway; next run retries
      }
    } catch (err) {
      summary.errors.push({ refund_id: refund.id, error: err.message });
      logger.warn('Refund reconciliation error (left pending)', { refundId: refund.id, error: err.message });
    }
  }

  logger.info('Pending refund reconciliation complete', summary);
  return summary;
}


module.exports = { processRefund, isGatewayPayment, reconcilePendingRefunds };
