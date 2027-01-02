/**
 * @fileoverview Trial -> paid upgrade checkout (Batch 2A SaaS billing).
 *
 * Flow:
 *  1. Owner picks a paid BillingPlan. The server — never the client —
 *     derives the amount from the plan (base_monthly_fee + tax_percent),
 *     records an 'upgrade' SubscriptionInvoice for the current period and
 *     creates a Razorpay order for exactly that amount.
 *  2. Checkout callback is verified like the Batch 1 POS flow: HMAC
 *     signature (timing-safe), then the payment is fetched from Razorpay
 *     and asserted captured + amount + currency + order binding.
 *  3. markInvoicePaid applies the plan switch (shared with the webhook
 *     path), ends the trial and audit-logs SUBSCRIPTION_UPGRADED.
 *
 * Unconfigured Razorpay = honest 503 at checkout creation; no mock order,
 * no fake success. The invoice record is still created first so support
 * can collect manually and mark it paid via the existing admin flow.
 *
 * @module modules/headoffice/billing.upgrade.service
 */

const crypto = require('crypto');
const { getDbClient } = require('../../config/database');
const logger = require('../../config/logger');
const {
  BadRequestError, NotFoundError, ServiceUnavailableError,
} = require('../../utils/errors');
const { billingPeriodOf } = require('./billing.metering.service');
const collectionService = require('./billing.collection.service');

const DUE_DAYS = 7;

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/**
 * Pure price derivation for a plan purchase (exported for tests).
 * @param {object} plan - BillingPlan row
 * @returns {{subtotal:number, taxPercent:number, taxAmount:number, total:number, currency:string}}
 */
function priceForPlan(plan) {
  const subtotal = round2(plan.base_monthly_fee);
  const taxPercent = Number(plan.tax_percent || 0);
  const taxAmount = round2((subtotal * taxPercent) / 100);
  return {
    subtotal,
    taxPercent,
    taxAmount,
    total: round2(subtotal + taxAmount),
    currency: plan.currency || 'INR',
  };
}

/**
 * Plans an owner may upgrade to: active, non-trial, priced. Region-matched
 * to the tenant when known so an AU tenant is not offered INR plans.
 * @param {string} headOfficeId
 * @returns {Promise<object[]>}
 */
async function listUpgradePlans(headOfficeId) {
  const prisma = getDbClient();
  const ho = headOfficeId
    ? await prisma.headOffice.findFirst({ where: { id: headOfficeId, is_deleted: false }, select: { region: true, currency: true } })
    : null;
  const plans = await prisma.billingPlan.findMany({
    where: { is_active: true, is_deleted: false },
    orderBy: { sort_order: 'asc' },
  });
  return plans.filter((plan) => {
    if (/_TRIAL$/i.test(plan.code)) return false;
    if (priceForPlan(plan).total <= 0) return false;
    if (ho?.region && plan.region && plan.region !== ho.region) return false;
    return true;
  }).map((plan) => ({ ...plan, price: priceForPlan(plan) }));
}

/**
 * Creates (or reuses) the upgrade invoice + Razorpay order for a plan.
 * @param {object} args
 * @param {string} args.headOfficeId
 * @param {string} args.planCode
 * @param {string} [args.actorId]
 * @returns {Promise<{invoice:object, razorpay_order_id:string, amount:number, currency:string, key_id:string}>}
 */
