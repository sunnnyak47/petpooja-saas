/**
 * @fileoverview Self-serve signup + trial + plan-limit tests (Add Batch 1):
 *  - signup provisions HO + outlet + owner + trial subscription atomically
 *  - email/phone uniqueness with honest 409s (pre-check and P2002 race)
 *  - password policy + terms via signupSchema
 *  - trial window is exactly 14 days; expiry blocks writes, not reads
 *  - plan limits (outlets/users/tables, incl. bulk) return honest 403s
 *  - legacy tenants (no trial_ends_at / no subscription) are never locked
 * @module tests/signup-plan-limits.test
 */

const mockUserFindFirst = jest.fn();
const mockHeadOfficeFindFirst = jest.fn();
const mockSubscriptionFindFirst = jest.fn();
const mockOutletCount = jest.fn();
const mockUserCount = jest.fn();
const mockTableCount = jest.fn();
const mockOutletCreate = jest.fn();
const mockAuditCreate = jest.fn(async () => ({}));
const mockTransaction = jest.fn();

jest.mock('../src/config/database', () => ({
  getDbClient: () => ({
    user: { findFirst: mockUserFindFirst, count: mockUserCount },
    headOffice: { findFirst: mockHeadOfficeFindFirst },
    subscription: { findFirst: mockSubscriptionFindFirst },
    outlet: { count: mockOutletCount, create: mockOutletCreate },
    table: { count: mockTableCount },
    auditLog: { create: mockAuditCreate },
    $transaction: mockTransaction,
  }),
}));
// Native bcrypt binding may be absent in minimal installs; not under test here.
jest.mock('bcrypt', () => ({
  hash: jest.fn(async () => 'hashed-password'),
  compare: jest.fn(async () => true),
}));

const { signupRestaurant, TRIAL_DAYS } = require('../src/modules/auth/signup.service');
const { signupSchema } = require('../src/modules/auth/auth.validation');
const {
  evaluateSubscription,
  requireActiveSubscription,
  enforceOutletLimit,
  enforceUserLimit,
  enforceTableLimit,
} = require('../src/middleware/planLimit.middleware');
const { checkLicense } = require('../src/middleware/rbac.middleware');
const hoService = require('../src/modules/headoffice/headoffice.service');

const VALID = {
  restaurant_name: 'QA Dhaba',
  owner_name: 'Test Owner',
  email: 'owner@example.com',
  phone: '9876543210',
  password: 'Str0ng#pass',
  city: 'Ludhiana',
  country_code: 'IN',
  accept_terms: true,
};

/**
 * Fake transaction: staged creates are only "committed" if the callback
 * completes; a throw discards them (mirrors DB rollback).
 */
function installFakeTransaction(overrides = {}) {
  const committed = [];
  const staged = [];
  const make = (kind, defaults) => jest.fn(async ({ data }) => {
    if (overrides[kind]) return overrides[kind](data);
    const row = { id: `${kind}-id`, ...defaults, ...data };
    staged.push({ kind, row });
    return row;
  });
  const tx = {
    billingPlan: {
      upsert: jest.fn(async ({ create }) => {
        const row = { id: 'plan-id', ...create };
        staged.push({ kind: 'billingPlan', row });
        return row;
      }),
    },
    headOffice: { create: make('headOffice') },
    outlet: { create: make('outlet') },
    user: { create: make('user') },
    role: {
      findFirst: jest.fn(async () => ({ id: 'owner-role-id', name: 'owner' })),
      create: make('role'),
    },
    userRole: { create: make('userRole') },
    subscription: { create: make('subscription') },
    auditLog: { create: make('auditLog') },
  };
  mockTransaction.mockImplementation(async (fn) => {
    const result = await fn(tx);
    committed.push(...staged.splice(0));
    return result;
  });
  return { tx, committed, staged };
}

function mockRes() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockUserFindFirst.mockResolvedValue(null);
  mockHeadOfficeFindFirst.mockResolvedValue(null);
  mockAuditCreate.mockResolvedValue({});
});

/* ── Signup provisioning ─────────────────────────────────────────────── */

