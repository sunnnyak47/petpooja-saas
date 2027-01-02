/**
 * @fileoverview Payment gateway integration service — Razorpay, Pine Labs.
 * @module modules/integrations/payment.service
 */

const crypto = require('crypto');
const logger = require('../../config/logger');
const { BadRequestError, AppError, NotFoundError, ForbiddenError } = require('../../utils/errors');

// Keys are read at call time (not module load) so rotation/tests take effect
// without a restart. Values are never logged.
function razorpayKeys() {
  return {
    keyId: process.env.RAZORPAY_KEY_ID || '',
    keySecret: process.env.RAZORPAY_KEY_SECRET || '',
    webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET || '',
  };
}

function assertRazorpayConfigured() {
  const { keyId, keySecret } = razorpayKeys();
  if (!keyId || !keySecret) {
    // NEVER return a mock/fake success id: a missing gateway configuration is
    // an explicit 503 so the POS falls back to a manual tender instead of
    // settling an order against money that was never captured.
    throw new AppError('Razorpay is not configured on this server', 503);
  }
  return { keyId, keySecret };
}

function razorpayAuthHeader() {
  const { keyId, keySecret } = assertRazorpayConfigured();
  return `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;
}

/**
 * Creates a Razorpay order for online payment collection.
 * @param {number} amount - Amount in INR (will be sent as paise)
 * @param {string} orderId - Internal order ID for receipt
 * @param {string} customerName - Customer name
 * @param {string} customerPhone - Customer phone
 * @returns {Promise<object>} Razorpay order object with id, amount, currency
 */
async function createRazorpayOrder(amount, orderId, customerName, customerPhone) {
  try {
    const { keyId } = assertRazorpayConfigured();
    const auth = razorpayAuthHeader().replace(/^Basic /, '');
    const response = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Basic ${auth}`,
      },
      body: JSON.stringify({
        amount: Math.round(amount * 100),
        currency: 'INR',
        receipt: orderId,
        notes: { order_id: orderId, source: 'msrm_erp' },
      }),
    });

    if (!response.ok) {
      const error = await response.json();
      throw new BadRequestError(`Razorpay error: ${error.error?.description || 'Unknown'}`);
    }

    const data = await response.json();
    logger.info('Razorpay order created', { razorpayOrderId: data.id, amount });

    return {
      id: data.id,
      amount: data.amount,
      currency: data.currency,
      receipt: data.receipt,
      status: data.status,
      key: keyId,
      prefill: { name: customerName, contact: customerPhone },
    };
  } catch (error) {
    if (error instanceof AppError) throw error;
    logger.error('Create Razorpay order failed', { error: error.message });
    throw error;
  }
}

/**
 * Verifies Razorpay payment signature after checkout.
 * @param {string} razorpayOrderId - Razorpay order ID
 * @param {string} razorpayPaymentId - Razorpay payment ID
 * @param {string} razorpaySignature - Razorpay signature
 * @returns {boolean} Whether payment is verified
 */
