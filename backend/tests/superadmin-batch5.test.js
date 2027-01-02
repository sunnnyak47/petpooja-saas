/**
 * Batch 5 SuperAdmin finalisation: honest stats, tenant filters, reason-gated
 * suspend/impersonation, feature-flag validation, plan delete guard.
 */
const fs = require('fs');
const path = require('path');

const chain = {
  id: '11111111-1111-1111-1111-111111111111', name: 'QA Dhaba', plan: 'PRO',
  is_active: true, region: 'IN', contact_email: 'owner@qa.test', metadata: {},
  _count: { outlets: 1, users: 2 }, users: [{ id: 'u1', full_name: 'Owner', email: 'owner@qa.test' }],
  subscriptions: [{ id: 's1', plan_name: 'PRO', status: 'past_due', expires_at: new Date(Date.now() + 864e5) }],
};
const audits = [];
let settings = { allow_impersonation: true };
const mockPrisma = {
  headOffice: {
    findMany: async ({ where }) => { mockPrisma._where = where; return [chain]; },
    count: async () => 1,
    findUnique: async () => ({ ...chain, outlets: [], users: [], subscriptions: chain.subscriptions }),
    update: async ({ data }) => ({ ...chain, ...data }),
  },
  user: {
    findFirst: async () => ({ id: 'u1', email: 'owner@qa.test', full_name: 'Owner', head_office_id: chain.id, password_hash: 'x', head_office: { name: chain.name } }),
    count: async () => 1,
  },
  auditLog: { create: async ({ data }) => { audits.push(data); return data; }, findMany: async () => [] },
  systemConfig: {
    findUnique: async ({ where }) => where.key === 'platform_settings'
      ? { key: where.key, value: JSON.stringify(settings) } : null,
    upsert: async () => ({}),
  },
  subscription: {
    findFirst: async () => chain.subscriptions[0],
    update: async ({ data }) => ({ ...chain.subscriptions[0], ...data }),
    count: async () => 2,
  },
  billingPlan: {
    findFirst: async () => ({ id: 'p1', code: 'pro_in' }),
    update: async ({ data }) => ({ id: 'p1', ...data }),
  },
  order: { count: async () => 0, aggregate: async () => ({ _sum: {} }) },
  subscriptionInvoice: { findMany: async () => [] },
  billingUsageEvent: { aggregate: async () => ({ _count: { _all: 0 }, _sum: {} }) },
};
jest.mock('../src/config/database', () => ({ getDbClient: () => mockPrisma }));

const svc = require('../src/modules/superadmin/superadmin.service');
const v = require('../src/modules/superadmin/superadmin.validation');
const billingApi = require('../src/modules/headoffice/billing.api.service');

describe('batch5 superadmin', () => {
  test('no mock stats fallback anywhere in superadmin backend', () => {
    const dir = path.join(__dirname, '../src/modules/superadmin');
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
    for (const f of walk(dir)) expect(fs.readFileSync(f, 'utf8')).not.toMatch(/MOCK_STATS/);
  });

  test('standalone superadmin-frontend duplicate is gone', () => {
    expect(fs.existsSync(path.join(__dirname, '../../superadmin-frontend'))).toBe(false);
  });

  test('listChains dunning filter + billing_state derivation', async () => {
    const r = await svc.listChains({ status: 'dunning', search: 'qa' });
    expect(mockPrisma._where.subscriptions.some.status.in).toContain('past_due');
    expect(mockPrisma._where.OR).toBeTruthy();
    expect(r.chains[0].billing_state).toBe('dunning');
    expect(r.chains[0].outlets_count).toBe(1);
  });

  test('suspend requires reason; impersonate requires reason', () => {
    expect(v.toggleStatusSchema.validate({ action: 'suspend' }).error).toBeTruthy();
    expect(v.toggleStatusSchema.validate({ action: 'suspend', reason: 'non-payment' }).error).toBeFalsy();
    expect(v.toggleStatusSchema.validate({ action: 'activate' }).error).toBeFalsy();
    expect(v.impersonateSchema.validate({ head_office_id: chain.id }).error).toBeTruthy();
    expect(v.impersonateSchema.validate({ head_office_id: chain.id, reason: 'ticket 1' }).error).toBeFalsy();
  });

  test('impersonate: reason audited, 15-min expiry, no password leak', async () => {
    const r = await svc.impersonate(chain.id, 'admin1', 'admin@platform.test', 'support ticket 42');
    expect(r.expires_in_mins).toBe(15);
    expect(r.user.password_hash).toBeUndefined();
    expect(audits.some((a) => a.action === 'SUPERADMIN_IMPERSONATION' && a.new_values.reason === 'support ticket 42')).toBe(true);
    const payload = JSON.parse(Buffer.from(r.token.split('.')[1], 'base64url').toString());
    expect(payload.impersonated).toBe(true);
    expect(payload.exp - payload.iat).toBeLessThanOrEqual(15 * 60 + 2);
  });

  test('impersonate blocked when platform setting disables it', async () => {
    settings = { allow_impersonation: false };
    await expect(svc.impersonate(chain.id, 'a', 'a@b.test', 'why')).rejects.toThrow(/disabled/);
    settings = { allow_impersonation: true };
  });

  test('feature flags: unknown key and non-boolean rejected', async () => {
    await expect(svc.updateChainFeatures(chain.id, { features: { nope: true } })).rejects.toThrow(/Unknown feature/);
    expect(v.updateFeaturesSchema.validate({ features: { pos: 'yes' } }).error).toBeTruthy();
  });

  test('plan delete refused while subscriptions use it', async () => {
    await expect(billingApi.deletePlan('p1')).rejects.toThrow(/in use/);
  });
});