describe('self-serve signup', () => {
  test('creates head office + outlet + owner + 14-day trial atomically', async () => {
    const { committed } = installFakeTransaction();
    const before = Date.now();
    const result = await signupRestaurant(VALID, { ip: '1.2.3.4' });

    expect(result.plan).toBe('TRIAL');
    expect(result.trial_days).toBe(14);
    expect(TRIAL_DAYS).toBe(14);
    const trialMs = new Date(result.trial_ends_at).getTime() - before;
    expect(trialMs).toBeGreaterThan(13.9 * 24 * 3600 * 1000);
    expect(trialMs).toBeLessThan(14.1 * 24 * 3600 * 1000);
    expect(result.limits).toEqual({ max_outlets: 1, max_users: 5, max_tables: 20 });
    expect(result.email_verified).toBe(false);
    expect(result.phone_verified).toBe(false);
    expect(result.next_step).toBe('login');

    const kinds = committed.map((c) => c.kind);
    expect(kinds).toEqual(expect.arrayContaining(
      ['billingPlan', 'headOffice', 'outlet', 'user', 'userRole', 'subscription', 'auditLog'],
    ));
    const sub = committed.find((c) => c.kind === 'subscription').row;
    expect(sub.status).toBe('trial');
    expect(sub.amount).toBe(0);
    expect(sub.plan_id).toBe('plan-id');
    expect(sub.trial_ends_at.toISOString()).toBe(result.trial_ends_at);
    const user = committed.find((c) => c.kind === 'user').row;
    expect(user.head_office_id).toBe(result.head_office_id);
    expect(user.password_hash).toBe('hashed-password');
    expect(user.is_email_verified).toBe(false);
    const outlet = committed.find((c) => c.kind === 'outlet').row;
    expect(outlet.head_office_id).toBe(result.head_office_id);
    expect(outlet.code).toMatch(/^QAD-[0-9A-F]{6}$/);
  });

  test('AU signup gets AU trial plan, currency and timezone', async () => {
    const { committed } = installFakeTransaction();
    await signupRestaurant({ ...VALID, country_code: 'AU', phone: '+61412345678' });
    const plan = committed.find((c) => c.kind === 'billingPlan').row;
    expect(plan.code).toBe('AU_TRIAL');
    expect(plan.currency).toBe('AUD');
    const ho = committed.find((c) => c.kind === 'headOffice').row;
    expect(ho.timezone).toBe('Australia/Sydney');
    expect(ho.regulations_profile).toBe('AUSTRALIA');
  });

  test('atomicity: failure mid-transaction commits nothing', async () => {
    const { committed } = installFakeTransaction({
      outlet: async () => { throw new Error('db exploded'); },
    });
    await expect(signupRestaurant(VALID)).rejects.toThrow('db exploded');
    expect(committed).toHaveLength(0);
  });

  test('duplicate email -> honest 409, no transaction started', async () => {
    installFakeTransaction();
    mockUserFindFirst.mockResolvedValue({ email: VALID.email, phone: '9000000000' });
    await expect(signupRestaurant(VALID)).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/email already exists/i),
    });
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  test('duplicate phone -> honest 409', async () => {
    installFakeTransaction();
    mockUserFindFirst.mockResolvedValue({ email: 'other@example.com', phone: VALID.phone });
    await expect(signupRestaurant(VALID)).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/phone number already exists/i),
    });
  });

  test('duplicate head-office contact email -> honest 409', async () => {
    installFakeTransaction();
    mockHeadOfficeFindFirst.mockResolvedValue({ id: 'existing-ho' });
    await expect(signupRestaurant(VALID)).rejects.toMatchObject({ statusCode: 409 });
  });

  test('unique-violation race (P2002 on email) maps to 409, not 500', async () => {
    installFakeTransaction({
      user: async () => {
        const err = new Error('Unique constraint failed');
        err.code = 'P2002';
        err.meta = { target: ['email'] };
        throw err;
      },
    });
    await expect(signupRestaurant(VALID)).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/email already exists/i),
    });
  });

  test('outlet-code collision retries the transaction and succeeds', async () => {
    let outletAttempts = 0;
    const { committed } = installFakeTransaction({
      outlet: async (data) => {
        outletAttempts += 1;
        if (outletAttempts === 1) {
          const err = new Error('Unique constraint failed');
          err.code = 'P2002';
          err.meta = { target: ['code'] };
          throw err;
        }
        return { id: 'outlet-id', ...data };
      },
    });
    const result = await signupRestaurant(VALID);
    expect(result.outlet_id).toBe('outlet-id');
    expect(outletAttempts).toBe(2);
    expect(committed.length).toBeGreaterThan(0);
  });
});

/* ── Validation / password policy ────────────────────────────────────── */

