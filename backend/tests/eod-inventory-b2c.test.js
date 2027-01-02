/**
 * @fileoverview Batch 2C: EOD/day-close + inventory deduction all channels.
 * In-memory mockFake Prisma (no Postgres): implements just the delegates the
 * services touch, including the InventoryDeduction unique-claim semantics.
 * @module tests/eod-inventory-b2c.test
 */

const OUTLET = '11111111-1111-4111-8111-111111111111';
const MENU = '22222222-2222-4222-8222-222222222222';
const ING = '33333333-3333-4333-8333-333333333333';
let seq = 0;
const uid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;

function matchValue(actual, cond) {
  if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
    if ('gte' in cond && !(new Date(actual) >= new Date(cond.gte))) return false;
    if ('lt' in cond && !(new Date(actual) < new Date(cond.lt))) return false;
    if ('gt' in cond && !(Number(actual) > Number(cond.gt))) return false;
    if ('in' in cond && !cond.in.includes(actual)) return false;
    if ('notIn' in cond && cond.notIn.includes(actual)) return false;
    if ('not' in cond && actual === cond.not) return false;
    if ('startsWith' in cond && !String(actual).startsWith(cond.startsWith)) return false;
    return true;
  }
  if (cond instanceof Date) return new Date(actual).getTime() === cond.getTime();
  return actual === cond;
}
function matches(row, where = {}) {
  return Object.entries(where).every(([k, cond]) => {
    if (k === 'OR') return cond.some((w) => matches(row, w));
    return matchValue(row[k], cond);
  });
}
const find = (rows) => async ({ where } = {}) => rows.find((r) => matches(r, where)) || null;
const findMany = (rows) => async ({ where } = {}) => rows.filter((r) => matches(r, where));

