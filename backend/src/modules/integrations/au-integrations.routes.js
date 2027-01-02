/**
 * @fileoverview Australian Franchise Integrations — Xero, Square, MYOB, Google Reviews, Pronto
 * Xero routes delegate to the real OAuth2 xero.service.js
 * MYOB routes delegate to the real myob.service.js for CSV export & BAS
 */
const express = require('express');
const router = express.Router();
const { authenticate } = require('../../middleware/auth.middleware');
const { enforceOutletScope } = require('../../middleware/rbac.middleware');
const { validate } = require('../../middleware/validate.middleware');
const {
  xeroConnectSchema,
  xeroExportSchema,
  xeroSyncPOSchema,
  xeroGSTSummarySchema,
  squareConnectSchema,
  squarePaymentSchema,
  squareTerminalSchema,
  squareRefundSchema,
  myobConnectSchema,
  myobExportSchema,
  googleReviewsConnectSchema,
  googleReviewReplySchema,
  prontoConnectSchema,
  prontoSyncSchema,
} = require('./au-integrations.validation');
const { sendSuccess } = require('../../utils/response');
const logger = require('../../config/logger');
const prisma = require('../../config/database').getDbClient();
const xeroService = require('./accounting/xero.service');
const myobService = require('./accounting/myob.service');
const squareService = require('./square.service');

// ── Helpers ───────────────────────────────────────────────────────────────
function getIntegrationKey(outletId, type) { return `au_integration_${type}_${outletId}`; }

async function saveIntegration(outletId, type, data) {
  const key = getIntegrationKey(outletId, type);
  await prisma.outletSetting.upsert({
    where: { outlet_id_setting_key: { outlet_id: outletId, setting_key: key } },
    create: { outlet_id: outletId, setting_key: key, setting_value: JSON.stringify(data), data_type: 'json' },
    update: { setting_value: JSON.stringify(data) }
  });
}

async function getIntegration(outletId, type) {
  const key = getIntegrationKey(outletId, type);
  const row = await prisma.outletSetting.findUnique({
    where: { outlet_id_setting_key: { outlet_id: outletId, setting_key: key } }
  });
  return row ? JSON.parse(row.setting_value) : null;
}

// ── XERO (OAuth2 via xero.service.js) ────────────────────────────────────

// Get OAuth2 authorization URL — frontend redirects browser to this URL
router.get('/xero/auth-url', authenticate, enforceOutletScope, async (req, res, next) => {
  try {
    const outletId = req.query.outlet_id || req.user.outlet_id;
    const state = `${outletId}:${Date.now()}`;
    const url = xeroService.getAuthorizationUrl(outletId, state);
    sendSuccess(res, { url, state }, 'Xero authorization URL');
  } catch (e) { next(e); }
});

// OAuth2 callback — frontend sends code after Xero redirect
router.post('/xero/callback', authenticate, enforceOutletScope, async (req, res, next) => {
  try {
    const outletId = req.body.outlet_id || req.user.outlet_id;
    const { code } = req.body;
    const result = await xeroService.exchangeCodeForTokens(outletId, code);
    sendSuccess(res, result, 'Connected to Xero');
  } catch (e) { next(e); }
});

router.get('/xero/status', authenticate, enforceOutletScope, async (req, res, next) => {
  try {
    const outletId = req.query.outlet_id || req.user.outlet_id;
    const result = await xeroService.getConnectionStatus(outletId);
    sendSuccess(res, result, 'Xero status');
  } catch (e) { next(e); }
});

// Legacy connect (saves client_id/secret directly — backward compat)
router.post('/xero/connect', authenticate, enforceOutletScope, validate(xeroConnectSchema), async (req, res, next) => {
  try {
    const outletId = req.body.outlet_id || req.user.outlet_id;
    const { client_id, client_secret, org_name } = req.body;
    await saveIntegration(outletId, 'xero', {
      connected: true, client_id, client_secret, org_name,
      connected_at: new Date().toISOString(), last_sync: null, invoices_exported: 0
    });
    sendSuccess(res, { connected: true, org_name }, 'Xero connected');
  } catch (e) { next(e); }
});