async function createUpgradeCheckout({ headOfficeId, planCode, actorId }) {
  const prisma = getDbClient();
  if (!headOfficeId) throw new BadRequestError('No head office linked to this account');

  const plan = await prisma.billingPlan.findFirst({
    where: { code: planCode, is_active: true, is_deleted: false },
  });
  if (!plan) throw new NotFoundError('Plan not found');
  if (/_TRIAL$/i.test(plan.code)) throw new BadRequestError('Trial plans cannot be purchased');

  const price = priceForPlan(plan);
  if (price.total <= 0) {
    throw new BadRequestError('This plan has no fixed monthly fee — contact support to upgrade');
  }

  const subscription = await prisma.subscription.findFirst({
    where: { head_office_id: headOfficeId, is_deleted: false },
    orderBy: { created_at: 'desc' },
  });
  if (!subscription) throw new BadRequestError('No subscription found for this account');
  if (subscription.status === 'active' && subscription.plan_id === plan.id) {
    throw new BadRequestError('You are already on this plan');
  }

  const period = billingPeriodOf();
  const now = new Date();
  const periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const periodEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) - 1);

  // Reuse an unpaid upgrade invoice for this period+plan (double-click /
  // retry must not mint duplicates); a different plan supersedes by
  // updating the same record while it is still unpaid.
  let invoice = await prisma.subscriptionInvoice.findFirst({
    where: {
      head_office_id: headOfficeId,
      billing_period: period,
      invoice_kind: 'upgrade',
      is_deleted: false,
      status: { in: ['issued', 'overdue', 'draft'] },
    },
    orderBy: { created_at: 'desc' },
  });

  const notes = JSON.stringify({
    kind: 'upgrade', plan_id: plan.id, plan_code: plan.code, amount: price.subtotal,
  });

  if (invoice) {
    invoice = await prisma.$transaction(async (tx) => {
      await tx.subscriptionInvoiceLine.deleteMany({ where: { invoice_id: invoice.id } });
      const updated = await tx.subscriptionInvoice.update({
        where: { id: invoice.id },
        data: {
          subscription_id: subscription.id,
          currency: price.currency,
          subtotal: price.subtotal,
          tax_percent: price.taxPercent,
          tax_amount: price.taxAmount,
          total: price.total,
          status: 'issued',
          issued_at: now,
          due_at: new Date(now.getTime() + DUE_DAYS * 24 * 60 * 60 * 1000),
          razorpay_order_id: null,
          payment_link_url: null,
          notes,
        },
      });
      await tx.subscriptionInvoiceLine.create({
        data: {
          invoice_id: invoice.id,
          description: `${plan.name} plan — monthly subscription`,
          quantity: 1, unit_label: 'month', amount: price.subtotal, sort_order: 0,
        },
      });
      return updated;
    });
  } else {
    const invoiceNumber = `MSRM-${period.replace('-', '')}-U${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    invoice = await prisma.subscriptionInvoice.create({
      data: {
        invoice_number: invoiceNumber,
        head_office_id: headOfficeId,
        subscription_id: subscription.id,
        billing_period: period,
        invoice_kind: 'upgrade',
        period_start: periodStart,
        period_end: periodEnd,
        currency: price.currency,
        subtotal: price.subtotal,
        tax_percent: price.taxPercent,
        tax_amount: price.taxAmount,
        total: price.total,
        status: 'issued',
        issued_at: now,
        due_at: new Date(now.getTime() + DUE_DAYS * 24 * 60 * 60 * 1000),
        notes,
        lines: {
          create: [{
            description: `${plan.name} plan — monthly subscription`,
            quantity: 1, unit_label: 'month', amount: price.subtotal, sort_order: 0,
          }],
        },
      },
    });
  }

  // Honest 503 when payments are not configured — invoice exists for
  // manual collection, but no checkout is faked.
  if (!collectionService.isRazorpayConfigured()) {
    const err = new ServiceUnavailableError(
      'Online payment is not configured on this server. Your upgrade invoice has been created — contact support to pay it.'
    );
    err.invoice = invoice;
    throw err;
  }

  const { keyId, keySecret } = collectionService.razorpayKeys();
  const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
  const response = await fetch('https://api.razorpay.com/v1/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Basic ${auth}` },
    body: JSON.stringify({
      amount: Math.round(price.total * 100),
      currency: price.currency,
      receipt: invoice.invoice_number,
      notes: { invoice_id: invoice.id, plan_code: plan.code, source: 'msrm_saas_upgrade' },
    }),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new BadRequestError(`Razorpay error: ${body.error?.description || 'order creation failed'}`);
  }
  const order = await response.json();

  invoice = await prisma.subscriptionInvoice.update({
    where: { id: invoice.id },
    data: { razorpay_order_id: order.id },
  });

  logger.info('Upgrade checkout created', {
    headOfficeId, planCode: plan.code, invoiceId: invoice.id, actorId: actorId || null,
  });

  return {
    invoice,
    razorpay_order_id: order.id,
    amount: price.total,
    currency: price.currency,
    key_id: keyId,
  };
}

/**
 * Verifies a Razorpay checkout callback and activates the bought plan.
 * @param {object} args
 * @param {string} args.headOfficeId
 * @param {string} args.invoiceId
 * @param {string} args.razorpayOrderId
 * @param {string} args.razorpayPaymentId
 * @param {string} args.razorpaySignature
 * @returns {Promise<object>} paid invoice
 */
async function verifyUpgradePayment({
  headOfficeId, invoiceId, razorpayOrderId, razorpayPaymentId, razorpaySignature,
}) {
  const prisma = getDbClient();
  const invoice = await prisma.subscriptionInvoice.findFirst({
    where: { id: invoiceId, head_office_id: headOfficeId, invoice_kind: 'upgrade', is_deleted: false },
  });
  if (!invoice) throw new NotFoundError('Invoice not found');
  if (invoice.status === 'paid') {
    if (invoice.razorpay_payment_id === razorpayPaymentId) return invoice; // idempotent retry
    throw new BadRequestError('Invoice is already paid');
  }
  if (!invoice.razorpay_order_id || invoice.razorpay_order_id !== razorpayOrderId) {
    throw new BadRequestError('Payment does not belong to this invoice');
  }

  const { keyId, keySecret } = collectionService.razorpayKeys();
  if (!keyId || !keySecret) {
    throw new ServiceUnavailableError('Online payment is not configured on this server');
  }

  // 1. Signature (timing-safe), exactly like the POS verify flow.
  const expected = crypto.createHmac('sha256', keySecret)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest('hex');
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(String(razorpaySignature || ''), 'utf8');
  if (expectedBuf.length !== providedBuf.length
      || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    throw new BadRequestError('Payment signature verification failed');
  }

  // 2. Fetch the payment and bind amount/currency/order/status.
  const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
  const response = await fetch(`https://api.razorpay.com/v1/payments/${razorpayPaymentId}`, {
    headers: { Authorization: `Basic ${auth}` },
  });
  if (!response.ok) throw new BadRequestError('Could not verify payment with Razorpay');
  const payment = await response.json();

  const expectedMinor = Math.round(Number(invoice.total) * 100);
  if (payment.order_id !== razorpayOrderId
      || Number(payment.amount) !== expectedMinor
      || String(payment.currency).toUpperCase() !== String(invoice.currency).toUpperCase()
      || payment.status !== 'captured') {
    logger.warn('Upgrade payment binding mismatch', {
      invoiceId, status: payment.status, amount: payment.amount, expectedMinor,
    });
    throw new BadRequestError('Payment amount or status does not match this invoice');
  }

  return collectionService.markInvoicePaid(invoice.id, { razorpay_payment_id: razorpayPaymentId });
}

module.exports = {
  priceForPlan,
  listUpgradePlans,
  createUpgradeCheckout,
  verifyUpgradePayment,
};