function makeFake() {
  const db = {
    outlet: {
      id: OUTLET, code: 'TEST1', currency: 'INR', timezone: 'Asia/Kolkata',
      country: 'India', state: 'Punjab', head_office_id: 'ho-1', head_office: null,
    },
    orders: [], payments: [], eod: [], audit: [], stock: [], stockTx: [],
    claims: [], settings: [], daily: [], recipes: [], syncLogs: [],
  };
  const mockFake = {
    _db: db,
    outlet: {
      findUnique: async () => db.outlet,
      findFirst: async () => db.outlet,
    },
    order: {
      findFirst: async ({ where, include } = {}) => {
        const o = db.orders.find((r) => matches(r, where));
        if (!o) return null;
        return include?.order_items ? { ...o, order_items: o.order_items || [] } : o;
      },
      findUnique: async ({ where }) => db.orders.find((r) => r.id === where.id) || null,
      findMany: async ({ where, include } = {}) => db.orders
        .filter((r) => matches(r, where))
        .map((o) => ({
          ...o,
          ...(include?.order_items ? { order_items: o.order_items || [] } : {}),
          ...(include?.payments ? { payments: db.payments.filter((p) => p.order_id === o.id && !p.is_deleted) } : {}),
        })),
      count: async () => db.orders.length,
      create: async ({ data }) => {
        const o = { id: data.id || uid(), is_deleted: false, order_items: [], ...data };
        db.orders.push(o); return o;
      },
      update: async ({ where, data }) => {
        const o = db.orders.find((r) => r.id === where.id);
        Object.assign(o, data); return o;
      },
      updateMany: async ({ where, data }) => {
        let count = 0;
        for (const o of db.orders) if (matches(o, where)) { Object.assign(o, data); count++; }
        return { count };
      },
    },
    orderItem: {
      create: async ({ data }) => {
        const item = { id: data.id || uid(), is_deleted: false, ...data };
        const o = db.orders.find((r) => r.id === data.order_id);
        if (o) (o.order_items = o.order_items || []).push(item);
        return item;
      },
      findMany: async ({ where } = {}) => db.orders
        .flatMap((o) => o.order_items || []).filter((r) => matches(r, where)),
      updateMany: async () => ({ count: 0 }),
    },
    payment: {
      findFirst: find(db.payments),
      findMany: async ({ where, include } = {}) => db.payments
        .filter((r) => matches(r, where))
        .map((p) => ({ ...p, ...(include?.splits ? { splits: p.splits || [] } : {}) })),
      create: async ({ data }) => {
        const p = { id: uid(), is_deleted: false, refund_amount: 0, created_at: new Date(), splits: [], ...data };
        db.payments.push(p); return p;
      },
      aggregate: async () => ({ _sum: { amount: null } }),
    },
    paymentSplit: { create: async ({ data }) => data },
    invoiceSequence: { upsert: async () => ({ last_sequence: 1 }) },
    orderStatusHistory: { create: async ({ data }) => data },
    table: { update: async () => ({}), updateMany: async () => ({ count: 1 }), findFirst: async () => null },
    menuItem: {
      findMany: async () => [{ id: MENU, kitchen_station: 'KITCHEN', base_price: 50, gst_rate: 5 }],
      findFirst: async () => ({ id: MENU, base_price: 50 }),
    },
    customer: { findUnique: async () => null, upsert: async () => ({ id: uid() }) },
    eODReport: {
      findFirst: async ({ where } = {}) => db.eod.find((r) => matches(r, where)) || null,
      findMany: findMany(db.eod),
      create: async ({ data }) => {
        const r = { id: uid(), reopen_count: 0, ...data };
        db.eod.push(r); return r;
      },
      updateMany: async ({ where, data }) => {
        let count = 0;
        for (const r of db.eod) {
          if (matches(r, where)) {
            const { reopen_count, ...rest } = data;
            Object.assign(r, rest);
            if (reopen_count?.increment) r.reopen_count += reopen_count.increment;
            count++;
          }
        }
        return { count };
      },
    },
    dailySummary: {
      upsert: async ({ create, update }) => {
        const existing = db.daily.find((d) => d.outlet_id === create.outlet_id);
        if (existing) Object.assign(existing, update);
        else db.daily.push({ ...create });
        return existing || create;
      },
    },
    auditLog: { create: async ({ data }) => { db.audit.push(data); return data; } },
    outletSetting: {
      findFirst: async ({ where, include } = {}) => {
        const row = db.settings.find((r) => matches(r, where)) || null;
        return row && include?.outlet ? { ...row, outlet: db.outlet } : row;
      },
      findMany: async ({ where } = {}) => db.settings.filter((r) => matches(r, where)),
      upsert: async ({ create, update }) => {
        const ex = db.settings.find((r) => r.outlet_id === create.outlet_id && r.setting_key === create.setting_key);
        if (ex) Object.assign(ex, update); else db.settings.push({ is_deleted: false, ...create });
        return ex || create;
      },
    },
    recipe: {
      findFirst: async ({ where } = {}) => db.recipes.find((r) => matches(r, where)) || null,
    },
    inventoryStock: {
      findFirst: async ({ where } = {}) => db.stock.find((r) => matches(r, where)) || null,
      upsert: async ({ where, create, update }) => {
        const key = where.outlet_id_inventory_item_id;
        let row = db.stock.find((r) => r.outlet_id === key.outlet_id && r.inventory_item_id === key.inventory_item_id);
        if (!row) { row = { ...create }; db.stock.push(row); return row; }
        if (update.current_stock?.decrement) row.current_stock -= update.current_stock.decrement;
        if (update.current_stock?.increment) row.current_stock += update.current_stock.increment;
        return row;
      },
    },
    stockTransaction: {
      findFirst: find(db.stockTx),
      findMany: async ({ where } = {}) => db.stockTx
        .filter((r) => matches(r, where))
        .map((r) => ({ ...r, inventory_item: { unit: 'kg' } })),
      create: async ({ data }) => {
        const r = { id: uid(), is_deleted: false, ...data };
        db.stockTx.push(r); return r;
      },
      updateMany: async ({ where, data }) => {
        let count = 0;
        for (const r of db.stockTx) if (matches(r, where)) { Object.assign(r, data); count++; }
        return { count };
      },
    },
    inventoryDeduction: {
      findFirst: find(db.claims),
      findMany: findMany(db.claims),
      create: async ({ data }) => {
        if (db.claims.some((c) => c.order_item_id === data.order_item_id)) {
          const err = new Error('Unique constraint failed'); err.code = 'P2002'; throw err;
        }
        const c = { id: uid(), ...data };
        db.claims.push(c); return c;
      },
      updateMany: async ({ where, data }) => {
        let count = 0;
        for (const c of db.claims) if (matches(c, where)) { Object.assign(c, data); count++; }
        return { count };
      },
    },
    aggregatorSyncLog: { create: async ({ data }) => { db.syncLogs.push(data); return data; } },
    loyaltyPoints: { updateMany: async () => ({ count: 1 }), findFirst: async () => null },
    loyaltyTransaction: { create: async () => ({}) },
    kOT: { updateMany: async () => ({ count: 0 }) },
    $queryRawUnsafe: async () => [{ seq: 7 }],
    $transaction: async (cb) => cb(mockFake),
  };
  return mockFake;
}

