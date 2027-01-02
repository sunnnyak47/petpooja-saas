/**
 * @fileoverview QR guest order status + pay-at-table.
 *
 * A guest who placed a QR order gets an unguessable, expiring, HMAC-signed
 * token scoped to exactly one order in one outlet. The token is the only
 * credential: no login, and no order/outlet id in the URL to enumerate.
 * Stateless (no schema change): payload {v, oid, out, exp, nonce} signed
 * with GUEST_ORDER_TOKEN_SECRET (falls back to the JWT secret, which is
 * already required in production). If no secret is configured, minting
 * returns null and verification fails closed with 503 — order placement
 * itself never breaks because of tracking.
 *
 * Pay-at-table reuses the existing Razorpay server-amount flow
 * (payment.service.createRazorpayOrderForOrder): the amount is always
 * derived from the DB bill (grand_total − successful tenders); the guest
 * client never supplies an amount. Missing Razorpay keys → honest 503.
 * Verification reuses signature check + orderService.processPayment, which
 * re-verifies the captured payment server-to-server (captured/INR/bound to
 * this order/amount match, single-use) before settling.
 * @module modules/online-orders/guest-order.service
 */

const crypto = require('crypto');
const { getDbClient } = require('../../config/database');
const logger = require('../../config/logger');
const { AppError, BadRequestError, UnauthorizedError, NotFoundError } = require('../../utils/errors');
const paymentService = require('../integrations/payment.service');

const STATUS_FLOW = ['pending', 'created', 'preparing', 'ready', 'served', 'billed', 'completed'];
const STATUS_LABELS = {
  pending: 'Waiting for restaurant to confirm',
  created: 'Confirmed — sent to kitchen',
  preparing: 'Being prepared',
  ready: 'Ready',
  served: 'Served',
  billed: 'Bill ready',
  completed: 'Completed',
  cancelled: 'Cancelled',
  voided: 'Voided',
};
// Guest may pay once staff have accepted (bill exists in DB). Not while
// 'pending' (unconfirmed — totals may still change/be rejected).
// 'confirmed' is what acceptOrder sets — omitting it made pay-at-table
// permanently unpayable after acceptance (Batch 6 operator-day find).
const PAYABLE_STATUSES = ['created', 'confirmed', 'preparing', 'ready', 'served', 'billed', 'completed'];

function tokenSecret() {
  return process.env.GUEST_ORDER_TOKEN_SECRET
    || process.env.JWT_ACCESS_SECRET
    || process.env.JWT_SECRET
    || '';
}

