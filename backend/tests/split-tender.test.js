/**
 * Batch 2 (M-P1-6): partial tenders (idempotent, race-checked, net of
 * refunds), split by amount and by item execution.
 */
const OUTLET = '11111111-1111-4111-8111-111111111111';

const db = {
  order: null,
  payments: [],
  items: [],
  seq: 0,
};

function makeClient() {
  const client = {
    order: {
      findFirst: async () => ({ ...db.order, order_items: db.items }),
      updateMany: async ({ where, data }) => {
        if (where.is_paid === false && db.order.is_paid) return { count: 0 };
        Object.assign(db.order, data);
        return { count: 1 };
      },
      update: async ({ data }) => { Object.assign(db.order, data); return db.order; },
    },
    payment: {
      findMany: async () => db.payments.filter((p) => !p.is_deleted),
      findFirst: async ({ where }) => db.payments.find((p) => !p.is_deleted
        && (!where.idempotency_key || p.idempotency_key === where.idempotency_key)
        && (!where.transaction_id || p.transaction_id === where.transaction_id)
        && (!where.outlet_id || p.outlet_id === where.outlet_id)) || null,
      aggregate: async () => ({
        _sum: {
          amount: db.payments
            .filter((p) => p.status === 'success' && p.amount > 0)
            .reduce((s, p) => s + p.amount, 0),
        },
      }),
      create: async ({ data }) => {
        const row = {
          id: `pay-${++db.seq}`, is_deleted: false, refund_amount: 0,
          created_at: new Date(), ...data,
        };
        db.payments.push(row);
        return row;
      },
    },
    paymentSplit: { create: async ({ data }) => data },
    invoiceSequence: { upsert: async () => ({ last_sequence: 1 }) },
    orderItem: { findMany: async () => db.items },
    outlet: { findFirst: async () => null, findUnique: async () => ({ code: 'TST' }) },
    outletSetting: { findFirst: async () => null },
    refund: { findMany: async () => [] },
    orderStatusHistory: { create: async () => ({}) },
    stockTransaction: { findFirst: async () => null, create: async () => ({}) },
    recipe: { findFirst: async () => null },
    inventoryStock: { upsert: async () => ({ current_stock: 0 }) },
    table: { update: async () => ({}) },
    auditLog: { create: async () => ({}) },
    $queryRawUnsafe: jest.fn(async () => [{ id: 'order-1' }]),
    $transaction: async (fn) => fn(client),
  };
  return client;
}

const mockClient = makeClient();
jest.mock('../src/config/database', () => ({ getDbClient: () => mockClient }));
jest.mock('../src/socket/index', () => ({ getIO: () => null }));
jest.mock('../src/modules/orders/autofree.service', () => ({
  getAutoFreeConfig: async () => ({ enabled: false }),
}));

const split = require('../src/modules/orders/order.split.service');

function resetDb(overrides = {}) {
  db.order = {
    id: 'order-1', outlet_id: OUTLET, status: 'billed', is_paid: false,
    grand_total: 1000, subtotal: 952.38, table_id: null, customer_id: null,
    order_number: 'T-1', ...overrides,
  };
  db.payments = [];
  db.items = [
    { id: 'item-1', name: 'Dal', quantity: 2, item_total: 500 },
    { id: 'item-2', name: 'Naan', quantity: 1, item_total: 452.38 },
  ];
  db.seq = 0;
}

beforeEach(() => resetDb());