function verifyRazorpayPayment(razorpayOrderId, razorpayPaymentId, razorpaySignature) {
  // Never fail open: a missing secret means we CANNOT verify, so the payment is
  // unverified (false). In production a blank secret is a fatal misconfiguration.
  const { keySecret } = razorpayKeys();
  if (!keySecret) {
    if (process.env.NODE_ENV === 'production') {
      logger.error('RAZORPAY_KEY_SECRET is not configured — refusing to verify payments');
      throw new BadRequestError('Payment verification is not configured');
    }
    logger.warn('Razorpay secret not set — payment cannot be verified (treated as unverified)');
    return false;
  }

  if (!razorpaySignature) return false;

  let expected;
  try {
    const body = `${razorpayOrderId}|${razorpayPaymentId}`;
    expected = crypto
      .createHmac('sha256', keySecret)
      .update(body)
      .digest('hex');
  } catch (error) {
    // If the HMAC can't even be computed, we have not verified anything.
    logger.error('Razorpay signature computation failed', { error: error.message });
    return false;
  }

  // Timing-safe compare to avoid leaking the expected signature byte-by-byte.
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(String(razorpaySignature), 'utf8');
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

/**
 * Verifies Razorpay webhook signature.
 * @param {string} signature - X-Razorpay-Signature header
 * @param {string} payload - Raw body
 * @returns {boolean}
 */
function verifyRazorpayWebhook(signature, payload) {
  const { webhookSecret } = razorpayKeys();
  // Fail closed: without a webhook secret we cannot authenticate the sender,
  // in any environment.
  if (!webhookSecret || !signature) return false;

  const expected = crypto
    .createHmac('sha256', webhookSecret)
    .update(payload)
    .digest('hex');

  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(String(signature), 'utf8');
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

/**
 * Initiates a refund through Razorpay.
 * @param {string} paymentId - Razorpay payment ID
 * @param {number} amount - Refund amount in INR
 * @param {string} reason - Refund reason
 * @returns {Promise<object>} Refund details
 */
async function initiateRazorpayRefund(paymentId, amount, reason, { idempotencyKey, fetchImpl = fetch } = {}) {
  // Throws 503 when unconfigured — a refund must never be faked.
  assertRazorpayConfigured();
  const response = await fetchImpl(`https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}/refund`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: razorpayAuthHeader(),
      ...(idempotencyKey ? { 'X-Refund-Idempotency': String(idempotencyKey).slice(0, 100) } : {}),
    },
    body: JSON.stringify({
      amount: Math.round(amount * 100),
      notes: { reason: reason || '', source: 'msrm_erp' },
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.id) {
    throw new BadRequestError(
      `Razorpay refund failed: ${data.error?.description || `HTTP ${response.status}`}`,
    );
  }
  if (Number(data.amount) !== Math.round(amount * 100)) {
    throw new BadRequestError('Razorpay refund amount does not match the requested amount');
  }
  if (data.payment_id && data.payment_id !== paymentId) {
    throw new BadRequestError('Razorpay refund does not belong to the stated payment');
  }
  logger.info('Razorpay refund initiated', { refundId: data.id, paymentId, amount });
  return data;
}


/**
 * Loads a DB order and derives the amount still owed on it. This is the ONLY
 * amount a Razorpay order may be created for — the client amount is checked
 * against it, never trusted.
 * @param {string} orderId - Internal order UUID
 * @param {object} [caller] - req.user for outlet/head-office scoping
 * @returns {Promise<{order: object, amountOwed: number}>}
 */
async function resolveOrderAmountOwed(orderId, caller) {
  const { getDbClient } = require('../../config/database');
  const prisma = getDbClient();
  const order = await prisma.order.findFirst({
    where: { id: orderId, is_deleted: false },
    include: { outlet: { select: { head_office_id: true } } },
  });
  const { assertOwned } = require('../../utils/tenant-scope');
  await assertOwned(order, caller || null, { label: 'Order' });
  if (order.is_paid) throw new BadRequestError('Order is already paid');
  if (['cancelled', 'voided'].includes(order.status)) {
    throw new BadRequestError(`Cannot pay for ${order.status} order`);
  }
  const { getPaymentTotals } = require('../orders/payment-totals');
  const alreadyPaid = (await getPaymentTotals(prisma, orderId)).net;
  const amountOwed = Math.round((Number(order.grand_total) - alreadyPaid) * 100) / 100;
  if (!(amountOwed > 0)) throw new BadRequestError('Nothing is owed on this order');
  return { order, amountOwed };
}

/**
 * Creates a Razorpay order bound to a DB order: amount derived server-side
 * from grand_total minus successful tenders. A client amount that disagrees
 * (beyond the ₹1 whole-rupee rounding tolerance) is rejected.
 */
async function createRazorpayOrderForOrder({ orderId, clientAmount, customerName, customerPhone, caller }) {
  if (!orderId) {
    throw new BadRequestError('order_id is required — create the order before starting a Razorpay payment');
  }
  const { amountOwed } = await resolveOrderAmountOwed(orderId, caller);
  if (clientAmount !== undefined && clientAmount !== null
      && Math.abs(Number(clientAmount) - amountOwed) > 1) {
    throw new BadRequestError(
      `Amount ${clientAmount} does not match amount owed ${amountOwed} for this order`
    );
  }
  return createRazorpayOrder(amountOwed, orderId, customerName, customerPhone);
}

/**
 * Fetches a payment from Razorpay (server-to-server). Throws 503 when the
 * gateway is not configured — verification must never be faked.
 * @param {string} razorpayPaymentId - e.g. pay_xxx
 * @param {Function} [fetchImpl] - injectable for tests
 */
async function fetchRazorpayPayment(razorpayPaymentId, fetchImpl = fetch) {
  const response = await fetchImpl(`https://api.razorpay.com/v1/payments/${encodeURIComponent(razorpayPaymentId)}`, {
    method: 'GET',
    headers: { Authorization: razorpayAuthHeader() },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new BadRequestError(`Razorpay payment lookup failed: ${data.error?.description || `HTTP ${response.status}`}`);
  }
  return data;
}

/**
 * Verifies a captured Razorpay payment is bound to one of our orders for the
 * expected amount/currency. Used by the verify endpoint AND by the manual
 * POS payment endpoint when a gateway payment id is presented, so a payment
 * captured for ₹1 (or for another order) can never settle a bigger bill.
 * @returns {Promise<object>} The Razorpay payment entity
 */
async function verifyGatewayPaymentForOrder({ razorpayPaymentId, razorpayOrderId, orderId, expectedAmount, fetchImpl }) {
  const payment = await fetchRazorpayPayment(razorpayPaymentId, fetchImpl);
  if (payment.id !== razorpayPaymentId) {
    throw new BadRequestError('Razorpay payment id mismatch');
  }
  if (razorpayOrderId && payment.order_id !== razorpayOrderId) {
    throw new BadRequestError('Razorpay payment does not belong to the stated Razorpay order');
  }
  if (payment.status !== 'captured') {
    throw new BadRequestError(`Razorpay payment is not captured (status: ${payment.status || 'unknown'})`);
  }
  if (String(payment.currency || '').toUpperCase() !== 'INR') {
    throw new BadRequestError(`Razorpay payment currency ${payment.currency} is not INR`);
  }
  const boundOrderId = payment.notes?.order_id;
  if (orderId) {
    if (!boundOrderId || String(boundOrderId) !== String(orderId)) {
      throw new BadRequestError('Razorpay payment is not bound to this order');
    }
  }
  if (expectedAmount !== undefined && expectedAmount !== null) {
    const capturedRupees = Number(payment.amount) / 100;
    if (Math.abs(capturedRupees - Number(expectedAmount)) > 1) {
      throw new BadRequestError(
        `Captured amount ${capturedRupees} does not match amount owed ${expectedAmount}`
      );
    }
  }
  return payment;
}

/**
 * Classifies a tender presented to the MANUAL POS payment endpoints.
 *
 * Method semantics (from POS frontend usage):
 * - cash / upi / paytm / eftpos / card_pine_labs: staff-recorded manual
 *   tenders (cash drawer, UPI QR shown to guest, card machine) — allowed.
 * - card: ambiguous. With a razorpay_payment_id it is a gateway payment and
 *   MUST verify against Razorpay; without one it is a card-machine recording.
 * - upi_razorpay: the POS maps its manual "UPI / QR" button to this value
 *   with no gateway id, so without a razorpay_payment_id it is normalised to
 *   the honest manual method 'upi'; with one it must gateway-verify.
 * - online_prepaid / wallet: no POS flow records these manually; they may
 *   only arrive via a verified gateway/webhook path — rejected here.
 * - loyalty_points: only valid with an actual points redemption, which the
 *   payment transaction decrements atomically.
 * - due: credit sale. Handled specially by processPayment (recorded as a
 *   pending receivable; the order is NOT marked paid).
 *
 * @returns {{method: string, gateway: boolean, due: boolean}} normalised method
 */
function classifyManualPayment({ method, razorpayPaymentId, loyaltyPointsRedeem }) {
  const m = String(method || '').toLowerCase();
  if (m === 'online_prepaid' || m === 'wallet') {
    throw new BadRequestError(
      `Payment method '${m}' cannot be recorded manually — it requires a verified gateway payment`
    );
  }
  if (m === 'loyalty_points' && !(Number(loyaltyPointsRedeem) > 0)) {
    throw new BadRequestError('loyalty_points payment requires loyalty_points_redeem > 0');
  }
  if (razorpayPaymentId) {
    return { method: m === 'upi_razorpay' ? 'upi_razorpay' : m, gateway: true, due: false };
  }
  if (m === 'upi_razorpay') return { method: 'upi', gateway: false, due: false };
  return { method: m, gateway: false, due: m === 'due' };
}

/**
 * Pine Labs POS terminal integration — formats transaction request.
 * @param {number} amount - Amount in INR
 * @param {string} orderId - Order reference
 * @returns {object} Pine Labs transaction request payload
 */
function formatPineLabsRequest(amount, orderId) {
  return {
    TransactionNumber: Date.now(),
    SequenceNumber: 1,
    AllowedPaymentMode: '1,2,3,4,5,6,7',
    TransactionType: 4001,
    BillingRefNo: orderId,
    PaymentAmount: Math.round(amount * 100),
    MerchantId: process.env.PINELABS_MERCHANT_ID || '',
    SecurityToken: process.env.PINELABS_SECURITY_TOKEN || '',
    StoreId: process.env.PINELABS_STORE_ID || '',
  };
}

/**
 * Fetches one refund from Razorpay (server-to-server). Throws 503 when the
 * gateway is not configured — reconciliation must never fake a status.
 * @param {string} refundId - e.g. rfnd_xxx
 * @param {Function} [fetchImpl] - injectable for tests
 */
async function fetchRazorpayRefund(refundId, fetchImpl = fetch) {
  const response = await fetchImpl(`https://api.razorpay.com/v1/refunds/${encodeURIComponent(refundId)}`, {
    method: 'GET',
    headers: { Authorization: razorpayAuthHeader() },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new BadRequestError(`Razorpay refund lookup failed: ${data.error?.description || `HTTP ${response.status}`}`);
  }
  return data;
}

/**
 * Lists refunds Razorpay holds for one payment. Used to recover a refund
 * whose API response was lost (process died mid-call): the local row is
 * pending_gateway with no gateway_refund_id, but Razorpay may have it.
 * @param {string} paymentId - e.g. pay_xxx
 * @param {Function} [fetchImpl] - injectable for tests
 * @returns {Promise<object[]>} refund entities
 */
async function fetchRazorpayPaymentRefunds(paymentId, fetchImpl = fetch) {
  const response = await fetchImpl(
    `https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}/refunds`,
    { method: 'GET', headers: { Authorization: razorpayAuthHeader() } },
  );
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new BadRequestError(`Razorpay refund list failed: ${data.error?.description || `HTTP ${response.status}`}`);
  }
  return Array.isArray(data.items) ? data.items : [];
}

module.exports = {
  createRazorpayOrder, createRazorpayOrderForOrder, resolveOrderAmountOwed,
  verifyRazorpayPayment, verifyRazorpayWebhook, fetchRazorpayPayment,
  verifyGatewayPaymentForOrder, classifyManualPayment, assertRazorpayConfigured,
  initiateRazorpayRefund, fetchRazorpayRefund, fetchRazorpayPaymentRefunds, formatPineLabsRequest,
};