let mockFake;
jest.mock('../src/config/database', () => ({ getDbClient: () => mockFake }));
jest.mock('../src/socket/index', () => ({ getIO: () => null }));

const eod = require('../src/modules/reports/eod.service');
const deduction = require('../src/modules/inventory/inventory-deduction.service');
const orderService = require('../src/modules/orders/order.service');

const DAY = '2026-12-28';
// 10:00 IST on DAY
const at = (h = 10, day = 28) => new Date(Date.UTC(2026, 11, day, h - 5, -30));

function seedOrder(overrides = {}) {
  const order = {
    id: uid(), outlet_id: OUTLET, order_number: `T-${seq}`, order_type: 'dine_in',
    status: 'paid', source: 'pos', is_paid: true, is_deleted: false,
    subtotal: 100, discount_amount: 0, loyalty_discount: 0,
    cgst: 2.5, sgst: 2.5, igst: 0, total_tax: 5, grand_total: 105,
    paid_at: at(), created_at: at(9),
    order_items: [{
      id: uid(), menu_item_id: MENU, name: 'Dish', quantity: 2,
      item_total: 100, is_deleted: false,
    }],
    ...overrides,
  };
  mockFake._db.orders.push(order);
  return order;
}
function seedPayment(overrides = {}) {
  const p = {
    id: uid(), outlet_id: OUTLET, order_id: null, method: 'cash', amount: 105,
    refund_amount: 0, status: 'success', is_deleted: false,
    created_at: at(), splits: [], ...overrides,
  };
  mockFake._db.payments.push(p);
  return p;
}
function seedRecipe(stockQty = 10) {
  mockFake._db.recipes.push({
    id: uid(), menu_item_id: MENU, yield_quantity: 1, is_deleted: false,
    ingredients: [{
      inventory_item_id: ING, quantity: 0.5,
      inventory_item: { id: ING, name: 'Paneer', unit: 'kg', min_threshold: 1 },
    }],
  });
  mockFake._db.stock.push({ outlet_id: OUTLET, inventory_item_id: ING, current_stock: stockQty });
}
const stockNow = () => mockFake._db.stock.find((s) => s.inventory_item_id === ING)?.current_stock;

beforeEach(() => { mockFake = makeFake(); });
afterEach(async () => { await new Promise((r) => setImmediate(r)); });

describe('EOD snapshot bucketing', () => {
  test('real POS methods bucket; due excluded; refunds net; payment-date basis', async () => {
    const o = seedOrder();
    seedPayment({ order_id: o.id, method: 'card_pine_labs', amount: 105 });
    seedPayment({ method: 'upi_razorpay', amount: 200 });
    seedPayment({ method: 'eftpos', amount: 50 });
    seedPayment({ method: 'cash', amount: 300 });
    seedPayment({ method: 'cash', amount: -100, status: 'refunded' });
    seedPayment({ method: 'due', amount: 500, status: 'pending' });
    seedPayment({ method: 'cash', amount: 999, created_at: at(10, 29) }); // next day

    const snap = await eod.generateSnapshot(OUTLET, DAY);
    expect(snap.card_system).toBe(155);
    expect(snap.upi_system).toBe(200);
    expect(snap.cash_system).toBe(200); // 300 - 100 refund
    expect(snap.due_system).toBe(500);
    expect(snap.net_collected).toBe(555);
    expect(snap.gross_collected).toBe(655);
    expect(snap.refund_amount).toBe(100);
    expect(snap.order_total).toBe(105);
    expect(snap.total_orders).toBe(1);
  });

  test('negative / unknown denominations rejected', async () => {
    expect(() => eod.computeCashActual({ 500: -1 })).toThrow(/non-negative/);
    expect(() => eod.computeCashActual({ 3: 1 })).toThrow(/Unknown denomination/);
    expect(eod.computeCashActual({ 500: 2, 100: 1 })).toBe(1100);
  });
});