// Sync daily sales as Xero invoice
router.post('/xero/export-sales', authenticate, enforceOutletScope, validate(xeroExportSchema), async (req, res, next) => {
  try {
    const outletId = req.body.outlet_id || req.user.outlet_id;
    const { from_date, to_date } = req.body;
    const itemised = req.body.itemised !== undefined ? req.body.itemised : true;
    const channel_tracking = req.body.channel_tracking !== undefined ? req.body.channel_tracking : true;
    const reconcile = req.body.reconcile !== undefined ? req.body.reconcile : false;
    const per_order = req.body.per_order !== undefined ? req.body.per_order : false;

    // Per-order mode: push each order as its own Xero invoice
    if (per_order === true) {
      const r = await xeroService.syncOrdersIndividually(outletId, from_date, to_date, { channelTracking: channel_tracking });

      // Pull side: refresh analytics tables in the background. Fire-and-forget.
      if (!r.mock) {
        Promise.resolve(xeroService.syncFromXero(outletId))
          .catch(err => logger.warn('[Xero] background analytics pull failed after export-sales', { error: err.message }));
      }

      return sendSuccess(res, { per_order: true, ...r }, 'Exported per-order invoices to Xero');
    }

    // Daily summary mode: sync each day in the range
    const start = new Date(from_date);
    const end = new Date(to_date);
    const results = [];
    for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
      const dateStr = d.toISOString().split('T')[0];
      const r = await xeroService.syncDailySales(outletId, dateStr, { itemised, channelTracking: channel_tracking, reconcile });
      results.push(r);
    }
    const totalExported = results.reduce((s, r) => s + r.orders_count, 0);
    const totalAmount = results.reduce((s, r) => s + r.total_amount, 0);
    const reconciledDays = results.reduce((s, r) => s + (r.reconciled === true ? 1 : 0), 0);
    const paymentsCreated = results.reduce((s, r) => s + (r.payments_created || 0), 0);

    // Pull side: refresh the analytics tables (P&L, balance sheet, invoices)
    // in the background so the dashboards reflect the newly-pushed sales.
    // Fire-and-forget — never let a pull failure fail the push response.
    if (!results[0]?.mock) {
      Promise.resolve(xeroService.syncFromXero(outletId))
        .catch(err => logger.warn('[Xero] background analytics pull failed after export-sales', { error: err.message }));
    }

    sendSuccess(res, {
      exported: totalExported,
      total_amount: totalAmount,
      days: results.length,
      reconciled_days: reconciledDays,
      payments_created: paymentsCreated,
      mock: results[0]?.mock || false,
      invoices: results,
    }, 'Exported to Xero');
  } catch (e) { next(e); }
});

// Sync a purchase order as Xero Bill
router.post('/xero/sync-po', authenticate, enforceOutletScope, validate(xeroSyncPOSchema), async (req, res, next) => {
  try {
    const outletId = req.body.outlet_id || req.user.outlet_id;
    const { po_id } = req.body;
    const result = await xeroService.syncPurchaseOrder(outletId, { id: po_id });
    sendSuccess(res, result, 'PO synced as Bill in Xero');
  } catch (e) { next(e); }
});

// GST / BAS summary
router.get('/xero/gst-summary', authenticate, enforceOutletScope, async (req, res, next) => {
  try {
    const outletId = req.query.outlet_id || req.user.outlet_id;
    const { from_date, to_date } = req.query;
    const result = await xeroService.getGSTSummary(outletId, from_date, to_date);
    sendSuccess(res, result, 'GST summary');
  } catch (e) { next(e); }
});