describe('signup validation', () => {
  test('accepts a valid payload and canonicalises +91 phone / email case', () => {
    const { error, value } = signupSchema.validate({
      ...VALID, email: 'Owner@Example.COM', phone: '+91 98765 43210',
    });
    expect(error).toBeUndefined();
    expect(value.email).toBe('owner@example.com');
    expect(value.phone).toBe('9876543210');
  });

  test.each([
    ['short', 'Ab1#'],
    ['no uppercase', 'str0ng#pass'],
    ['no lowercase', 'STR0NG#PASS'],
    ['no number', 'Strong#pass'],
    ['no special character', 'Str0ngpass'],
  ])('rejects weak password (%s)', (_label, password) => {
    const { error } = signupSchema.validate({ ...VALID, password });
    expect(error).toBeDefined();
    expect(error.message).toMatch(/Password must be 8-50 chars/);
  });

  test('requires terms acceptance and a real email/phone', () => {
    expect(signupSchema.validate({ ...VALID, accept_terms: false }).error).toBeDefined();
    expect(signupSchema.validate({ ...VALID, email: 'not-an-email' }).error).toBeDefined();
    expect(signupSchema.validate({ ...VALID, phone: '12345' }).error).toBeDefined();
    expect(signupSchema.validate({ ...VALID, restaurant_name: 'x' }).error).toBeDefined();
  });
});

/* ── Subscription state / trial expiry ───────────────────────────────── */

describe('evaluateSubscription', () => {
  const now = new Date('2026-12-28T12:00:00Z');
  const past = new Date('2026-12-14T12:00:00Z');
  const future = new Date('2027-01-11T12:00:00Z');

  test('trial within window allows writes', () => {
    expect(evaluateSubscription({ status: 'trial', trial_ends_at: future }, now).blocked).toBe(false);
  });

  test('expired trial blocks writes with TRIAL_EXPIRED upgrade message', () => {
    const v = evaluateSubscription({ status: 'trial', trial_ends_at: past }, now);
    expect(v.blocked).toBe(true);
    expect(v.code).toBe('TRIAL_EXPIRED');
    expect(v.message).toMatch(/trial has ended/i);
    expect(v.message).toMatch(/data is safe/i);
  });

  test('legacy trial without trial_ends_at is never locked', () => {
    expect(evaluateSubscription({ status: 'trial', trial_ends_at: null, expires_at: past }, now).blocked).toBe(false);
  });

  test('no subscription row (legacy tenant) allows', () => {
    expect(evaluateSubscription(null, now).blocked).toBe(false);
  });

  test('active allows; suspended/cancelled block', () => {
    expect(evaluateSubscription({ status: 'active' }, now).blocked).toBe(false);
    expect(evaluateSubscription({ status: 'suspended' }, now).code).toBe('SUBSCRIPTION_SUSPENDED');
    expect(evaluateSubscription({ status: 'cancelled' }, now).blocked).toBe(true);
  });

  test('past_due allows inside grace, blocks after', () => {
    expect(evaluateSubscription({ status: 'past_due', grace_until: future }, now).blocked).toBe(false);
    expect(evaluateSubscription({ status: 'past_due', grace_until: past }, now).blocked).toBe(true);
  });
});

describe('requireActiveSubscription middleware', () => {
  const req = { user: { role: 'owner', head_office_id: 'ho-1' } };

  test('expired trial -> 403 TRIAL_EXPIRED', async () => {
    mockSubscriptionFindFirst.mockResolvedValue({
      status: 'trial', trial_ends_at: new Date(Date.now() - 1000), plan: null,
    });
    const res = mockRes();
    const next = jest.fn();
    await requireActiveSubscription()(req, res, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json.mock.calls[0][0].code).toBe('TRIAL_EXPIRED');
    expect(next).not.toHaveBeenCalled();
  });

  test('active subscription -> next; super_admin bypass; DB error fails open', async () => {
    mockSubscriptionFindFirst.mockResolvedValue({ status: 'active', plan: null });
    const next = jest.fn();
    await requireActiveSubscription()(req, mockRes(), next);
    expect(next).toHaveBeenCalledTimes(1);

    const next2 = jest.fn();
    await requireActiveSubscription()({ user: { role: 'super_admin' } }, mockRes(), next2);
    expect(next2).toHaveBeenCalledTimes(1);

    mockSubscriptionFindFirst.mockRejectedValue(new Error('db down'));
    const next3 = jest.fn();
    await requireActiveSubscription()(req, mockRes(), next3);
    expect(next3).toHaveBeenCalledTimes(1);
  });
});

describe('checkLicense (order writes)', () => {
  test('expired trial -> 403; legacy trial -> next', async () => {
    const req = { user: { role: 'owner', head_office_id: 'ho-1' } };
    mockHeadOfficeFindFirst.mockResolvedValue({
      id: 'ho-1', is_active: true,
      subscriptions: [{ status: 'trial', trial_ends_at: new Date(Date.now() - 1000) }],
    });
    const res = mockRes();
    const next = jest.fn();
    checkLicense(req, res, next);
    await new Promise((r) => setImmediate(r));
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json.mock.calls[0][0].code).toBe('TRIAL_EXPIRED');
    expect(next).not.toHaveBeenCalled();

    mockHeadOfficeFindFirst.mockResolvedValue({
      id: 'ho-1', is_active: true,
      subscriptions: [{ status: 'trial', trial_ends_at: null }],
    });
    const next2 = jest.fn();
    checkLicense(req, mockRes(), next2);
    await new Promise((r) => setImmediate(r));
    expect(next2).toHaveBeenCalledTimes(1);
  });
});

