/**
 * @fileoverview Integration routes — aggregator webhooks, payment gateway, notifications.
 * @module modules/integrations/integration.routes
 */

const express = require('express');
const router = express.Router();
const aggregatorService = require('./aggregator.service');
const paymentService = require('./payment.service');
const notificationService = require('./notification.service');
const accountingRoutes = require('./accounting/accounting.routes');
const { authenticate } = require('../../middleware/auth.middleware');
const { hasPermission, enforceOutletScope } = require('../../middleware/rbac.middleware');
const { webhookLimiter } = require('../../middleware/rateLimit.middleware');
const { validate } = require('../../middleware/validate.middleware');
const {
  acceptOnlineOrderSchema,
  rejectOnlineOrderSchema,
  markOrderReadySchema,
  createRazorpayOrderSchema,
  verifyRazorpayPaymentSchema,
  razorpayRefundSchema,
  sendSMSSchema,
  sendWhatsAppSchema,
  sendCampaignSchema,
  updateIntegrationConfigSchema,
} = require('./integration.validation');
const { sendSuccess, sendCreated } = require('../../utils/response');
const logger = require('../../config/logger');

/* ============================
   AGGREGATOR WEBHOOKS (public, verified by signature)
   ============================ */

/**
 * POST /api/integrations/webhook/:platform — Receive aggregator order webhook.
 * Platform: swiggy | zomato | ubereats
 */
router.post('/webhook/:platform', webhookLimiter, express.raw({ type: '*/*' }), async (req, res, next) => {
  try {
    const { platform } = req.params;
    const signature = req.headers['x-webhook-signature'] || req.headers['x-razorpay-signature'] || '';

    if (!['swiggy', 'zomato', 'ubereats'].includes(platform)) {
      return res.status(400).json({ success: false, message: 'Unsupported platform' });
    }

    // express.raw({ type: '*/*' }) on this route gives us req.body as the exact
    // raw bytes the partner signed. HMAC over those bytes — never a re-serialised
    // JSON string (key ordering / whitespace would break verification).
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : (req.rawBody || Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}), 'utf8'));

    const isValid = aggregatorService.verifyWebhookSignature(platform, signature, rawBody);
    if (!isValid) {
      logger.warn(`Invalid webhook signature from ${platform}`);
      return res.status(401).json({ success: false, message: 'Invalid signature' });
    }

    // Only parse AFTER the signature passes.
    let webhookData;
    try {
      webhookData = Buffer.isBuffer(req.body) ? JSON.parse(req.body.toString('utf8'))
        : typeof req.body === 'string' ? JSON.parse(req.body)
          : req.body;
    } catch (parseErr) {
      logger.warn(`Malformed webhook payload from ${platform}`, { error: parseErr.message });
      return res.status(400).json({ success: false, message: 'Malformed payload' });
    }
    // processIncomingOrder is idempotent: duplicate deliveries return the
    // existing order rather than double-creating.
    const order = await aggregatorService.processIncomingOrder(platform, webhookData);

    res.status(200).json({ success: true, data: { order_id: order.id }, message: 'Order received' });
  } catch (error) {
    // Transient/internal failure → 5xx so the partner RETRIES (never swallow with
    // a 200, which silently loses the order). TODO: wire to alerting.
    logger.error('Webhook processing failed — returning 502 for retry', {
      error: error.message,
      stack: error.stack,
      platform: req.params.platform,
    });
    res.status(502).json({ success: false, message: 'Webhook processing failed, please retry' });
  }
});

/** POST /api/integrations/online-orders/:id/accept */
router.post('/online-orders/:id/accept', authenticate, hasPermission('MANAGE_ORDERS'), validate(acceptOnlineOrderSchema), async (req, res, next) => {
  try {
    const order = await aggregatorService.acceptOnlineOrder(req.params.id);
    sendSuccess(res, order, 'Online order accepted');
  } catch (error) { next(error); }
});

/** POST /api/integrations/online-orders/:id/reject */
router.post('/online-orders/:id/reject', authenticate, hasPermission('MANAGE_ORDERS'), validate(rejectOnlineOrderSchema), async (req, res, next) => {
  try {
    const order = await aggregatorService.rejectOnlineOrder(req.params.id, req.body.reason);
    sendSuccess(res, order, 'Online order rejected');
  } catch (error) { next(error); }
});