/** POST /api/integrations/au/xero/sync-full — Pull all data from Xero into analytics tables */
router.post('/xero/sync-full', authenticate, enforceOutletScope, async (req, res, next) => {
  try {
    const outletId = req.user.outlet_id;
    // Start in background — sync takes 10–30s; respond immediately so the UI doesn't timeout
    xeroService.syncFromXero(outletId)
      .then(r => logger.info(`[Xero] Manual sync done ${outletId}`, { result: r }))
      .catch(e => logger.error(`[Xero] Manual sync error ${outletId}`, { error: e.message }));
    sendSuccess(res, { syncing: true }, 'Xero sync started — data will appear in ~30 seconds');
  } catch (err) { next(err); }
});

router.delete('/xero/disconnect', authenticate, enforceOutletScope, async (req, res, next) => {
  try {
    const outletId = req.body.outlet_id || req.user.outlet_id;
    const result = await xeroService.disconnect(outletId);
    sendSuccess(res, result, 'Xero disconnected');
  } catch (e) { next(e); }
});

// ── SQUARE (multi-tenant OAuth + real payments via square.service.js) ───────
// Each restaurant owner connects their OWN Square account; payments charge to
// that outlet's account. See square.service.js for the OAuth + Payments logic.

// Start OAuth — frontend opens the returned URL so the owner can authorize.
router.get('/square/oauth/authorize', authenticate, enforceOutletScope, async (req, res, next) => {
  try {
    const outletId = req.query.outlet_id || req.user.outlet_id;
    if (!squareService.isConfigured()) {
      return res.status(400).json({
        success: false,
        message: 'Square is not configured on the server (missing SQUARE_APPLICATION_ID / SECRET / REDIRECT_URL).',
      });
    }
    const url = squareService.getAuthorizationUrl(outletId);
    sendSuccess(res, { url }, 'Square authorization URL');
  } catch (e) { next(e); }
});

// OAuth callback — Square redirects the browser here directly (NO auth middleware,
// since there's no JWT on a browser redirect). The outlet is recovered from the
// HMAC-signed `state`. On success we bounce the browser back to the integrations
// page with a ?square=… flag the frontend reads.
router.get('/square/oauth/callback', async (req, res) => {
  const frontend = require('../../config/app').frontendUrl;
  const back = (flag) => res.redirect(`${frontend}/?square=${flag}#/au-integrations`);
  try {
    const { code, state, error } = req.query;
    if (error) { logger.warn('[Square] OAuth denied by user', { error }); return back('denied'); }
    const outletId = squareService.verifyState(state);
    if (!outletId || !code) return back('invalid');
    await squareService.exchangeCodeForTokens(outletId, code);
    return back('connected');
  } catch (e) {
    logger.error('[Square] OAuth callback error', { error: e.message });
    return back('error');
  }
});

router.get('/square/status', authenticate, enforceOutletScope, async (req, res, next) => {
  try {
    const outletId = req.query.outlet_id || req.user.outlet_id;
    sendSuccess(res, await squareService.getConnectionStatus(outletId), 'Square status');
  } catch (e) { next(e); }
});

