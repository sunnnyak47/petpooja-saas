/**
 * @fileoverview Batch 2C cleanup: Baileys removal, Google Reviews honesty,
 * analytics ingestion, public-config unification.
 * @module tests/cleanup-b2c.test
 */

const express = require('express');
const request = require('supertest');

const mockDb = {
  systemConfigRows: [],
  analyticsRows: [],
  integrations: {},
};
const mockPrisma = {
  systemConfig: {
    findMany: async ({ where }) => mockDb.systemConfigRows
      .filter((r) => where.key.in.includes(r.key)),
    findUnique: async ({ where }) => mockDb.systemConfigRows.find((r) => r.key === where.key) || null,
    upsert: async ({ where, update, create }) => {
      const ex = mockDb.systemConfigRows.find((r) => r.key === where.key);
      if (ex) Object.assign(ex, update);
      else mockDb.systemConfigRows.push({ ...create });
      return ex || create;
    },
  },
  analyticsEvent: {
    createMany: async ({ data }) => { mockDb.analyticsRows.push(...data); return { count: data.length }; },
    findMany: async ({ where }) => mockDb.analyticsRows
      .filter((r) => !where.outlet_id || r.outlet_id === where.outlet_id)
      .map((r, i) => ({ id: `e${i}`, created_at: new Date(), ...r })),
  },
  outletSetting: {
    findUnique: async ({ where }) => {
      const key = where.outlet_id_setting_key.setting_key;
      const row = mockDb.integrations[key];
      return row ? { setting_value: JSON.stringify(row) } : null;
    },
    findFirst: async ({ where }) => {
      const key = where.setting_key;
      const row = mockDb.integrations[key];
      return row ? { setting_value: JSON.stringify(row) } : null;
    },
    upsert: async ({ where, create, update }) => {
      const key = where.outlet_id_setting_key.setting_key;
      const value = JSON.parse((mockDb.integrations[key] ? update : create).setting_value);
      mockDb.integrations[key] = value;
      return {};
    },
  },
};

jest.mock('../src/config/database', () => ({ getDbClient: () => mockPrisma }));
jest.mock('../src/middleware/auth.middleware', () => ({
  authenticate: (req, res, next) => {
    req.user = { id: 'user-1', role: 'manager', outlet_id: 'outlet-1', head_office_id: 'ho-1' };
    next();
  },
  isSuperAdmin: (req, res, next) => next(),
  requirePlatformPermission: () => (req, res, next) => next(),
}));
jest.mock('../src/middleware/rbac.middleware', () => ({
  enforceOutletScope: (req, res, next) => next(),
  hasPermission: () => (req, res, next) => next(),
  hasRole: () => (req, res, next) => next(),
}));
jest.mock('../src/modules/inventory/procurement.service', () => ({
  sendPOWhatsApp: jest.fn(async () => ({
    status: 'link_generated', sent: false, configured: false,
    waLink: 'https://wa.me/919999999999?text=PO', waMessageId: null,
  })),
}));
jest.mock('../src/modules/integrations/accounting/xero.service', () => ({}));
jest.mock('../src/modules/integrations/accounting/myob.service', () => ({}));

function appWith(path, router) {
  const app = express();
  app.use(express.json());
  app.use(path, router);
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ success: false, message: err.message }));
  return app;
}

beforeEach(() => {
  mockDb.systemConfigRows = [];
  mockDb.analyticsRows = [];
  mockDb.integrations = {};
  delete process.env.WHATSAPP_META_TOKEN;
  delete process.env.WHATSAPP_PHONE_NUMBER_ID;
});

describe('WhatsApp Baileys removal', () => {
  const app = appWith('/api/whatsapp', require('../src/modules/integrations/whatsapp.routes'));

  test('status is honest not-configured, no QR/connected claim', async () => {
    const res = await request(app).get('/api/whatsapp/status');
    expect(res.status).toBe(200);
    expect(res.body.data.connected).toBe(false);
    expect(res.body.data.configured).toBe(false);
    expect(res.body.data.channel).toBe('wa_me_fallback');
    expect(res.body.data.qr_base64).toBeUndefined();
  });

  test('connect/disconnect are 410 Gone', async () => {
    expect((await request(app).post('/api/whatsapp/connect')).status).toBe(410);
    expect((await request(app).post('/api/whatsapp/disconnect')).status).toBe(410);
  });

  test('send-po returns wa.me link, never fake-sent', async () => {
    const res = await request(app).post('/api/whatsapp/send-po')
      .send({ po_id: 'po-1', phone: '9999999999' });
    expect(res.status).toBe(200);
    expect(res.body.data.sent).toBe(false);
    expect(res.body.data.wa_link).toContain('wa.me');
  });
});

