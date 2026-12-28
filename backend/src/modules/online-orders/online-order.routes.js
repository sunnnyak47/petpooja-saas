/**
 * @fileoverview Online Order routes — public endpoints for customer ordering.
 * @module modules/online-orders/online-order.routes
 */

const express = require('express');
const router = express.Router();
const onlineOrderController = require('./online-order.controller');
const { validate } = require('../../middleware/validate.middleware');
const { placePublicOrderSchema, acceptOrderSchema, rejectOrderSchema, guestPayVerifySchema, whatsappBillSchema } = require('./online-order.validation');

const { authenticate, hasRole } = require('../../middleware/auth.middleware');
const { enforceOutletScope } = require('../../middleware/rbac.middleware');
const rateLimit = require('express-rate-limit');
const publicOrderLimiter = rateLimit({ windowMs: 60000, max: 20, message: { success: false, message: 'Too many order attempts, please try again later' } });
// Guest status is polled by the customer page; pay attempts are tighter.
const guestStatusLimiter = rateLimit({ windowMs: 60000, max: 60, message: { success: false, message: 'Too many requests, please try again later' } });
const guestPayLimiter = rateLimit({ windowMs: 60000, max: 20, message: { success: false, message: 'Too many payment attempts, please try again later' } });

/**
 * These routes are PUBLIC as they are accessed by scanning a QR code.
 */

// GET /api/online-orders/menu/:outlet_id
router.get('/menu/:outlet_id', onlineOrderController.getPublicMenu);

// POST /api/online-orders/place (rate-limited)
router.post('/place', publicOrderLimiter, validate(placePublicOrderSchema), onlineOrderController.placeOrder);

// GET /api/online-orders/guest/:token — status timeline + bill (token = credential)
router.get('/guest/:token', guestStatusLimiter, onlineOrderController.getGuestStatus);

// POST /api/online-orders/guest/:token/pay — pay-at-table (server amount; 503 if Razorpay unconfigured)
router.post('/guest/:token/pay', guestPayLimiter, onlineOrderController.createGuestPayment);

// POST /api/online-orders/guest/:token/pay/verify
router.post('/guest/:token/pay/verify', guestPayLimiter, validate(guestPayVerifySchema), onlineOrderController.verifyGuestPayment);

/**
 * These routes are PROTECTED (Staff/POS actions).
 */

// PUT /api/online-orders/:id/accept
router.put('/:id/accept', authenticate, enforceOutletScope, hasRole('owner', 'manager', 'cashier'), validate(acceptOrderSchema), onlineOrderController.acceptOrder);

// POST /api/online-orders/:id/whatsapp-bill — staff; Meta API or wa.me fallback
router.post('/:id/whatsapp-bill', authenticate, enforceOutletScope, hasRole('owner', 'manager', 'cashier'), validate(whatsappBillSchema), onlineOrderController.sendWhatsAppBill);

// PUT /api/online-orders/:id/reject
router.put('/:id/reject', authenticate, enforceOutletScope, hasRole('owner', 'manager', 'cashier'), validate(rejectOrderSchema), onlineOrderController.rejectOrder);

module.exports = router;
