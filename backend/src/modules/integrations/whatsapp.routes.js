/**
 * @fileoverview WhatsApp PO sending — official Meta Cloud API when
 * configured, otherwise an honest wa.me link for manual sending.
 *
 * The legacy unofficial Baileys/WhatsApp-Web path (QR-linked personal
 * number, credentials in wa-auth/) was REMOVED in Batch 2C: it violated
 * WhatsApp ToS, risked number bans, and used a single global number for
 * every tenant. There is no QR connect flow anymore.
 *
 * Endpoints (kept for client compatibility):
 *   GET  /api/whatsapp/status      → {configured, channel, message}
 *   POST /api/whatsapp/connect     → 410 Gone (removed)
 *   POST /api/whatsapp/disconnect  → 410 Gone (removed)
 *   POST /api/whatsapp/send-po     → Meta send or wa.me link (never fake-sent)
 *
 * @module modules/integrations/whatsapp.routes
 */

const express = require('express');
const router = express.Router();
const { authenticate } = require('../../middleware/auth.middleware');
const { enforceOutletScope } = require('../../middleware/rbac.middleware');
const { sendSuccess } = require('../../utils/response');
const logger = require('../../config/logger');
const { isConfigured } = require('./whatsapp-bill.service');
const procurementService = require('../inventory/procurement.service');

const REMOVED_MESSAGE =
  'WhatsApp QR linking (unofficial WhatsApp Web) has been removed. ' +
  'POs are sent via the official WhatsApp Business API when configured, ' +
  'or via a wa.me link you tap to send manually.';

router.get('/status', authenticate, enforceOutletScope, async (req, res) => {
  const configured = isConfigured();
  sendSuccess(res, {
    connected: false,
    configured,
    channel: configured ? 'meta_whatsapp_api' : 'wa_me_fallback',
    message: configured
      ? 'WhatsApp Business API is configured on this server.'
      : 'WhatsApp Business API is not configured (WHATSAPP_META_TOKEN / WHATSAPP_PHONE_NUMBER_ID). PO sends return a wa.me link to send manually.',
  }, 'WhatsApp status');
});

router.post('/connect', authenticate, enforceOutletScope, async (req, res) => {
  res.status(410).json({ success: false, message: REMOVED_MESSAGE });
});

router.post('/disconnect', authenticate, enforceOutletScope, async (req, res) => {
  res.status(410).json({ success: false, message: REMOVED_MESSAGE });
});

/**
 * Body: { po_id: string, phone: string }
 * Delegates to the procurement PO sender: Meta document message when
 * configured, otherwise {status:'link_generated', waLink} — sent is only
 * claimed when Meta accepted the message.
 */
router.post('/send-po', authenticate, enforceOutletScope, async (req, res, next) => {
  try {
    const { po_id, phone } = req.body || {};
    if (!po_id) return res.status(400).json({ success: false, message: 'po_id is required' });
    if (!phone) return res.status(400).json({ success: false, message: 'phone is required' });

    const outletId = req.user?.outlet_id;
    const result = await procurementService.sendPOWhatsApp(po_id, outletId, phone);
    logger.info('WhatsApp PO send attempted', { po_id, status: result.status });
    sendSuccess(res, {
      po_id,
      status: result.status,
      sent: result.status === 'sent',
      configured: isConfigured(),
      wa_link: result.waLink || null,
      message_id: result.waMessageId || null,
    }, result.status === 'sent'
      ? 'Purchase order sent via WhatsApp Business API'
      : 'WhatsApp is not configured — open the wa.me link to send the PO manually');
  } catch (err) {
    next(err);
  }
});

module.exports = router;