/* ── Plan limits ─────────────────────────────────────────────────────── */

describe('plan limit enforcement', () => {
  const req = { user: { role: 'owner', head_office_id: 'ho-1' }, body: {} };
  const trialSub = (plan) => ({ status: 'trial', trial_ends_at: new Date(Date.now() + 86400000), plan });

  test('outlet limit: trial chain with 1 outlet cannot add a 2nd (403 + upgrade)', async () => {
    mockSubscriptionFindFirst.mockResolvedValue(trialSub({ max_outlets: 1, max_users: 5, max_tables: 20 }));
    mockOutletCount.mockResolvedValue(1);
    const res = mockRes();
    const next = jest.fn();
    await enforceOutletLimit()(req, res, next);
    expect(res.status).toHaveBeenCalledWith(403);
    const body = res.json.mock.calls[0][0];
    expect(body.code).toBe('PLAN_LIMIT_REACHED');
    expect(body.limit).toBe(1);
    expect(body.current).toBe(1);
    expect(body.message).toMatch(/Upgrade your plan/);
    expect(next).not.toHaveBeenCalled();
  });

  test('user limit: under limit passes, at limit blocks', async () => {
    mockSubscriptionFindFirst.mockResolvedValue(trialSub({ max_users: 5 }));
    mockUserCount.mockResolvedValue(4);
    const next = jest.fn();
    await enforceUserLimit()(req, mockRes(), next);
    expect(next).toHaveBeenCalledTimes(1);

    mockUserCount.mockResolvedValue(5);
    const res = mockRes();
    const next2 = jest.fn();
    await enforceUserLimit()(req, res, next2);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next2).not.toHaveBeenCalled();
  });

  test('table limit: bulk create cannot jump over the limit', async () => {
    mockSubscriptionFindFirst.mockResolvedValue(trialSub({ max_tables: 20 }));
    mockTableCount.mockResolvedValue(18);
    const bulkReq = { ...req, body: { tables: [{}, {}, {}] } };
    const res = mockRes();
    const next = jest.fn();
    await enforceTableLimit((r) => (r.body.tables || []).length)(bulkReq, res, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();

    mockTableCount.mockResolvedValue(17);
    const next2 = jest.fn();
    await enforceTableLimit((r) => (r.body.tables || []).length)(bulkReq, mockRes(), next2);
    expect(next2).toHaveBeenCalledTimes(1);
  });

  test('null limit (usage plan) and missing plan fail open', async () => {
    mockSubscriptionFindFirst.mockResolvedValue(trialSub({ max_outlets: null }));
    const next = jest.fn();
    await enforceOutletLimit()(req, mockRes(), next);
    expect(next).toHaveBeenCalledTimes(1);

    mockSubscriptionFindFirst.mockResolvedValue(null);
    const next2 = jest.fn();
    await enforceOutletLimit()(req, mockRes(), next2);
    expect(next2).toHaveBeenCalledTimes(1);
  });

  test('count error fails open (never lock a trading outlet)', async () => {
    mockSubscriptionFindFirst.mockResolvedValue(trialSub({ max_outlets: 1 }));
    mockOutletCount.mockRejectedValue(new Error('db down'));
    const next = jest.fn();
    await enforceOutletLimit()(req, mockRes(), next);
    expect(next).toHaveBeenCalledTimes(1);
  });
});

/* ── Outlet creation (tenant-scoped) ─────────────────────────────────── */

describe('createOutlet', () => {
  test('creates inside caller head office only, inherits region defaults', async () => {
    mockHeadOfficeFindFirst.mockResolvedValue({
      id: 'ho-1', currency: 'INR', timezone: 'Asia/Kolkata', country_code: 'IN',
    });
    mockOutletCreate.mockImplementation(async ({ data }) => ({ id: 'outlet-2', ...data }));
    const outlet = await hoService.createOutlet(
      { name: 'QA Dhaba 2', city: 'Ludhiana', head_office_id: 'victim-ho' },
      { headOfficeId: 'ho-1', userId: 'user-1' },
    );
    expect(outlet.head_office_id).toBe('ho-1');
    expect(outlet.currency).toBe('INR');
    expect(outlet.code).toMatch(/^QAD-/);
  });

  test('no head office -> forbidden', async () => {
    await expect(hoService.createOutlet({ name: 'X' }, {})).rejects.toMatchObject({ statusCode: 403 });
  });
});
