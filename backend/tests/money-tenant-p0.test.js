/**
 * @fileoverview Money-path + tenant-isolation P0 regression tests
 * (28 Dec 2026 audit, Batch 1):
 *  - M-P0-3 Razorpay amount binding + manual-tender method guard
 *  - M-P0-2 offline sync cross-tenant merge + ₹0 paid rejection
 *  - T-P0-3 owner cross-chain outlet rejection (enforceOutletScope)
 *  - T-P0-5 refreshed tokens carry head_office_id
 *  - T-P0-1 logout revocation works on the in-process Redis fallback
 * @module tests/money-tenant-p0.test
 */

process.env.RAZORPAY_KEY_ID = 'rzp_test_dummy';
process.env.RAZORPAY_KEY_SECRET = 'dummy_secret_for_tests';
delete process.env.REDIS_URL;

const jwt = require('jsonwebtoken');

const mockOrderFindFirst = jest.fn();
const mockOrderFindUnique = jest.fn();
const mockPaymentAggregate = jest.fn();
const mockOutletFindFirst = jest.fn();
const mockOutletFindUnique = jest.fn();
const mockUserFindFirst = jest.fn();
const mockAuditCreate = jest.fn(async () => ({}));
const mockMenuItemFindMany = jest.fn(async () => []);
const mockOrderItemFindMany = jest.fn(async () => []);
const mockTransaction = jest.fn();

jest.mock('../src/config/database', () => ({
  getDbClient: () => ({
    order: { findFirst: mockOrderFindFirst, findUnique: mockOrderFindUnique },
    payment: { aggregate: mockPaymentAggregate },
    outlet: { findFirst: mockOutletFindFirst, findUnique: mockOutletFindUnique },
    user: { findFirst: mockUserFindFirst },
    auditLog: { create: mockAuditCreate },
    menuItem: { findMany: mockMenuItemFindMany },
    orderItem: { findMany: mockOrderItemFindMany },
    customer: {
      findUnique: jest.fn(async () => null),
      upsert: jest.fn(async ({ create }) => ({ id: 'cust-1', ...create })),
    },
    headOffice: { findUnique: jest.fn(async () => ({ is_active: true })) },
    $transaction: mockTransaction,
  }),
}));
jest.mock('../src/socket/index', () => ({ getIO: () => null }));
// Native bcrypt binding may be absent in minimal installs; not under test here.
jest.mock('bcrypt', () => ({
  hash: jest.fn(async () => 'hashed'),
  compare: jest.fn(async () => true),
}));

const paymentService = require('../src/modules/integrations/payment.service');
const orderService = require('../src/modules/orders/order.service');
const authService = require('../src/modules/auth/auth.service');
const { enforceOutletScope } = require('../src/middleware/rbac.middleware');
const { getRedisClient, createInProcessRedis } = require('../src/config/redis');
const appConfig = require('../src/config/app');

const OUTLET_A = '11111111-1111-4111-8111-111111111111';
const OUTLET_B = '99999999-9999-4999-8999-999999999999';
const HO_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const HO_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ORDER_ID = '44444444-4444-4444-8444-444444444441';
const ITEM_ID = '22222222-2222-4222-8222-222222222222';

beforeEach(() => {
  jest.clearAllMocks();
  mockMenuItemFindMany.mockResolvedValue([]);
  mockOrderItemFindMany.mockResolvedValue([]);
  mockAuditCreate.mockResolvedValue({});
});

/* ── M-P0-3: Razorpay binding ─────────────────────────────────────────── */