// Square webhook — Square POSTs event notifications here (NO auth; HMAC-verified).
// On money-moving events we debounce-refresh that outlet's analytics in near-real-time.
// Always respond 200 fast so Square doesn't enter a retry storm.
router.post('/square/webhook', async (req, res) => {
  try {
    const signature = req.headers['x-square-hmacsha256-signature'];
    const ok = squareService.verifyWebhookSignature(signature, req.rawBody || JSON.stringify(req.body || {}));
    if (!ok) {
      logger.warn('[Square] webhook rejected — invalid signature');
      return res.status(403).json({ success: false, message: 'invalid signature' });
    }

    const event = req.body || {};
    const type = event.type || '';
    const merchantId = event.merchant_id || null;

    // ── Payment reconciliation (BEFORE the analytics debounce) ──
    // A completed Square Terminal checkout is recorded as a Payment row and the
    // order settled exactly like the online-card path; refund events update the
    // originating Payment's refund fields. Both handlers are idempotent (a
    // replayed webhook is a no-op) and never throw.
    if (type === 'terminal.checkout.updated') {
      await squareService.handleTerminalCheckoutEvent(event);
    } else if (type === 'refund.created' || type === 'refund.updated') {
      await squareService.handleRefundEvent(event);
    }

    const RELEVANT = [
      // money movement (real-time payments analytics)
      'payment.created', 'payment.updated',
      'refund.created', 'refund.updated',
      'terminal.checkout.updated',
      'payout.paid', 'payout.sent',
      'dispute.created', 'dispute.state.updated', 'dispute.state.changed',
      // operations analytics (real-time menu/stock/customer/channel data)
      'order.created', 'order.updated', 'order.fulfillment.updated',
      'inventory.count.updated',
      'customer.created',
      'loyalty.account.created',
    ];
    if (RELEVANT.includes(type) && merchantId) {
      const outletId = await squareService.findOutletByMerchant(merchantId);
      if (outletId) require('../performance/performance.cron').triggerPull(outletId);
    }
    return res.status(200).json({ success: true });
  } catch (e) {
    logger.error('[Square] webhook error', { error: e.message });
    // Swallow with 200 so a transient bug doesn't make Square retry forever.
    return res.status(200).json({ success: true });
  }
});

// Legacy manual-token connect (kept for backward compatibility / direct testing).
router.post('/square/connect', authenticate, enforceOutletScope, validate(squareConnectSchema), async (req, res, next) => {
  try {
    const outletId = req.body.outlet_id || req.user.outlet_id;
    const { access_token, merchant_name, location_id } = req.body;
    await saveIntegration(outletId, 'square', {
      connected: true, access_token, merchant_name, location_id,
      environment: process.env.SQUARE_ENV || 'sandbox',
      connected_at: new Date().toISOString(), total_processed: 0,
    });
    sendSuccess(res, { connected: true, merchant_name, location_id }, 'Square connected');
  } catch (e) { next(e); }
});

// Online card payment (Web Payments SDK tokenizes the card → source_id).
// BUG FIX (cross-tenant IDOR): without enforceOutletScope a non-owner could pass another
// outlet's outlet_id and charge/act against that tenant's connected Square merchant.
// enforceOutletScope pins non-owners to their own outlet (no-op for owners/super_admin).
router.post('/square/process-payment', authenticate, enforceOutletScope, validate(squarePaymentSchema), async (req, res, next) => {
  try {
    const outletId = req.body.outlet_id || req.user.outlet_id;
    const { amount, order_id, source_id, idempotency_key } = req.body;
    const result = await squareService.createPayment(outletId, { amount, order_id, source_id, idempotency_key });
    sendSuccess(res, result, 'Payment processed via Square');
  } catch (e) { next(e); }
});

// In-person payment pushed to a physical Square Terminal/Reader.
// BUG FIX (cross-tenant IDOR): same as process-payment — bind outlet_id to the caller.
router.post('/square/terminal-checkout', authenticate, enforceOutletScope, validate(squareTerminalSchema), async (req, res, next) => {
  try {
    const outletId = req.body.outlet_id || req.user.outlet_id;
    const { amount, device_id, order_id, idempotency_key } = req.body;
    const result = await squareService.createTerminalCheckout(outletId, { amount, device_id, order_id, idempotency_key });
    sendSuccess(res, result, 'Terminal checkout started');
  } catch (e) { next(e); }
});

// Refund a Square payment (full or partial) via Square's Refunds API.
// Tenant-guarded like the sibling money routes: enforceOutletScope pins non-owners
// to their own outlet, and the service re-checks the Payment row belongs to it.
// In mock mode (no app credentials) the refund is simulated coherently.
router.post('/square/refund', authenticate, enforceOutletScope, validate(squareRefundSchema), async (req, res, next) => {
  try {
    const outletId = req.body.outlet_id || req.user.outlet_id;
    const { payment_id, amount, reason, idempotency_key } = req.body;
    const result = await squareService.refundSquarePayment(outletId, { payment_id, amount, reason, idempotency_key });
    sendSuccess(res, result, result.mock ? 'Refund simulated (mock mode)' : 'Refund submitted to Square');
  } catch (e) { next(e); }
});