/** POST /api/integrations/online-orders/:id/ready */
router.post('/online-orders/:id/ready', authenticate, hasPermission('MANAGE_ORDERS'), validate(markOrderReadySchema), async (req, res, next) => {
  try {
    const order = await aggregatorService.markOrderReady(req.params.id);
    sendSuccess(res, order, 'Online order marked ready');
  } catch (error) { next(error); }
});

/** GET /api/integrations/online-orders/active */
// BUG FIX (cross-tenant IDOR): without enforceOutletScope a restricted role could omit
// outlet_id, making Prisma drop the tenant filter (outlet_id: undefined) and return every
// outlet's online orders incl. customer PII. enforceOutletScope defaults req.query.outlet_id
// to the caller's own outlet for non-owners and rejects foreign outlet ids.
router.get('/online-orders/active', authenticate, enforceOutletScope, hasPermission('VIEW_ORDERS'), async (req, res, next) => {
  try {
    const orders = await aggregatorService.getActiveOnlineOrders(req.query.outlet_id);
    sendSuccess(res, orders);
  } catch (error) { next(error); }
});

/** GET /api/integrations/online-orders/history */
// BUG FIX (cross-tenant IDOR): see /online-orders/active — bind outlet_id to the caller.
router.get('/online-orders/history', authenticate, enforceOutletScope, hasPermission('VIEW_REPORTS'), async (req, res, next) => {
  try {
    const orders = await aggregatorService.getOnlineOrderHistory(req.query.outlet_id, req.query);
    sendSuccess(res, orders);
  } catch (error) { next(error); }
});

/** GET /api/integrations/online-orders/stats */
// BUG FIX (cross-tenant IDOR): see /online-orders/active — bind outlet_id to the caller.
router.get('/online-orders/stats', authenticate, enforceOutletScope, hasPermission('VIEW_REPORTS'), async (req, res, next) => {
  try {
    const stats = await aggregatorService.getOnlineStats(req.query.outlet_id);
    sendSuccess(res, stats);
  } catch (error) { next(error); }
});

/* ============================
   PAYMENT GATEWAY
   ============================ */

/** POST /api/integrations/razorpay/create-order */
router.post('/razorpay/create-order', authenticate, validate(createRazorpayOrderSchema), async (req, res, next) => {
  try {
    const { amount, order_id, customer_name, customer_phone } = req.body;
    // Amount derived from the DB order (grand_total - successful tenders);
    // a mismatched client amount is rejected, never charged as-is.
    const razorpayOrder = await paymentService.createRazorpayOrderForOrder({
      orderId: order_id, clientAmount: amount,
      customerName: customer_name, customerPhone: customer_phone, caller: req.user,
    });
    sendSuccess(res, razorpayOrder, 'Razorpay order created');
  } catch (error) { next(error); }
});

/** POST /api/integrations/razorpay/verify */
router.post('/razorpay/verify', authenticate, validate(verifyRazorpayPaymentSchema), async (req, res, next) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature, order_id } = req.body;
    const isValid = paymentService.verifyRazorpayPayment(razorpay_order_id, razorpay_payment_id, razorpay_signature);
    if (!isValid) {
      return res.status(400).json({ success: false, message: 'Payment verification failed' });
    }
    // Signature alone binds to nothing: fetch the payment from Razorpay and
    // assert it is captured, INR, bound to our order (notes.order_id stamped
    // at create-order) and for the amount still owed on that order. The POS
    // payment call that follows re-verifies and stores the gateway ids on
    // the Payment record (transaction_id + gateway_response).
    const gatewayPayment = await paymentService.fetchRazorpayPayment(razorpay_payment_id);
    const boundOrderId = order_id || gatewayPayment.notes?.order_id;
    let expectedAmount;
    if (boundOrderId) {
      ({ amountOwed: expectedAmount } = await paymentService.resolveOrderAmountOwed(boundOrderId, req.user));
    }
    await paymentService.verifyGatewayPaymentForOrder({
      razorpayPaymentId: razorpay_payment_id,
      razorpayOrderId: razorpay_order_id,
      orderId: boundOrderId,
      expectedAmount,
    });
    sendSuccess(res, {
      verified: true, payment_id: razorpay_payment_id,
      order_id: boundOrderId || null, amount: Number(gatewayPayment.amount) / 100,
      currency: gatewayPayment.currency,
    }, 'Payment verified');
  } catch (error) { next(error); }
});