describe('EOD lock / reopen', () => {
  test('lock re-snapshots, locked draft-save refused, guard blocks, reopen audited', async () => {
    const o = seedOrder();
    seedPayment({ order_id: o.id, method: 'cash', amount: 105 });
    const draft = await eod.saveDraft(OUTLET, 'user-1', {
      date: DAY, openingCash: 1000, denominationCount: { 500: 2, 100: 1 },
    });
    expect(draft.expected_cash).toBe(1105);
    expect(draft.counted_cash).toBe(1100);
    expect(draft.cash_variance).toBe(-5);

    // Sale after draft, before lock — lock must include it.
    seedPayment({ method: 'cash', amount: 95 });
    const locked = await eod.lockEOD(OUTLET, draft.id, 'user-1');
    expect(locked.status).toBe('locked');
    expect(locked.cash_system).toBe(200);
    expect(locked.cash_variance).toBe(-100);

    await expect(eod.saveDraft(OUTLET, 'user-1', {
      date: DAY, openingCash: 0, denominationCount: {},
    })).rejects.toThrow(/locked/);

    await expect(eod.assertBusinessDayOpen(mockFake, OUTLET, at(20)))
      .rejects.toMatchObject({ code: 'DAY_CLOSED' });

    await expect(eod.reopenEOD(OUTLET, draft.id, { id: 'u2', role: 'cashier' }, 'fix'))
      .rejects.toThrow(/owner or manager/);
    await expect(eod.reopenEOD(OUTLET, draft.id, { id: 'u2', role: 'manager' }, ''))
      .rejects.toThrow(/reason/);

    const reopened = await eod.reopenEOD(OUTLET, draft.id, { id: 'u2', role: 'manager' }, 'missed cash sale');
    expect(reopened.status).toBe('reopened');
    expect(reopened.reopen_count).toBe(1);
    expect(mockFake._db.audit.some((a) => a.action === 'EOD_REOPENED')).toBe(true);
    await expect(eod.assertBusinessDayOpen(mockFake, OUTLET, at(20))).resolves.toMatchObject({ locked: false });

    const relocked = await eod.lockEOD(OUTLET, draft.id, 'u2');
    expect(relocked.status).toBe('locked');
  });

  test('reconciliation flags payment vs order-total and tax mismatches', async () => {
    const o = seedOrder({ cgst: 1, sgst: 1 }); // tax split 2 != total_tax 5
    seedPayment({ order_id: o.id, method: 'cash', amount: 90 }); // owed 105
    const rec = await eod.reconcileDay(OUTLET, DAY);
    expect(rec.reconciled).toBe(false);
    const codes = rec.mismatches.map((m) => m.code);
    expect(codes).toContain('payments_vs_order_totals');
    expect(codes).toContain('tax_split_vs_total_tax');
    const payCheck = rec.checks.find((c) => c.code === 'payments_vs_order_totals');
    expect(payCheck.mismatched_order_count).toBe(1);
    expect(payCheck.difference).toBe(-15);
  });
});