// BUG FIX (cross-tenant IDOR): guard disconnect so a non-owner cannot tear down another
// outlet's Square connection by supplying its outlet_id.
router.delete('/square/disconnect', authenticate, enforceOutletScope, async (req, res, next) => {
  try {
    const outletId = req.body.outlet_id || req.user.outlet_id;
    sendSuccess(res, await squareService.disconnect(outletId), 'Square disconnected');
  } catch (e) { next(e); }
});

// ── MYOB (CSV export via myob.service.js) ────────────────────────────────
router.get('/myob/status', authenticate, enforceOutletScope, async (req, res, next) => {
  try {
    const outletId = req.query.outlet_id || req.user.outlet_id;
    const cfg = await getIntegration(outletId, 'myob');
    sendSuccess(res, {
      connected: !!cfg?.connected,
      company_name: cfg?.company_name || null,
      last_export: cfg?.last_export || null,
      records_exported: cfg?.records_exported || 0,
    }, 'MYOB status');
  } catch (e) { next(e); }
});

router.post('/myob/connect', authenticate, enforceOutletScope, validate(myobConnectSchema), async (req, res, next) => {
  try {
    const outletId = req.body.outlet_id || req.user.outlet_id;
    const { api_key, company_file_id, company_name } = req.body;
    await saveIntegration(outletId, 'myob', {
      connected: true, api_key, company_file_id, company_name,
      connected_at: new Date().toISOString(), records_exported: 0
    });
    sendSuccess(res, { connected: true, company_name }, 'MYOB connected');
  } catch (e) { next(e); }
});

// Export sales/expenses/payroll as MYOB-compatible CSV download
router.post('/myob/export', authenticate, enforceOutletScope, validate(myobExportSchema), async (req, res, next) => {
  try {
    const outletId = req.body.outlet_id || req.user.outlet_id;
    const { from_date, to_date, type } = req.body;
    const fromStr = new Date(from_date).toISOString().split('T')[0];
    const toStr = new Date(to_date).toISOString().split('T')[0];

    let result;
    if (type === 'expenses') {
      result = await myobService.exportExpensesCSV(outletId, fromStr, toStr);
    } else if (type === 'payroll') {
      result = await myobService.exportPayrollSummary(outletId, fromStr, toStr);
    } else {
      result = await myobService.exportSalesCSV(outletId, fromStr, toStr);
    }

    // Update export counter
    const cfg = await getIntegration(outletId, 'myob');
    if (cfg) {
      await saveIntegration(outletId, 'myob', {
        ...cfg, last_export: new Date().toISOString(),
        records_exported: (cfg.records_exported || 0) + result.count
      });
    }

    // If CSV is empty (no data), return JSON
    if (!result.csv) {
      sendSuccess(res, { type, exported: 0, message: result.message || 'No data found' }, 'No data to export');
      return;
    }

    // Return CSV as downloadable file
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
    res.send(result.csv);
  } catch (e) { next(e); }
});

// Export as JSON (for frontend preview before download)
router.post('/myob/export-preview', authenticate, enforceOutletScope, validate(myobExportSchema), async (req, res, next) => {
  try {
    const outletId = req.body.outlet_id || req.user.outlet_id;
    const { from_date, to_date, type } = req.body;
    const fromStr = new Date(from_date).toISOString().split('T')[0];
    const toStr = new Date(to_date).toISOString().split('T')[0];

    let result;
    if (type === 'expenses') {
      result = await myobService.exportExpensesCSV(outletId, fromStr, toStr);
    } else if (type === 'payroll') {
      result = await myobService.exportPayrollSummary(outletId, fromStr, toStr);
    } else {
      result = await myobService.exportSalesCSV(outletId, fromStr, toStr);
    }

    sendSuccess(res, {
      type,
      exported: result.count,
      totalAmount: result.totalAmount,
      filename: result.filename,
      message: result.message || `${result.count} records ready for download`,
    }, `MYOB ${type} export preview`);
  } catch (e) { next(e); }
});

