/**
 * @fileoverview Joi validation schemas for integration endpoints.
 * @module modules/integrations/integration.validation
 */

const Joi = require('joi');
const { phoneRequired, phoneOptional } = require('../../utils/validators');

/** POST /api/integrations/online-orders/:id/accept */
const acceptOnlineOrderSchema = Joi.object({});

/** POST /api/integrations/online-orders/:id/reject */
const rejectOnlineOrderSchema = Joi.object({
  reason: Joi.string().max(500).allow('', null),
});

/** POST /api/integrations/online-orders/:id/ready */
const markOrderReadySchema = Joi.object({});

/** POST /api/integrations/razorpay/create-order */
const createRazorpayOrderSchema = Joi.object({
  // Amount is derived server-side from the DB order; a client amount is only
  // cross-checked (mismatch rejected), never trusted.
  amount: Joi.number().min(0),
  order_id: Joi.string().uuid().required(),
  customer_name: Joi.string().max(150),
  customer_phone: phoneOptional,
});

/** POST /api/integrations/razorpay/verify */
const verifyRazorpayPaymentSchema = Joi.object({
  razorpay_order_id: Joi.string().required(),
  razorpay_payment_id: Joi.string().required(),
  razorpay_signature: Joi.string().required(),
  // Internal order id (optional for older clients — binding is then read from
  // the Razorpay payment's notes, stamped at create-order time).
  order_id: Joi.string().uuid().allow(null),
});

/** POST /api/integrations/razorpay/refund */
const razorpayRefundSchema = Joi.object({
  payment_id: Joi.string().required(),
  amount: Joi.number().precision(2).greater(0).required(),
  reason: Joi.string().min(3).max(255).required(),
  manager_pin: Joi.string().max(10).allow('', null),
  idempotency_key: Joi.string().max(100).allow('', null),
});

/** POST /api/integrations/notify/sms */
const sendSMSSchema = Joi.object({
  phone: phoneRequired,
  message: Joi.string().required().max(1000),
  template_id: Joi.string().max(50),
});

/** POST /api/integrations/notify/whatsapp */
const sendWhatsAppSchema = Joi.object({
  phone: phoneRequired,
  template_name: Joi.string().required().max(100),
  parameters: Joi.array(),
});

/** POST /api/integrations/notify/campaign */
const sendCampaignSchema = Joi.object({
  recipients: Joi.array().min(1).required(),
  template_name: Joi.string().required().max(100),
  parameters: Joi.array(),
});

/** PUT /api/integrations/config */
const updateIntegrationConfigSchema = Joi.object({
  outlet_id: Joi.string().uuid(),
  integration: Joi.string().required().max(50),
  config: Joi.object().required(),
});

module.exports = {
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
};
