/**
 * @fileoverview WhatsApp bill — server send via the official Meta WhatsApp
 * Business (Cloud) API. Deliberately separate from whatsapp.service.js,
 * which is the unofficial Baileys/WhatsApp-Web path used only for PO PDFs:
 * customer bills must never go through Baileys (ToS/ban risk, single global
 * number). This module never imports it.
 *
 * Config (read at call time, never logged):
 *   WHATSAPP_META_TOKEN       Meta access token (fallback: WHATSAPP_TOKEN)
 *   WHATSAPP_PHONE_NUMBER_ID  sender phone-number id (fallback: WHATSAPP_PHONE_ID)
 *   WHATSAPP_BILL_TEMPLATE    approved template name (default 'bill_receipt')
 *   WHATSAPP_TEMPLATE_LANG    template language code (default 'en')
 *   WHATSAPP_API_VERSION      Graph API version (default 'v21.0')
 * Template body params sent, in order: {{1}} outlet name, {{2}} order
 * number, {{3}} bill total, {{4}} paid/due status line. The template must
 * be created/approved in Meta Business Manager with those 4 variables.
 *
 * When unconfigured (or Meta rejects the send) the result is honest —
 * sent:false — and carries a wa.me fallback link with the bill summary so
 * staff can send it manually from their own WhatsApp. No fake "sent".
 * @module modules/integrations/whatsapp-bill.service
 */

const { getDbClient } = require('../../config/database');
const logger = require('../../config/logger');
const { BadRequestError, ForbiddenError, NotFoundError } = require('../../utils/errors');

function whatsappConfig() {
  return {
    token: process.env.WHATSAPP_META_TOKEN || process.env.WHATSAPP_TOKEN || '',
    phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID || process.env.WHATSAPP_PHONE_ID || '',
    template: process.env.WHATSAPP_BILL_TEMPLATE || 'bill_receipt',
    language: process.env.WHATSAPP_TEMPLATE_LANG || 'en',
    apiVersion: process.env.WHATSAPP_API_VERSION || 'v21.0',
    // Tolerate the legacy WHATSAPP_API_URL form that already ends in /vNN.N.
    apiBase: (process.env.WHATSAPP_API_URL || 'https://graph.facebook.com').replace(/\/v\d+\.\d+\/?$/, ''),
  };
}

function isConfigured(cfg = whatsappConfig()) {
  return Boolean(cfg.token && cfg.phoneNumberId);
}

/** Normalises to E.164 digits (no +). India default; keeps explicit CC. */
function normalizePhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length === 10) return `91${digits}`;
  if (digits.length === 11 && digits.startsWith('0')) return `91${digits.slice(1)}`;
  return digits;
}

const num = (v) => Math.round((Number(v) || 0) * 100) / 100;
const inr = (v) => `₹${num(v).toFixed(2)}`;

function billSummaryText(order, amountPaid) {
  const grandTotal = num(order.grand_total);
  const due = order.is_paid ? 0 : Math.max(0, num(grandTotal - amountPaid));
  const lines = [
    `Bill from ${order.outlet?.name || 'Restaurant'}`,
    `Order: ${order.order_number}${order.invoice_number ? ` · Invoice: ${order.invoice_number}` : ''}`,
    ...(order.order_items || []).map(
      (i) => `${i.quantity} × ${i.name} — ${inr(i.item_total)}`
    ),
    `Subtotal: ${inr(order.subtotal)}`,
  ];
  if (num(order.discount_amount) > 0) lines.push(`Discount: −${inr(order.discount_amount)}`);
  if (num(order.total_tax) > 0) lines.push(`Tax (GST): ${inr(order.total_tax)}`);
  lines.push(`Total: ${inr(grandTotal)}`);
  lines.push(order.is_paid || due === 0 ? 'Status: Paid. Thank you!' : `Status: ${inr(due)} due.`);
  return { text: lines.join('\n'), grandTotal, due };
}