// BAS Worksheet calculation
router.get('/myob/bas-worksheet', authenticate, enforceOutletScope, async (req, res, next) => {
  try {
    const outletId = req.query.outlet_id || req.user.outlet_id;
    const quarter = parseInt(req.query.quarter, 10);
    const year = parseInt(req.query.year, 10);
    if (!quarter || !year) {
      return res.status(400).json({ success: false, message: 'quarter and year are required' });
    }
    const result = await myobService.generateBASWorksheet(outletId, quarter, year);
    sendSuccess(res, result, 'BAS worksheet');
  } catch (e) { next(e); }
});

router.delete('/myob/disconnect', authenticate, enforceOutletScope, async (req, res, next) => {
  try {
    const outletId = req.body.outlet_id || req.user.outlet_id;
    await saveIntegration(outletId, 'myob', { connected: false });
    sendSuccess(res, null, 'MYOB disconnected');
  } catch (e) { next(e); }
});

// ── GOOGLE REVIEWS ────────────────────────────────────────────────────────
// Honest not-configured state (Batch 2C): there is no Google Business
// Profile API client yet, so reviews are an empty list and replies are
// refused — never fabricated reviews or fake "reply posted". Saving a
// place/business config is stored for the future GBP integration but does
// NOT claim a live connection.
const GOOGLE_REVIEWS_NOT_CONFIGURED =
  'Google Reviews is not connected: the Google Business Profile integration ' +
  'is not available yet, so no reviews can be fetched or replied to.';

router.get('/google-reviews/status', authenticate, enforceOutletScope, async (req, res, next) => {
  try {
    const outletId = req.query.outlet_id || req.user.outlet_id;
    const cfg = await getIntegration(outletId, 'google_reviews');
    sendSuccess(res, {
      connected: false,
      configured: false,
      config_saved: Boolean(cfg?.place_id || cfg?.business_name),
      business_name: cfg?.business_name || null,
      place_id: cfg?.place_id || null,
      message: GOOGLE_REVIEWS_NOT_CONFIGURED,
    }, 'Google Reviews status');
  } catch (e) { next(e); }
});

router.post('/google-reviews/connect', authenticate, enforceOutletScope, validate(googleReviewsConnectSchema), async (req, res, next) => {
  try {
    const outletId = req.body.outlet_id || req.user.outlet_id;
    const { place_id, business_name } = req.body;
    // Store the config for the future GBP integration. The API key is not
    // persisted: nothing uses it yet and secrets should not sit unused.
    await saveIntegration(outletId, 'google_reviews', {
      connected: false, place_id, business_name,
      config_saved_at: new Date().toISOString(),
    });
    sendSuccess(res, {
      connected: false, configured: false, config_saved: true,
      business_name, place_id, message: GOOGLE_REVIEWS_NOT_CONFIGURED,
    }, 'Google Reviews config saved (integration not live yet)');
  } catch (e) { next(e); }
});

router.get('/google-reviews/reviews', authenticate, enforceOutletScope, async (req, res, next) => {
  try {
    sendSuccess(res, {
      configured: false,
      connected: false,
      reviews: [],
      total: 0,
      avg_rating: null,
      sentiment: { positive: 0, neutral: 0, negative: 0 },
      message: GOOGLE_REVIEWS_NOT_CONFIGURED,
    }, 'Google Reviews not configured');
  } catch (e) { next(e); }
});

router.post('/google-reviews/reply', authenticate, enforceOutletScope, validate(googleReviewReplySchema), async (req, res) => {
  res.status(501).json({
    success: false,
    message: 'Reply not posted: ' + GOOGLE_REVIEWS_NOT_CONFIGURED,
  });
});

