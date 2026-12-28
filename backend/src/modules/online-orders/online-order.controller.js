/**
 * @fileoverview Online Order controller — manages public customer ordering.
 * @module modules/online-orders/online-order.controller
 */

const onlineOrderService = require('./online-order.service');
const guestOrderService = require('./guest-order.service');
const whatsappBillService = require('../integrations/whatsapp-bill.service');
const menuService = require('../menu/menu.service');
const { sendSuccess } = require('../../utils/response');
const { UnauthorizedError } = require('../../utils/errors');

/**
 * Retrieves the full menu for an outlet (publicly accessible via QR).
 */
async function getPublicMenu(req, res, next) {
  try {
    const { outlet_id } = req.params;
    // We reuse the existing menu service
    const menu = await menuService.getOutletMenu(outlet_id);
    sendSuccess(res, menu, 'Menu retrieved successfully');
  } catch (error) { next(error); }
}

/**
 * Places a customer order via QR code.
 */
async function placeOrder(req, res, next) {
  try {
    const order = await onlineOrderService.placeCustomerOrder(req.body);
    sendSuccess(res, order, 'Order submitted! Please wait for staff to accept.', 201);
  } catch (error) { next(error); }
}

/**
 * Accepts a pending online order.
 */
async function acceptOrder(req, res, next) {
  try {
    const { id } = req.params;
    
    if (!req.user || !req.user.outlet_id) {
      throw new UnauthorizedError('Staff authentication session is incomplete. Please re-login.');
    }
    
    const { outlet_id } = req.user;
    const order = await onlineOrderService.acceptCustomerOrder(id, outlet_id, req.user.id);
    sendSuccess(res, order, 'Order accepted and sent to kitchen');
  } catch (error) { next(error); }
}

/**
 * Rejects an online order.
 */
async function rejectOrder(req, res, next) {
  try {
    const { id } = req.params;
    
    if (!req.user || !req.user.outlet_id) {
       throw new UnauthorizedError('Staff authentication session is incomplete. Please re-login.');
    }
    
    const { outlet_id } = req.user;
    await onlineOrderService.rejectCustomerOrder(id, outlet_id, req.user.id);
    sendSuccess(res, null, 'Order rejected and table released');
  } catch (error) { next(error); }
}

/**
 * GET /api/online-orders/guest/:token — PUBLIC, token-scoped order status
 * timeline + bill. No login; the signed token is the credential.
 */
async function getGuestStatus(req, res, next) {
  try {
    const view = await guestOrderService.getGuestOrderStatus(req.params.token);
    sendSuccess(res, view, 'Order status retrieved');
  } catch (error) { next(error); }
}

/**
 * POST /api/online-orders/guest/:token/pay — PUBLIC pay-at-table start.
 * Amount comes from the DB bill; 503 when Razorpay is not configured.
 */
async function createGuestPayment(req, res, next) {
  try {
    const payment = await guestOrderService.createGuestPayment(req.params.token);
    sendSuccess(res, payment, 'Payment started');
  } catch (error) { next(error); }
}

/** POST /api/online-orders/guest/:token/pay/verify — PUBLIC, token-scoped. */
async function verifyGuestPayment(req, res, next) {
  try {
    const result = await guestOrderService.verifyGuestPayment(req.params.token, req.body);
    sendSuccess(res, result, 'Payment verified — bill paid');
  } catch (error) { next(error); }
}

/**
 * POST /api/online-orders/:id/whatsapp-bill — STAFF only, tenant-scoped in
 * the service. Meta WhatsApp Business API when configured; otherwise an
 * honest not-configured result with a wa.me fallback link (never Baileys).
 */
async function sendWhatsAppBill(req, res, next) {
  try {
    const result = await whatsappBillService.sendWhatsAppBill({
      orderId: req.params.id,
      phone: req.body?.phone,
      caller: req.user,
    });
    sendSuccess(res, result, result.message);
  } catch (error) { next(error); }
}

module.exports = {
  getPublicMenu,
  placeOrder,
  acceptOrder,
  rejectOrder,
  getGuestStatus,
  createGuestPayment,
  verifyGuestPayment,
  sendWhatsAppBill,
};