describe('Razorpay amount binding', () => {
  function dbOrder(overrides = {}) {
    return {
      id: ORDER_ID, outlet_id: OUTLET_A, status: 'billed', is_paid: false,
      grand_total: 1000, outlet: { head_office_id: HO_A }, ...overrides,
    };
  }

  test('create-order amount is derived from the DB order, client mismatch rejected', async () => {
    mockOrderFindFirst.mockResolvedValue(dbOrder());
    mockPaymentAggregate.mockResolvedValue({ _sum: { amount: 0 } });
    await expect(paymentService.createRazorpayOrderForOrder({
      orderId: ORDER_ID, clientAmount: 1, caller: { role: 'cashier', outlet_id: OUTLET_A },
    })).rejects.toThrow(/does not match amount owed 1000/);
  });

  test('create-order charges grand_total minus successful tenders', async () => {
    mockOrderFindFirst.mockResolvedValue(dbOrder());
    mockPaymentAggregate.mockResolvedValue({ _sum: { amount: 250 } });
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        id: 'order_rzp_1', amount: 75000, currency: 'INR',
        receipt: ORDER_ID, status: 'created',
      }),
    });
    const result = await paymentService.createRazorpayOrderForOrder({
      orderId: ORDER_ID, clientAmount: 750, caller: { role: 'cashier', outlet_id: OUTLET_A },
    });
    expect(result.amount).toBe(75000);
    const sentBody = JSON.parse(fetchSpy.mock.calls[0][1].body);
    expect(sentBody.amount).toBe(75000);
    expect(sentBody.notes.order_id).toBe(ORDER_ID);
    fetchSpy.mockRestore();
  });

  test('create-order for another outlet\'s order is 404 (Batch 3A)', async () => {
    mockOrderFindFirst.mockResolvedValue(dbOrder());
    mockPaymentAggregate.mockResolvedValue({ _sum: { amount: 0 } });
    await expect(paymentService.createRazorpayOrderForOrder({
      orderId: ORDER_ID, clientAmount: 1000, caller: { role: 'cashier', outlet_id: OUTLET_B },
    })).rejects.toMatchObject({ statusCode: 404 });
  });

  test('missing Razorpay keys -> explicit 503, never a mock success id', async () => {
    const savedId = process.env.RAZORPAY_KEY_ID;
    const savedSecret = process.env.RAZORPAY_KEY_SECRET;
    delete process.env.RAZORPAY_KEY_ID;
    delete process.env.RAZORPAY_KEY_SECRET;
    try {
      await expect(paymentService.createRazorpayOrder(100, ORDER_ID))
        .rejects.toMatchObject({ statusCode: 503 });
      await expect(paymentService.initiateRazorpayRefund('pay_x', 100, 'test'))
        .rejects.toMatchObject({ statusCode: 503 });
    } finally {
      process.env.RAZORPAY_KEY_ID = savedId;
      process.env.RAZORPAY_KEY_SECRET = savedSecret;
    }
  });

  test('verifyGatewayPaymentForOrder binds captured amount/currency/order (mock gateway fetch)', async () => {
    const fetchImpl = async () => ({
      ok: true,
      json: async () => ({
        id: 'pay_123', order_id: 'order_rzp_1', status: 'captured',
        amount: 100000, currency: 'INR', method: 'upi',
        notes: { order_id: ORDER_ID },
      }),
    });
    const payment = await paymentService.verifyGatewayPaymentForOrder({
      razorpayPaymentId: 'pay_123', razorpayOrderId: 'order_rzp_1',
      orderId: ORDER_ID, expectedAmount: 1000, fetchImpl,
    });
    expect(payment.id).toBe('pay_123');

    // ₹1 captured against a ₹1,000 bill must not settle it.
    const cheapFetch = async () => ({
      ok: true,
      json: async () => ({
        id: 'pay_124', order_id: 'order_rzp_1', status: 'captured',
        amount: 100, currency: 'INR', method: 'upi',
        notes: { order_id: ORDER_ID },
      }),
    });
    await expect(paymentService.verifyGatewayPaymentForOrder({
      razorpayPaymentId: 'pay_124', orderId: ORDER_ID, expectedAmount: 1000,
      fetchImpl: cheapFetch,
    })).rejects.toThrow(/does not match amount owed/);

    // Authorized (not captured) must not settle.
    const authorizedFetch = async () => ({
      ok: true,
      json: async () => ({
        id: 'pay_125', order_id: 'order_rzp_1', status: 'authorized',
        amount: 100000, currency: 'INR', notes: { order_id: ORDER_ID },
      }),
    });
    await expect(paymentService.verifyGatewayPaymentForOrder({
      razorpayPaymentId: 'pay_125', orderId: ORDER_ID, expectedAmount: 1000,
      fetchImpl: authorizedFetch,
    })).rejects.toThrow(/not captured/);

    // Payment bound to a different order must not settle this one.
    await expect(paymentService.verifyGatewayPaymentForOrder({
      razorpayPaymentId: 'pay_123', orderId: OUTLET_B, expectedAmount: 1000, fetchImpl,
    })).rejects.toThrow(/not bound to this order/);
  });

  test('manual-tender method guard semantics', () => {
    const classify = paymentService.classifyManualPayment;
    expect(() => classify({ method: 'online_prepaid' })).toThrow(/cannot be recorded manually/);
    expect(() => classify({ method: 'wallet' })).toThrow(/cannot be recorded manually/);
    expect(() => classify({ method: 'loyalty_points', loyaltyPointsRedeem: 0 }))
      .toThrow(/requires loyalty_points_redeem/);
    // POS manual UPI-QR button maps to upi_razorpay with no gateway id.
    expect(classify({ method: 'upi_razorpay' })).toEqual({ method: 'upi', gateway: false, due: false });
    // Card machine recording stays manual; with a gateway id it must verify.
    expect(classify({ method: 'card' })).toEqual({ method: 'card', gateway: false, due: false });
    expect(classify({ method: 'card', razorpayPaymentId: 'pay_1' }).gateway).toBe(true);
    expect(classify({ method: 'cash' }).method).toBe('cash');
    expect(classify({ method: 'due' }).due).toBe(true);
  });
});