describe('partial tenders', () => {
  test('two tenders settle one bill; balance tracked between them', async () => {
    const first = await split.recordTender('order-1', { method: 'cash', amount: 400 }, 'staff-1', OUTLET);
    expect(first).toMatchObject({ closed: false, amount_paid: 400, balance_due: 600 });
    const second = await split.recordTender('order-1', { method: 'upi', amount: 600 }, 'staff-1', OUTLET);
    expect(second).toMatchObject({ closed: true, balance_due: 0 });
    expect(db.order.is_paid).toBe(true);
    expect(db.order.invoice_number).toMatch(/TST/); // never billed first, still numbered
    const summary = await split.getBillSummary('order-1', OUTLET);
    expect(summary).toMatchObject({ amount_paid: 1000, balance_due: 0, is_paid: true });
  });

  test('over-tender rejected for card; cash overpay returns change', async () => {
    await expect(split.recordTender('order-1', { method: 'card', amount: 1200 }, 's', OUTLET))
      .rejects.toThrow(/exceeds the balance due/);
    const cash = await split.recordTender('order-1', { method: 'cash', amount: 1200 }, 's', OUTLET);
    expect(cash).toMatchObject({ closed: true, change_due: 200 });
    expect(db.payments[0].amount).toBe(1000);
  });

  test('idempotency key: retry replays, never double-collects', async () => {
    const args = { method: 'cash', amount: 400, idempotency_key: 'tender-1' };
    const first = await split.recordTender('order-1', args, 's', OUTLET);
    const retry = await split.recordTender('order-1', args, 's', OUTLET);
    expect(retry.idempotent_replay).toBe(true);
    expect(retry.payment.id).toBe(first.payment.id);
    expect(db.payments).toHaveLength(1);
    await expect(split.recordTender('order-1',
      { method: 'cash', amount: 401, idempotency_key: 'tender-1' }, 's', OUTLET))
      .rejects.toThrow(/different tender/);
  });

  test('split legs must sum to the tender amount', async () => {
    await expect(split.recordTender('order-1', {
      method: 'split', amount: 500,
      splits: [{ method: 'cash', amount: 200 }, { method: 'upi', amount: 200 }],
    }, 's', OUTLET)).rejects.toThrow(/must sum to the tender amount/);
  });

  test('refunded tender re-opens the balance (net maths)', async () => {
    db.payments.push(
      { id: 'p1', order_id: 'order-1', outlet_id: OUTLET, method: 'cash', amount: 1000, status: 'success', refund_amount: 300, is_deleted: false, created_at: new Date() },
      { id: 'p2', order_id: 'order-1', outlet_id: OUTLET, method: 'cash', amount: -300, status: 'refunded', refund_amount: 0, is_deleted: false, created_at: new Date() },
    );
    const summary = await split.getBillSummary('order-1', OUTLET);
    expect(summary).toMatchObject({ amount_paid: 700, amount_refunded: 300, balance_due: 300 });
  });
});

describe('split by amount / equal', () => {
  test('computeSplit equal portions sum exactly; amount mode validates sum', () => {
    const equal = split.computeSplit(100, { mode: 'equal', count: 3 });
    // Batch 6: remainder paise spread one each to the first guests
    // (was all on the last guest: 839/3 gave 279.66/279.66/279.68).
    expect(equal.portions.map((p) => p.amount)).toEqual([33.34, 33.33, 33.33]);
    expect(() => split.computeSplit(100, { mode: 'amount', amounts: [60, 30] }))
      .toThrow(/must sum/);
  });

  test('executeSplit records one tender per portion and closes the bill', async () => {
    const result = await split.executeSplit('order-1', {
      mode: 'amount', amounts: [600, 400],
      tenders: [{ method: 'cash' }, { method: 'upi' }],
      idempotency_key: 'split-1',
    }, 'staff-1', OUTLET);
    expect(result.closed).toBe(true);
    expect(result.portions.map((p) => p.amount)).toEqual([600, 400]);
    expect(db.payments.map((p) => p.idempotency_key)).toEqual(['split-1:0', 'split-1:1']);
  });
});

describe('split by item', () => {
  test('portions spread discount/tax proportionally and sum exactly', () => {
    const result = split.computeItemSplit(db.items, 1000, [
      { label: 'A', items: [{ order_item_id: 'item-1', quantity: 2 }] },
      { label: 'B', items: [{ order_item_id: 'item-2', quantity: 1 }] },
    ]);
    // 500/952.38 of 1000 = 525.00; remainder 475.00
    expect(result.portions.map((p) => p.amount)).toEqual([525, 475]);
  });

  test('unassigned or over-claimed quantities rejected', () => {
    expect(() => split.computeItemSplit(db.items, 1000, [
      { items: [{ order_item_id: 'item-1', quantity: 1 }] },
      { items: [{ order_item_id: 'item-2', quantity: 1 }] },
    ])).toThrow(/exactly one guest/);
    expect(() => split.computeItemSplit(db.items, 1000, [
      { items: [{ order_item_id: 'item-1', quantity: 3 }] },
      { items: [{ order_item_id: 'item-2', quantity: 1 }] },
    ])).toThrow(/more than the ordered quantity/);
  });

  test('executeSplit by items settles with per-guest tenders', async () => {
    const result = await split.executeSplit('order-1', {
      mode: 'items',
      groups: [
        { label: 'A', items: [{ order_item_id: 'item-1', quantity: 2 }] },
        { label: 'B', items: [{ order_item_id: 'item-2', quantity: 1 }] },
      ],
      tenders: [{ method: 'cash' }, { method: 'card' }],
      idempotency_key: 'split-items',
    }, 'staff-1', OUTLET);
    expect(result.closed).toBe(true);
    expect(result.portions.map((p) => p.amount)).toEqual([525, 475]);
  });
});