describe('Google Reviews honesty', () => {
  const app = appWith('/api/integrations/au', require('../src/modules/integrations/au-integrations.routes'));

  test('reviews are empty + not configured (no fabricated reviews)', async () => {
    const res = await request(app).get('/api/integrations/au/google-reviews/reviews');
    expect(res.status).toBe(200);
    expect(res.body.data.reviews).toEqual([]);
    expect(res.body.data.configured).toBe(false);
    expect(res.body.data.avg_rating).toBeNull();
  });

  test('reply is refused 501, never fake-posted', async () => {
    const res = await request(app).post('/api/integrations/au/google-reviews/reply')
      .send({ review_id: 'r1', reply_text: 'thanks' });
    expect(res.status).toBe(501);
    expect(res.body.message).toMatch(/not posted/i);
  });

  test('connect saves config without claiming a live connection', async () => {
    const res = await request(app).post('/api/integrations/au/google-reviews/connect')
      .send({ outlet_id: '11111111-1111-4111-8111-111111111111', api_key: 'secret-key', place_id: 'place-1', business_name: 'Cafe' });
    expect(res.status).toBe(200);
    expect(res.body.data.connected).toBe(false);
    expect(res.body.data.config_saved).toBe(true);
    // api key not persisted anywhere in the stored integration blob
    expect(JSON.stringify(mockDb.integrations)).not.toContain('secret-key');
  });
});

describe('analytics ingestion', () => {
  const app = appWith('/api/analytics', require('../src/modules/analytics/analytics.routes'));

  test('events persist tenant-stamped from token, payload tenant ignored', async () => {
    const res = await request(app).post('/api/analytics/events').send({
      events: [
        { event: 'screen_view', properties: { screen: 'Home', outlet_id: 'evil' }, sessionDuration: 12 },
        { event: 'user_action', properties: { action: 'tap' } },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body.data.accepted).toBe(2);
    expect(mockDb.analyticsRows).toHaveLength(2);
    expect(mockDb.analyticsRows[0].outlet_id).toBe('outlet-1');
    expect(mockDb.analyticsRows[0].head_office_id).toBe('ho-1');
    expect(mockDb.analyticsRows[0].user_id).toBe('user-1');
  });

  test('oversized properties dropped, batch cap enforced', async () => {
    const res = await request(app).post('/api/analytics/events').send({
      events: [{ event: 'big', properties: { blob: 'x'.repeat(5000) } }],
    });
    expect(res.body.data).toEqual({ accepted: 0, dropped: 1 });

    const tooMany = await request(app).post('/api/analytics/events').send({
      events: Array.from({ length: 51 }, () => ({ event: 'e' })),
    });
    expect(tooMany.status).toBe(400);
  });
});

describe('public-config unification', () => {
  const superadminService = require('../src/modules/superadmin/superadmin.service');

  test('platform_settings edits flow to public config + write-through keys', async () => {
    await superadminService.savePlatformSettings({
      platform_name: 'MSRM Test', support_email: 'help@example.com',
    });
    const pub = await superadminService.getPublicSystemConfig();
    expect(pub.platform_name).toBe('MSRM Test');
    expect(pub.support_email).toBe('help@example.com');
    const branding = await superadminService.getBranding();
    expect(branding.platform_name).toBe('MSRM Test');
    expect(branding.support_email).toBe('help@example.com');
  });

  test('defaults are honest (no invented support contact)', async () => {
    const pub = await superadminService.getPublicSystemConfig();
    expect(pub.platform_name).toBe('MSRM');
    expect(pub.support_email).toBe('');
    expect(pub.support_whatsapp).toBe('');
  });
});