/* ── M-P0-2: offline sync guards ──────────────────────────────────────── */

describe('offline sync guards', () => {
  function offlineOrder(overrides = {}) {
    return {
      id: ORDER_ID, outlet_id: OUTLET_A, order_type: 'dine_in', source: 'pos',
      status: 'confirmed', subtotal: 100, tax_amount: 5, cgst_amount: 2.5,
      sgst_amount: 2.5, discount_amount: 0, total_amount: 105,
      created_at: new Date(Date.now() - 3600 * 1000).toISOString(),
      items: [{ menu_item_id: ITEM_ID, item_name: 'Paneer Tikka', quantity: 2, unit_price: 50, total_price: 100 }],
      ...overrides,
    };
  }
  const caller = { id: 'user-1', role: 'cashier', outlet_id: OUTLET_A, head_office_id: HO_A };

  test('cross-tenant merge is rejected and mutates nothing', async () => {
    mockOutletFindFirst.mockResolvedValue({ id: OUTLET_A, code: 'AAA', head_office_id: HO_A });
    mockOrderFindUnique.mockResolvedValue({
      id: ORDER_ID, order_number: 'BBB-0001', status: 'confirmed',
      is_paid: false, grand_total: 105, outlet_id: OUTLET_B, table_id: null, notes: null,
    });
    const results = await orderService.syncOfflineOrders(
      [offlineOrder({ status: 'paid', payment_method: 'cash' })], caller
    );
    expect(results[0].status).toBe('failed');
    expect(results[0].error).toMatch(/different outlet/);
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  test('paid ₹0 order with positive subtotal is rejected', async () => {
    mockOutletFindFirst.mockResolvedValue({ id: OUTLET_A, code: 'AAA', head_office_id: HO_A });
    mockOrderFindUnique.mockResolvedValue(null);
    const results = await orderService.syncOfflineOrders(
      [offlineOrder({
        status: 'paid', payment_method: 'cash',
        discount_amount: 100, tax_amount: 0, cgst_amount: 0, sgst_amount: 0,
        total_amount: 0,
      })], caller
    );
    expect(results[0].status).toBe('failed');
    expect(results[0].error).toMatch(/cannot be zero/);
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  test('totals that do not reconcile are rejected', async () => {
    mockOutletFindFirst.mockResolvedValue({ id: OUTLET_A, code: 'AAA', head_office_id: HO_A });
    mockOrderFindUnique.mockResolvedValue(null);
    const results = await orderService.syncOfflineOrders(
      [offlineOrder({ status: 'paid', payment_method: 'cash', total_amount: 10 })], caller
    );
    expect(results[0].status).toBe('failed');
    expect(results[0].error).toMatch(/does not reconcile/);
  });

  test('backdated new order beyond the sync window is rejected', async () => {
    mockOutletFindFirst.mockResolvedValue({ id: OUTLET_A, code: 'AAA', head_office_id: HO_A });
    mockOrderFindUnique.mockResolvedValue(null);
    const results = await orderService.syncOfflineOrders(
      [offlineOrder({ created_at: new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString() })],
      caller
    );
    expect(results[0].status).toBe('failed');
    expect(results[0].error).toMatch(/offline sync window/);
  });
});

/* ── T-P0-3: owner outlet scope ───────────────────────────────────────── */

describe('enforceOutletScope owner chain check', () => {
  function runScope(user, query) {
    return new Promise((resolve) => {
      const req = { user, params: {}, query: { ...query }, body: {} };
      enforceOutletScope(req, {}, (err) => resolve({ err, req }));
    });
  }

  test('owner of chain A is rejected from chain B outlet', async () => {
    mockOutletFindFirst.mockResolvedValue({ head_office_id: HO_B });
    const { err } = await runScope(
      { role: 'owner', outlet_id: OUTLET_A, head_office_id: HO_A },
      { outlet_id: OUTLET_B }
    );
    expect(err).toBeDefined();
    expect(err.message).toMatch(/another outlet/);
  });

  test('owner may access another outlet in their own chain', async () => {
    mockOutletFindFirst.mockResolvedValue({ head_office_id: HO_A });
    const { err } = await runScope(
      { role: 'owner', outlet_id: OUTLET_A, head_office_id: HO_A },
      { outlet_id: '77777777-7777-4777-8777-777777777777' }
    );
    expect(err).toBeUndefined();
  });

  test('super_admin still bypasses; staff pinned to own outlet', async () => {
    const admin = await runScope({ role: 'super_admin' }, { outlet_id: OUTLET_B });
    expect(admin.err).toBeUndefined();
    const staff = await runScope(
      { role: 'cashier', outlet_id: OUTLET_A, head_office_id: HO_A },
      { outlet_id: OUTLET_B }
    );
    expect(staff.err).toBeDefined();
  });
});

/* ── T-P0-5: refresh token head_office_id ─────────────────────────────── */

describe('refreshTokens', () => {
  test('refreshed access + refresh tokens carry head_office_id', async () => {
    mockUserFindFirst.mockResolvedValue({
      id: 'user-1', email: 'owner@example.com', phone: null,
      head_office_id: HO_A,
      head_office: { id: HO_A, name: 'Chain A', setup_completed: true, logo_url: null, primary_color: null },
      user_roles: [{
        is_primary: true, outlet_id: OUTLET_A,
        role: { name: 'owner', role_permissions: [] },
        outlet: { head_office_id: HO_A, primary_color: null },
      }],
    });
    const oldRefresh = jwt.sign(
      { id: 'user-1', type: 'refresh', jti: 'old-jti', sid: 'sid-1' },
      appConfig.jwt.refreshSecret, { expiresIn: '7d', issuer: 'msrm-erp' }
    );
    const { accessToken, refreshToken } = await authService.refreshTokens(oldRefresh, {});
    expect(jwt.decode(accessToken).head_office_id).toBe(HO_A);
    expect(jwt.decode(accessToken).outlet_id).toBe(OUTLET_A);
    expect(jwt.decode(refreshToken).head_office_id).toBe(HO_A);
  });
});

/* ── T-P0-1: in-process store + logout revocation ─────────────────────── */

describe('in-process Redis fallback', () => {
  test('store actually stores: setex/get/incr/expire/del', async () => {
    const store = createInProcessRedis();
    await store.setex('k', 60, 'v');
    expect(await store.get('k')).toBe('v');
    expect(await store.incr('n')).toBe(1);
    expect(await store.incr('n')).toBe(2);
    await store.expire('n', 60);
    expect(await store.ttl('n')).toBeGreaterThan(0);
    await store.del('k');
    expect(await store.get('k')).toBeNull();
    await store.quit();
  });

  test('logout revokes the access token in the fallback store', async () => {
    const token = jwt.sign(
      { id: 'user-1', role: 'owner', outlet_id: OUTLET_A, head_office_id: HO_A, sid: 'sid-logout' },
      appConfig.jwt.secret, { expiresIn: '15m', issuer: 'msrm-erp' }
    );
    await authService.logout(token, 'user-1', {});
    const redis = getRedisClient();
    expect(await redis.get(`${appConfig.redisKeys.tokenBlacklist}${token}`)).toBe('revoked');
    expect(await redis.get(`${appConfig.redisKeys.revokedSession}sid-logout`)).toBe('revoked');
  });

  test('authenticate rejects a revoked token', async () => {
    const { authenticate } = require('../src/middleware/auth.middleware');
    const token = jwt.sign(
      { id: 'user-1', role: 'owner', outlet_id: OUTLET_A, head_office_id: HO_A, sid: 'sid-auth' },
      appConfig.jwt.secret, { expiresIn: '15m', issuer: 'msrm-erp' }
    );
    await authService.logout(token, 'user-1', {});
    const req = { headers: { authorization: `Bearer ${token}` } };
    const err = await new Promise((resolve) => {
      authenticate(req, { status: () => ({ json: () => {} }) }, resolve);
    });
    expect(err).toBeDefined();
    expect(err.message).toMatch(/revoked/);
  });
});