/**
 * Sends (or honestly declines to send) the bill for one order.
 * Tenant scope: staff must belong to the order's outlet; an owner must
 * belong to the order outlet's head office. Super-admin unrestricted.
 * @param {object} args
 * @param {string} args.orderId
 * @param {string} [args.phone] - recipient; defaults to order.customer_phone
 * @param {object} args.caller - req.user
 * @param {Function} [args.fetchImpl] - injectable for tests
 */
async function sendWhatsAppBill({ orderId, phone, caller, fetchImpl = fetch }) {
  const prisma = getDbClient();
  const order = await prisma.order.findFirst({
    where: { id: orderId, is_deleted: false },
    include: {
      order_items: { where: { is_deleted: false }, orderBy: { created_at: 'asc' } },
      outlet: { select: { name: true, head_office_id: true } },
      payments: {
        where: { status: 'success', is_deleted: false },
        select: { amount: true },
      },
    },
  });
  if (!order) throw new NotFoundError('Order not found');
  if (caller && caller.role !== 'super_admin') {
    const inScope = caller.role === 'owner'
      ? Boolean(caller.head_office_id) && order.outlet?.head_office_id === caller.head_office_id
      : order.outlet_id === caller.outlet_id;
    if (!inScope) throw new ForbiddenError('Access denied: order belongs to a different outlet');
  }

  const recipient = normalizePhone(phone || order.customer_phone);
  if (!/^\d{10,15}$/.test(recipient)) {
    throw new BadRequestError('A valid customer WhatsApp number is required (none on the order)');
  }

  const amountPaid = num((order.payments || []).reduce((s, p) => s + Number(p.amount || 0), 0));
  const { text, grandTotal, due } = billSummaryText(order, amountPaid);
  const waMeUrl = `https://wa.me/${recipient}?text=${encodeURIComponent(text)}`;
  const base = {
    order_number: order.order_number,
    sent_to: recipient,
    grand_total: grandTotal,
    amount_due: due,
    wa_me_url: waMeUrl,
  };

  const cfg = whatsappConfig();
  if (!isConfigured(cfg)) {
    return {
      ...base,
      configured: false,
      sent: false,
      channel: 'wa_me_fallback',
      message: 'WhatsApp Business API is not configured on this server (WHATSAPP_META_TOKEN / WHATSAPP_PHONE_NUMBER_ID). Use the wa.me link to send the bill manually.',
    };
  }

  const statusLine = order.is_paid || due === 0 ? 'Paid' : `${inr(due)} due`;
  let response;
  let data = {};
  try {
    response = await fetchImpl(`${cfg.apiBase}/${cfg.apiVersion}/${cfg.phoneNumberId}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.token}`,
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: recipient,
        type: 'template',
        template: {
          name: cfg.template,
          language: { code: cfg.language },
          components: [{
            type: 'body',
            parameters: [
              order.outlet?.name || 'Restaurant',
              order.order_number,
              inr(grandTotal),
              statusLine,
            ].map((t) => ({ type: 'text', text: String(t) })),
          }],
        },
      }),
    });
    data = await response.json().catch(() => ({}));
  } catch (err) {
    logger.error('WhatsApp bill send failed (network)', { orderId, error: err.message });
    return {
      ...base, configured: true, sent: false, channel: 'wa_me_fallback',
      message: 'WhatsApp send failed (network error). Use the wa.me link to send manually.',
    };
  }

  if (!response.ok) {
    const metaError = data.error?.message || `HTTP ${response.status}`;
    logger.error('WhatsApp bill send rejected by Meta', { orderId, status: response.status, metaError });
    return {
      ...base, configured: true, sent: false, channel: 'wa_me_fallback',
      message: `WhatsApp send was rejected by Meta (${metaError}). Use the wa.me link to send manually.`,
    };
  }

  logger.info('WhatsApp bill sent via Meta API', { orderId, template: cfg.template });
  return {
    ...base,
    configured: true,
    sent: true,
    channel: 'meta_whatsapp_api',
    message_id: data.messages?.[0]?.id || null,
    message: 'Bill sent on WhatsApp',
  };
}

module.exports = { sendWhatsAppBill, whatsappConfig, isConfigured, normalizePhone, billSummaryText };
