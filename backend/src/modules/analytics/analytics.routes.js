/**
 * @fileoverview Product analytics ingestion (Batch 2C).
 *
 * POST /api/analytics/events — authenticated batch ingestion from mobile/web
 * clients. Tenant scope (outlet/head-office/user) is stamped from the
 * caller's token server-side; any tenant fields in the payload are ignored.
 * Events persist to analytics_events (additive table).
 *
 * GET /api/analytics/events — recent events for the caller's outlet
 * (owner: own head office; super_admin: all), newest first, capped.
 *
 * @module modules/analytics/analytics.routes
 */

const express = require('express');
const Joi = require('joi');
const router = express.Router();
const { authenticate } = require('../../middleware/auth.middleware');
const { validate } = require('../../middleware/validate.middleware');
const { sendSuccess } = require('../../utils/response');
const { getDbClient } = require('../../config/database');

const MAX_BATCH = 50;
const MAX_PROPERTIES_BYTES = 4096;

const eventSchema = Joi.object({
  event: Joi.string().trim().pattern(/^[a-zA-Z0-9_.\-:]{1,100}$/).required(),
  properties: Joi.object().unknown(true).default({}),
  timestamp: Joi.date().iso().allow(null),
  sessionDuration: Joi.number().integer().min(0).max(86400).allow(null),
});

const ingestSchema = Joi.object({
  events: Joi.array().items(eventSchema).min(1).max(MAX_BATCH).required(),
});

router.post('/events', authenticate, validate(ingestSchema), async (req, res, next) => {
  try {
    const prisma = getDbClient();
    const rows = [];
    let dropped = 0;
    for (const e of req.body.events) {
      const properties = e.properties || {};
      if (Buffer.byteLength(JSON.stringify(properties), 'utf8') > MAX_PROPERTIES_BYTES) {
        dropped++;
        continue;
      }
      rows.push({
        outlet_id: req.user.outlet_id || null,
        head_office_id: req.user.head_office_id || null,
        user_id: req.user.id || null,
        event_name: e.event,
        properties,
        session_duration: e.sessionDuration ?? null,
        client_timestamp: e.timestamp ? new Date(e.timestamp) : null,
      });
    }
    if (rows.length) {
      await prisma.analyticsEvent.createMany({ data: rows });
    }
    sendSuccess(res, { accepted: rows.length, dropped }, 'Analytics events recorded');
  } catch (err) { next(err); }
});

router.get('/events', authenticate, async (req, res, next) => {
  try {
    const prisma = getDbClient();
    const where = { is_deleted: false };
    if (req.user.role === 'super_admin') {
      // platform-wide read
    } else if (req.user.role === 'owner' && req.user.head_office_id) {
      where.head_office_id = req.user.head_office_id;
    } else if (req.user.outlet_id) {
      where.outlet_id = req.user.outlet_id;
    } else {
      where.user_id = req.user.id;
    }
    if (req.query.event) where.event_name = String(req.query.event).slice(0, 100);
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const events = await prisma.analyticsEvent.findMany({
      where,
      orderBy: { created_at: 'desc' },
      take: limit,
      select: {
        id: true, outlet_id: true, event_name: true, properties: true,
        session_duration: true, client_timestamp: true, created_at: true,
      },
    });
    sendSuccess(res, { events, count: events.length }, 'Analytics events retrieved');
  } catch (err) { next(err); }
});

module.exports = router;