/** POST /api/integrations/razorpay/webhook — Razorpay webhook */
router.post('/razorpay/webhook', webhookLimiter, async (req, res) => {
  try {
    const signature = req.headers['x-razorpay-signature'] || '';
    // Verify against the EXACT raw bytes Razorpay signed (captured by the
    // express.json verify hook), not a re-serialised body.
    const rawBody = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(req.body || {});
    const isValid = paymentService.verifyRazorpayWebhook(signature, rawBody);

    if (!isValid) {
      logger.warn('Razorpay webhook rejected — invalid signature');
      return res.status(401).json({ success: false, message: 'Invalid signature' });
    }

    // Act on the event (capture/fail/refund → update Payment + order). Never let
    // a processing error make Razorpay retry forever — always 200.
    const result = await require('./razorpay.webhook.service').processEvent(req.body || {});
    logger.info('Razorpay webhook processed', { event: req.body?.event, handled: result?.handled });
    res.status(200).json({ success: true });
  } catch (error) {
    logger.error('Razorpay webhook failed', { error: error.message });
    res.status(200).json({ success: true });
  }
});

/** POST /api/integrations/razorpay/refund */
router.post('/razorpay/refund', authenticate, hasPermission('MANAGE_PAYMENTS'), validate(razorpayRefundSchema), async (req, res, next) => {
  try {
    const { payment_id, amount, reason } = req.body;
    // Refunds must reference a real recorded gateway payment in the caller's
    // scope and cannot exceed what was captured minus prior refunds.
    const { getDbClient } = require('../../config/database');
    const prisma = getDbClient();
    const payment = await prisma.payment.findFirst({
      where: { transaction_id: payment_id, status: 'success', is_deleted: false },
      include: { outlet: { select: { head_office_id: true } } },
    });
    if (!payment) {
      return res.status(404).json({ success: false, message: 'Recorded gateway payment not found' });
    }
    if (req.user.role !== 'super_admin') {
      const inScope = req.user.role === 'owner'
        ? Boolean(req.user.head_office_id) && payment.outlet?.head_office_id === req.user.head_office_id
        : payment.outlet_id === req.user.outlet_id;
      if (!inScope) {
        return res.status(403).json({ success: false, message: 'Access denied: payment belongs to a different outlet' });
      }
    }
    const refundable = Number(payment.amount) - Number(payment.refund_amount || 0);
    if (Number(amount) > refundable + 0.001) {
      return res.status(400).json({ success: false, message: `Refund amount exceeds refundable balance ${refundable}` });
    }
    const refund = await paymentService.initiateRazorpayRefund(payment_id, amount, reason);
    sendSuccess(res, refund, 'Refund initiated');
  } catch (error) { next(error); }
});

/* ============================
   PUSH TOKEN REGISTRY
   Stored in-memory (Map) — no DB change required.
   A server restart clears tokens; devices re-register on next app launch.
   ============================ */

// userId → { token, platform, outlet_id, registered_at }
const pushTokenRegistry = new Map();

/**
 * POST /api/integrations/push-token
 * Body: { token, platform }
 * Requires: authenticated staff / owner
 */
router.post('/push-token', authenticate, async (req, res, next) => {
  try {
    const { token, platform, outlet_id } = req.body;
    if (!token) {
      return res.status(400).json({ success: false, message: 'token is required' });
    }
    // Prefer the outlet the app is actively watching (owners' JWT outlet_id is
    // often null and they switch outlets) so outlet-scoped pushes reach them.
    pushTokenRegistry.set(req.user.id, {
      token,
      platform: platform || 'unknown',
      outlet_id: outlet_id || req.user.outlet_id || null,
      registered_at: new Date().toISOString(),
    });
    logger.info('Push token registered', { userId: req.user.id, platform });
    sendSuccess(res, { registered: true }, 'Push token registered');
  } catch (error) { next(error); }
});

/**
 * GET /api/integrations/push-token/:userId (internal / owner-only)
 * Returns the push token for a staff member.
 */
router.get('/push-token/:userId', authenticate, hasPermission('VIEW_STAFF'), (req, res) => {
  const entry = pushTokenRegistry.get(req.params.userId);
  if (!entry) return res.status(404).json({ success: false, message: 'Token not found' });
  sendSuccess(res, entry);
});