router.delete('/google-reviews/disconnect', authenticate, enforceOutletScope, async (req, res, next) => {
  try {
    const outletId = req.body.outlet_id || req.user.outlet_id;
    await saveIntegration(outletId, 'google_reviews', { connected: false, place_id: null, business_name: null });
    sendSuccess(res, null, 'Google Reviews config removed');
  } catch (e) { next(e); }
});

// ── PRONTO ────────────────────────────────────────────────────────────────
router.get('/pronto/status', authenticate, enforceOutletScope, async (req, res, next) => {
  try {
    const outletId = req.query.outlet_id || req.user.outlet_id;
    const cfg = await getIntegration(outletId, 'pronto');
    sendSuccess(res, { connected: !!cfg?.connected, site_id: cfg?.site_id || null, last_sync: cfg?.last_sync || null, orders_synced: cfg?.orders_synced || 0 }, 'Pronto status');
  } catch (e) { next(e); }
});

router.post('/pronto/connect', authenticate, enforceOutletScope, validate(prontoConnectSchema), async (req, res, next) => {
  try {
    const outletId = req.body.outlet_id || req.user.outlet_id;
    const { api_endpoint, site_id, api_key } = req.body;
    await saveIntegration(outletId, 'pronto', { connected: true, api_endpoint, site_id, api_key, connected_at: new Date().toISOString(), orders_synced: 0 });
    sendSuccess(res, { connected: true, site_id }, 'Pronto connected');
  } catch (e) { next(e); }
});

router.post('/pronto/sync', authenticate, enforceOutletScope, validate(prontoSyncSchema), async (req, res, next) => {
  try {
    const outletId = req.body.outlet_id || req.user.outlet_id;
    const cfg = await getIntegration(outletId, 'pronto');
    const lastSync = cfg?.last_sync ? new Date(cfg.last_sync) : new Date(0);
    const newOrders = await prisma.order.findMany({
      where: { outlet_id: outletId, is_deleted: false, is_paid: true, created_at: { gt: lastSync } },
      select: { id: true },
    });
    const count = newOrders.length;
    await saveIntegration(outletId, 'pronto', { ...cfg, last_sync: new Date().toISOString(), orders_synced: (cfg?.orders_synced || 0) + count });
    sendSuccess(res, { orders_synced: count, last_sync: new Date().toISOString() }, 'Pronto sync complete');
  } catch (e) { next(e); }
});

router.delete('/pronto/disconnect', authenticate, enforceOutletScope, async (req, res, next) => {
  try {
    const outletId = req.body.outlet_id || req.user.outlet_id;
    await saveIntegration(outletId, 'pronto', { connected: false });
    sendSuccess(res, null, 'Pronto disconnected');
  } catch (e) { next(e); }
});

// ── All integrations status overview ─────────────────────────────────────
router.get('/au-status', authenticate, enforceOutletScope, async (req, res, next) => {
  try {
    const outletId = req.query.outlet_id || req.user.outlet_id;
    const [xero, square, myob, google, pronto] = await Promise.all([
      getIntegration(outletId, 'xero'),
      getIntegration(outletId, 'square'),
      getIntegration(outletId, 'myob'),
      getIntegration(outletId, 'google_reviews'),
      getIntegration(outletId, 'pronto'),
    ]);
    sendSuccess(res, {
      xero: { connected: !!xero?.connected, name: 'Xero', description: 'Accounting & invoicing', color: '#13B5EA' },
      square: { connected: !!square?.connected, name: 'Square', description: 'Payment processing', color: '#000000' },
      myob: { connected: !!myob?.connected, name: 'MYOB', description: 'Australian accounting', color: '#7B2FBE' },
      google_reviews: { connected: false, configured: false, config_saved: Boolean(google?.place_id || google?.business_name), name: 'Google Reviews', description: 'Customer reviews & reputation (integration not live yet)', color: '#4285F4' },
      pronto: { connected: !!pronto?.connected, name: 'Pronto', description: 'POS system sync', color: '#FF6B35' },
    }, 'AU integrations status');
  } catch (e) { next(e); }
});

module.exports = router;
