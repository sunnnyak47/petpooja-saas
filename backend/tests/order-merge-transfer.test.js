/** Merging keeps both bills' discounts and the kitchen tickets; closed orders cannot move table. */
const mockDb = {};
jest.mock('../src/config/database', () => ({ getDbClient: () => mockDb }));
jest.mock('../src/socket/index', () => ({ getIO: () => null }));
jest.mock('../src/modules/reports/eod.service', () => ({ assertBusinessDayOpen: jest.fn(async () => {}) }));

const orderService = require('../src/modules/orders/order.service');

const order = (id, extra = {}) => ({
  id, outlet_id: 'out-1', status: 'confirmed', is_paid: false, table_id: `t-${id}`,
  discount_amount: 0, loyalty_discount: 0, tip_amount: 0, order_items: [], ...extra,
});
let orders;

beforeEach(() => {
  orders = {};
  for (const key of Object.keys(mockDb)) delete mockDb[key];
  Object.assign(mockDb, {
    $transaction: async (fn) => fn(mockDb),
    order: {
      findFirst: async ({ where }) => orders[where.id] || null,
      findUnique: async ({ where }) => orders[where.id] || null,
      update: jest.fn(async ({ where, data }) => Object.assign(orders[where.id], data)),
    },
    orderItem: {
      updateMany: jest.fn(async () => ({ count: 1 })),
      findMany: async () => [{ item_total: 110, quantity: 1, gst_rate: 10 }],
    },
    kOT: { updateMany: jest.fn(async () => ({ count: 1 })) },
    payment: { findMany: async () => [] },
    outlet: { findFirst: async () => ({ id: 'out-1', country: 'Australia', head_office: { country_code: 'AU', gst_inclusive: true } }), findUnique: async () => ({ id: 'out-1', country: 'Australia', head_office: { country_code: 'AU', gst_inclusive: true } }) },
    outletSetting: { findMany: async () => [], findFirst: async () => null },
    table: {
      findFirst: async ({ where }) => ({ id: where.id, outlet_id: 'out-1' }),
      update: jest.fn(async () => ({})),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
  });
});

test('a merge keeps the discounts of both bills and moves the kitchen tickets', async () => {
  orders.a = order('a', { discount_amount: 5 });
  orders.b = order('b', { discount_amount: 6 });
  await orderService.mergeOrder('a', 'b', 'staff-1', 'out-1');
  expect(orders.b.discount_amount).toBe(11);
  expect(orders.b.grand_total).toBe(99);
  expect(orders.a.status).toBe('cancelled');
  expect(mockDb.kOT.updateMany).toHaveBeenCalledWith({ where: { order_id: 'a' }, data: { order_id: 'b' } });
});

test.each(['paid', 'cancelled', 'voided'])('a %s order cannot be moved to another table', async (status) => {
  orders.a = order('a', { status });
  await expect(orderService.transferTable('a', 't-9', 'staff-1')).rejects.toThrow(/Cannot move/);
  expect(mockDb.table.updateMany).not.toHaveBeenCalled();
});

test('a transfer only frees the old table while it still holds this order', async () => {
  orders.a = order('a');
  await orderService.transferTable('a', 't-9', 'staff-1');
  expect(mockDb.table.updateMany.mock.calls[0][0].where).toEqual({
    id: 't-a', OR: [{ current_order_id: 'a' }, { current_order_id: null }],
  });
  await expect(orderService.transferTable('a', 't-9', 'staff-1')).rejects.toThrow(/already on this table/);
});