/**
 * Expose registry getter for use in other services (e.g. send push to a user).
 * Usage: const registry = require('./integration.routes').getPushTokenRegistry();
 */
router.getPushTokenRegistry = () => pushTokenRegistry;

/* ============================
   NOTIFICATIONS
   ============================ */

/** POST /api/integrations/notify/sms */
router.post('/notify/sms', authenticate, hasPermission('MANAGE_CUSTOMERS'), validate(sendSMSSchema), async (req, res, next) => {
  try {
    const { phone, message, template_id } = req.body;
    const result = await notificationService.sendSMS(phone, message, template_id);
    sendSuccess(res, result, 'SMS sent');
  } catch (error) { next(error); }
});

/** POST /api/integrations/notify/whatsapp */
router.post('/notify/whatsapp', authenticate, hasPermission('MANAGE_CUSTOMERS'), validate(sendWhatsAppSchema), async (req, res, next) => {
  try {
    const { phone, template_name, parameters } = req.body;
    const result = await notificationService.sendWhatsApp(phone, template_name, parameters);
    sendSuccess(res, result, 'WhatsApp message sent');
  } catch (error) { next(error); }
});

/** POST /api/integrations/notify/campaign */
router.post('/notify/campaign', authenticate, hasPermission('MANAGE_CAMPAIGNS'), validate(sendCampaignSchema), async (req, res, next) => {
  try {
    const { recipients, template_name, parameters } = req.body;
    const result = await notificationService.sendCampaign(recipients, template_name, parameters);
    sendSuccess(res, result, `Campaign: ${result.sent} sent, ${result.failed} failed`);
  } catch (error) { next(error); }
});

/** GET /api/integrations/config?outlet_id= */
// BUG FIX: was authenticate-only + trusted req.query.outlet_id, leaking another outlet's
// integration_* settings (incl. payment keys) to any authenticated user. enforceOutletScope
// pins non-owners to their own outlet; MANAGE_INTEGRATIONS restricts these secrets to
// privileged staff — matching the permission-gating on every sibling config route.
router.get('/config', authenticate, enforceOutletScope, hasPermission('MANAGE_INTEGRATIONS'), async (req, res, next) => {
  try {
    const { getDbClient } = require('../../config/database');
    const prisma = getDbClient();
    const outletId = req.query.outlet_id || req.user.outlet_id;
    const settings = await prisma.outletSetting.findMany({
      where: { outlet_id: outletId, is_deleted: false, setting_key: { startsWith: 'integration_' } },
    });
    const config = {};
    for (const s of settings) config[s.setting_key] = s.setting_value;
    sendSuccess(res, config, 'Integration config retrieved');
  } catch (error) { next(error); }
});

/** PUT /api/integrations/config */
// BUG FIX: was authenticate + schema-validation only (no permission, no outlet scoping),
// so any authenticated low-priv user could upsert integration_* settings (incl. payment
// keys) onto ANY outlet via body.outlet_id. MANAGE_INTEGRATIONS restricts the write to
// privileged staff; enforceOutletScope (after validate, so its outlet_id binding survives
// stripUnknown) binds non-owners to their own outlet and blocks cross-tenant writes.
router.put('/config', authenticate, hasPermission('MANAGE_INTEGRATIONS'), validate(updateIntegrationConfigSchema), enforceOutletScope, async (req, res, next) => {
  try {
    const { getDbClient } = require('../../config/database');
    const prisma = getDbClient();
    const { outlet_id, integration, config } = req.body;
    const outletId = outlet_id || req.user.outlet_id;

    if (!integration || !config) {
      return res.status(400).json({ success: false, message: 'integration and config are required' });
    }

    const upserts = Object.entries(config).map(([key, value]) =>
      prisma.outletSetting.upsert({
        where: { outlet_id_setting_key: { outlet_id: outletId, setting_key: `integration_${integration}_${key}` } },
        update: { setting_value: String(value) },
        create: { outlet_id: outletId, setting_key: `integration_${integration}_${key}`, setting_value: String(value) },
      })
    );
    await Promise.all(upserts);

    logger.info('Integration config saved', { outletId, integration });
    sendSuccess(res, { integration, saved: true }, 'Configuration saved');
  } catch (error) { next(error); }
});

/* ── Accounting (Tally + Xero AU) ─────────────────────────────── */
router.use('/accounting', accountingRoutes);

module.exports = router;