function ttlMs() {
  const hours = Number(process.env.GUEST_ORDER_TOKEN_TTL_HOURS);
  return (Number.isFinite(hours) && hours > 0 ? hours : 24) * 60 * 60 * 1000;
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');

function sign(payloadB64, secret) {
  return crypto.createHmac('sha256', secret).update(payloadB64).digest();
}

/**
 * Mints a guest token for one order/outlet. Returns null when no signing
 * secret is configured (tracking unavailable; placement still succeeds).
 */
function mintGuestToken(orderId, outletId, now = Date.now()) {
  const secret = tokenSecret();
  if (!secret || !orderId || !outletId) return null;
  const payload = {
    v: 1, oid: String(orderId), out: String(outletId),
    exp: now + ttlMs(), nonce: crypto.randomBytes(16).toString('hex'),
  };
  const payloadB64 = b64url(JSON.stringify(payload));
  return `${payloadB64}.${b64url(sign(payloadB64, secret))}`;
}

/**
 * Verifies signature (timing-safe) + expiry. Any failure is the same generic
 * 401 so the endpoint is not an oracle for which part was wrong.
 * @returns {{orderId: string, outletId: string, expiresAt: number}}
 */
function verifyGuestToken(token, now = Date.now()) {
  const secret = tokenSecret();
  if (!secret) throw new AppError('Guest order tracking is not configured on this server', 503);
  const invalid = () => new UnauthorizedError('This order link is invalid or has expired. Please ask staff for help.');
  if (!token || typeof token !== 'string') throw invalid();
  const [payloadB64, sigB64, ...rest] = token.split('.');
  if (!payloadB64 || !sigB64 || rest.length > 0) throw invalid();
  const expected = sign(payloadB64, secret);
  let provided;
  try { provided = Buffer.from(sigB64, 'base64url'); } catch (_) { throw invalid(); }
  if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) throw invalid();
  let payload;
  try { payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')); } catch (_) { throw invalid(); }
  if (!payload || payload.v !== 1 || !payload.oid || !payload.out
      || !Number.isFinite(payload.exp) || payload.exp <= now) throw invalid();
  return { orderId: payload.oid, outletId: payload.out, expiresAt: payload.exp };
}

/** Loads the token's order, scoped to the token's outlet — nothing else. */
async function loadGuestOrder(token) {
  const { orderId, outletId } = verifyGuestToken(token);
  const prisma = getDbClient();
  const order = await prisma.order.findFirst({
    where: { id: orderId, outlet_id: outletId, is_deleted: false },
    include: {
      order_items: {
        where: { is_deleted: false },
        include: { addons: true },
        orderBy: { created_at: 'asc' },
      },
      outlet: {
        select: {
          name: true, address_line1: true, address_line2: true, city: true,
          phone: true, gstin: true, currency: true, bill_footer: true,
        },
      },
      table: { select: { table_number: true } },
      status_history: { orderBy: { created_at: 'asc' } },
      payments: {
        where: { status: 'success', is_deleted: false },
        select: { amount: true, method: true, processed_at: true },
        orderBy: { created_at: 'asc' },
      },
    },
  });
  // Same generic 404 whether the order is gone or belongs to another outlet.
  if (!order) throw new NotFoundError('Order not found for this link');
  return order;
}

const num = (v) => Math.round((Number(v) || 0) * 100) / 100;

function buildTimeline(order) {
  const historyAt = {};
  for (const h of order.status_history || []) {
    if (h.to_status && !historyAt[h.to_status]) historyAt[h.to_status] = h.created_at;
  }
  if (['cancelled', 'voided'].includes(order.status)) {
    return [{ status: order.status, label: STATUS_LABELS[order.status], state: 'current', at: historyAt[order.status] || order.cancelled_at || null }];
  }
  const currentIdx = STATUS_FLOW.indexOf(order.status);
  return STATUS_FLOW.map((status, idx) => ({
    status,
    label: STATUS_LABELS[status],
    state: currentIdx === -1 ? 'upcoming' : idx < currentIdx ? 'done' : idx === currentIdx ? 'current' : 'upcoming',
    // Honest timestamps only: from status history / order creation, never invented.
    at: historyAt[status] || (status === 'pending' ? order.created_at : null),
  }));
}

/** Sanitised guest view: bill + status only, no internal/tenant fields. */
function toGuestView(order) {
  const amountPaid = num((order.payments || []).reduce((s, p) => s + Number(p.amount || 0), 0));
  const grandTotal = num(order.grand_total);
  const amountDue = order.is_paid ? 0 : Math.max(0, num(grandTotal - amountPaid));
  return {
    order_number: order.order_number,
    invoice_number: order.invoice_number || null,
    status: order.status,
    status_label: STATUS_LABELS[order.status] || order.status,
    timeline: buildTimeline(order),
    table_number: order.table?.table_number || null,
    created_at: order.created_at,
    outlet: order.outlet ? {
      name: order.outlet.name,
      address: [order.outlet.address_line1, order.outlet.address_line2, order.outlet.city].filter(Boolean).join(', ') || null,
      phone: order.outlet.phone || null,
      gstin: order.outlet.gstin || null,
      currency: order.outlet.currency || 'INR',
      bill_footer: order.outlet.bill_footer || null,
    } : null,
    items: (order.order_items || []).map((i) => ({
      name: i.name,
      variant_name: i.variant_name || null,
      quantity: i.quantity,
      unit_price: num(i.unit_price),
      item_total: num(i.item_total),
      status: i.status,
      addons: (i.addons || []).map((a) => ({ name: a.name, price: num(a.price), quantity: a.quantity })),
    })),
    bill: {
      subtotal: num(order.subtotal),
      discount_amount: num(order.discount_amount),
      cgst: num(order.cgst),
      sgst: num(order.sgst),
      igst: num(order.igst),
      total_tax: num(order.total_tax),
      round_off: num(order.round_off),
      grand_total: grandTotal,
    },
    is_paid: Boolean(order.is_paid),
    amount_paid: amountPaid,
    amount_due: amountDue,
    can_pay: !order.is_paid && amountDue > 0 && PAYABLE_STATUSES.includes(order.status),
  };
}

async function getGuestOrderStatus(token) {
  return toGuestView(await loadGuestOrder(token));
}

/**
 * Starts pay-at-table: Razorpay order for the DB amount owed on the token's
 * order. The guest supplies no amount. 503 (from payment.service) when
 * Razorpay keys are absent — never a mock checkout.
 */
async function createGuestPayment(token) {
  const order = await loadGuestOrder(token);
  if (order.is_paid) throw new BadRequestError('This bill is already paid');
  if (!PAYABLE_STATUSES.includes(order.status)) {
    throw new BadRequestError(
      order.status === 'pending'
        ? 'Your order is not confirmed yet — payment opens once the restaurant accepts it'
        : `This order cannot be paid online (status: ${order.status})`
    );
  }
  // caller=null: staff outlet scoping does not apply; the signed token has
  // already scoped us to this order+outlet above, and the amount is derived
  // from the DB inside createRazorpayOrderForOrder.
  const razorpayOrder = await paymentService.createRazorpayOrderForOrder({
    orderId: order.id,
    clientAmount: undefined,
    customerName: order.customer_name || undefined,
    customerPhone: order.customer_phone || undefined,
    caller: null,
  });
  return {
    ...razorpayOrder,
    order_number: order.order_number,
    amount_due: num(razorpayOrder.amount) / 100,
  };
}

/**
 * Verifies a completed Razorpay checkout and settles the bill. Signature
 * first, then orderService.processPayment re-verifies the captured payment
 * against Razorpay (bound to this order, amount = amount owed, single-use)
 * and records it / marks paid / frees the table.
 */
async function verifyGuestPayment(token, { razorpay_order_id, razorpay_payment_id, razorpay_signature } = {}) {
  const order = await loadGuestOrder(token);
  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    throw new BadRequestError('razorpay_order_id, razorpay_payment_id and razorpay_signature are required');
  }
  if (!paymentService.verifyRazorpayPayment(razorpay_order_id, razorpay_payment_id, razorpay_signature)) {
    throw new BadRequestError('Payment verification failed');
  }
  const { amountOwed } = await paymentService.resolveOrderAmountOwed(order.id, null);
  // Required lazily to avoid a load cycle (order.service ↔ online orders).
  const orderService = require('../orders/order.service');
  const result = await orderService.processPayment(
    order.id,
    {
      method: 'upi_razorpay',
      amount: amountOwed,
      razorpay_payment_id,
      razorpay_order_id,
    },
    null, // no staff — guest self-payment; processed_by stays null
    order.outlet_id
  );
  logger.info('Guest pay-at-table settled', { orderId: order.id, amount: amountOwed });
  return {
    verified: true,
    order_number: order.order_number,
    amount_paid: amountOwed,
    is_paid: true,
    payment_id: result?.payment?.id || null,
  };
}

module.exports = {
  mintGuestToken,
  verifyGuestToken,
  getGuestOrderStatus,
  createGuestPayment,
  verifyGuestPayment,
  // exported for tests
  toGuestView,
  STATUS_FLOW,
};
