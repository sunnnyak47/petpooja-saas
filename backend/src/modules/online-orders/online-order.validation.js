/**
 * @fileoverview Joi validation schemas for online order endpoints.
 * @module modules/online-orders/online-order.validation
 */

const Joi = require('joi');
const { phoneOptional } = require('../../utils/validators');

/**
 * POST /api/online-orders/place — PUBLIC (unauthenticated QR) schema.
 *
 * Deliberately separate from the staff createOrderSchema: a customer must
 * never be able to set a discount, order status, customer linkage or any
 * price/total field. Those keys are explicitly forbidden (rejected, not
 * silently stripped) so abuse is visible; totals are always computed
 * server-side from DB menu prices in order.service.createOrder.
 * Quantities and basket size are capped to bound abuse of the public route.
 */
const placePublicOrderSchema = Joi.object({
  outlet_id: Joi.string().uuid().required(),
  // Optional: a QR order without a table is a valid takeaway-style order.
  table_id: Joi.string().uuid().allow(null),
  // Display/contact details only — never a customer_id linkage.
  customer_name: Joi.string().max(150).allow('', null),
  customer_phone: phoneOptional,
  notes: Joi.string().max(500).allow('', null),
  // Accepted for client compatibility but ignored/overridden server-side.
  order_type: Joi.string().valid('qr_order', 'takeaway', 'online').default('qr_order'),
  source: Joi.string().valid('qr', 'online').default('qr'),
  items: Joi.array().items(Joi.object({
    menu_item_id: Joi.string().uuid().required(),
    variant_id: Joi.string().uuid().allow(null),
    quantity: Joi.number().integer().min(1).max(20).required(),
    notes: Joi.string().max(200).allow('', null),
    addons: Joi.array().items(Joi.object({
      addon_id: Joi.string().uuid().required(),
      quantity: Joi.number().integer().min(1).max(20).default(1),
      // Client-supplied prices are never accepted on the public route.
      price: Joi.forbidden(),
      unit_price: Joi.forbidden(),
      total_price: Joi.forbidden(),
    })).max(10).default([]),
    price: Joi.forbidden(),
    unit_price: Joi.forbidden(),
    total_price: Joi.forbidden(),
    item_total: Joi.forbidden(),
  })).min(1).max(50).required(),
  // Money/status fields a public caller must never control.
  discount_type: Joi.forbidden(),
  discount_value: Joi.forbidden(),
  discount_reason: Joi.forbidden(),
  coupon_code: Joi.forbidden(),
  customer_id: Joi.forbidden(),
  status: Joi.forbidden(),
  subtotal: Joi.forbidden(),
  total_amount: Joi.forbidden(),
  grand_total: Joi.forbidden(),
  total_tax: Joi.forbidden(),
  is_paid: Joi.forbidden(),
  payment_method: Joi.forbidden(),
});

/** PUT /api/online-orders/:id/accept */
const acceptOrderSchema = Joi.object({
  prep_time: Joi.number().integer().min(1).max(120),
});

/** PUT /api/online-orders/:id/reject */
const rejectOrderSchema = Joi.object({
  reason: Joi.string().required().max(500),
});

/** POST /api/online-orders/guest/:token/pay/verify — PUBLIC, token-scoped.
 *  No amount field: the amount is derived from the DB bill server-side. */
const guestPayVerifySchema = Joi.object({
  razorpay_order_id: Joi.string().max(100).required(),
  razorpay_payment_id: Joi.string().max(100).required(),
  razorpay_signature: Joi.string().max(200).required(),
  amount: Joi.forbidden(),
});

/** POST /api/online-orders/:id/whatsapp-bill — STAFF. Phone optional:
 *  defaults to the phone captured on the order. */
const whatsappBillSchema = Joi.object({
  phone: phoneOptional,
});

module.exports = {
  placePublicOrderSchema,
  acceptOrderSchema,
  rejectOrderSchema,
  guestPayVerifySchema,
  whatsappBillSchema,
};