describe('inventory deduction exactly-once', () => {
  test('repeat deduction is a no-op; reversal restocks exactly once', async () => {
    seedRecipe(10);
    const o = seedOrder();
    const first = await deduction.ensureInventoryDeducted(mockFake, o.id, OUTLET, { channel: 'pos' });
    expect(first.deducted).toBe(1);
    expect(stockNow()).toBe(9); // 0.5 x qty 2

    const second = await deduction.ensureInventoryDeducted(mockFake, o.id, OUTLET, { channel: 'pos' });
    expect(second.already_deducted).toBe(true);
    expect(stockNow()).toBe(9);

    const rev1 = await deduction.reverseInventoryForOrder(mockFake, o.id, { reason: 'cancelled' });
    expect(rev1.restocked).toBe(1);
    expect(stockNow()).toBe(10);
    const rev2 = await deduction.reverseInventoryForOrder(mockFake, o.id, { reason: 'cancelled again' });
    expect(rev2.restocked).toBe(0);
    expect(stockNow()).toBe(10);
  });

  test('duplicate offline sync deducts once', async () => {
    seedRecipe(10);
    const clientId = '44444444-4444-4444-8444-444444444441';
    const itemId = '66666666-6666-4666-8666-666666666661';
    const payload = {
      id: clientId, outlet_id: OUTLET, order_type: 'takeaway', status: 'paid',
      subtotal: 100, tax_amount: 5, cgst_amount: 2.5, sgst_amount: 2.5,
      discount_amount: 0, total_amount: 105, payment_method: 'cash',
      created_at: new Date(Date.now() - 3600e3).toISOString(),
      paid_at: new Date(Date.now() - 3500e3).toISOString(),
      items: [{
        id: itemId, menu_item_id: MENU, item_name: 'Dish', quantity: 2,
        unit_price: 50, total_price: 100,
      }],
    };
    const r1 = await orderService.syncOfflineOrders([payload], 'user-1');
    expect(r1[0].status).toBe('synced');
    expect(stockNow()).toBe(9);

    const r2 = await orderService.syncOfflineOrders([payload], 'user-1');
    expect(r2[0].status).toBe('exists');
    expect(stockNow()).toBe(9); // no double deduction on replay
    expect(mockFake._db.claims).toHaveLength(1);
    expect(mockFake._db.claims[0].channel).toBe('offline');
  });

  test('QR order payment deducts with qr channel', async () => {
    seedRecipe(10);
    const o = seedOrder({
      status: 'confirmed', is_paid: false, paid_at: null, source: 'qr', order_type: 'qr_order',
    });
    const result = await orderService.processPayment(o.id, { method: 'cash', amount: 105 }, 'staff-1');
    expect(result.order.is_paid).toBe(true);
    expect(stockNow()).toBe(9);
    expect(mockFake._db.claims[0].channel).toBe('qr');
  });

  test('aggregator prepaid order deducts; reject restocks', async () => {
    seedRecipe(10);
    mockFake._db.settings.push({
      outlet_id: OUTLET, setting_key: 'aggregator_swiggy_store_id',
      setting_value: 'store-1', is_deleted: false,
    });
    // outletSetting.findFirst must also serve the store mapping lookup
    const aggregator = require('../src/modules/integrations/aggregator.service');
    const order = await aggregator.processIncomingOrder('swiggy', {
      order_id: 'ext-1', restaurant_id: 'store-1',
      customer: { name: 'A', phone: '9999999999' },
      items: [{ id: MENU, name: 'Dish', quantity: 2, price: 50 }],
    });
    expect(order.is_paid).toBe(true);
    expect(stockNow()).toBe(9);
    expect(mockFake._db.claims[0].channel).toBe('aggregator');

    // Duplicate webhook delivery: existing order returned, no re-deduction.
    const dup = await aggregator.processIncomingOrder('swiggy', {
      order_id: 'ext-1', restaurant_id: 'store-1',
      items: [{ id: MENU, name: 'Dish', quantity: 2, price: 50 }],
    });
    expect(dup.id).toBe(order.id);
    expect(stockNow()).toBe(9);

    await aggregator.rejectOnlineOrder(order.id, 'closed');
    expect(stockNow()).toBe(10);
  });

  test('negative-stock policy: allow-with-warning default, block opt-in', async () => {
    seedRecipe(0.2);
    const o = seedOrder();
    const res = await deduction.ensureInventoryDeducted(mockFake, o.id, OUTLET, {});
    expect(res.policy).toBe('allow');
    expect(res.warnings).toHaveLength(1);
    expect(stockNow()).toBeCloseTo(-0.8);

    mockFake = makeFake();
    seedRecipe(0.2);
    mockFake._db.settings.push({
      outlet_id: OUTLET, setting_key: 'inventory_negative_stock_policy',
      setting_value: 'block', is_deleted: false,
    });
    const o2 = seedOrder();
    await expect(deduction.ensureInventoryDeducted(mockFake, o2.id, OUTLET, {}))
      .rejects.toThrow(/Insufficient stock/);
    expect(stockNow()).toBe(0.2);
    expect(mockFake._db.claims).toHaveLength(0);

    // Externally-collected money forces allow even under block policy.
    const forced = await deduction.ensureInventoryDeducted(mockFake, o2.id, OUTLET, {
      channel: 'offline', forceAllowNegative: true,
    });
    expect(forced.deducted).toBe(1);
    expect(stockNow()).toBeCloseTo(-0.8);
  });
});
