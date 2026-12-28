/**
 * @fileoverview M-P0-1 regression tests — public QR ordering.
 *
 * The unauthenticated POST /online-orders/place must never accept a client
 * discount/status/price, quantities are capped, a missing table is a valid
 * takeaway-style order (not a 500/orphan), and an invalid table is rejected
 * BEFORE any order is created.
 * @module tests/qr-public-order.test
 */

const mockTableFindFirst = jest.fn();
const mockCreateOrder = jest.fn();

jest.mock('../src/config/database', () => ({
  getDbClient: () => ({ table: { findFirst: mockTableFindFirst } }),
}));
jest.mock('../src/socket/index', () => ({ getIO: () => null }));
jest.mock('../src/modules/orders/order.service', () => ({
  createOrder: mockCreateOrder,
  generateKOT: jest.fn(),
  cancelOrder: jest.fn(),
}));
jest.mock('../src/modules/notifications/push.service', () => ({
  sendToOutlet: jest.fn(async () => {}),
}));

const { placePublicOrderSchema } = require('../src/modules/online-orders/online-order.validation');
const onlineOrderService = require('../src/modules/online-orders/online-order.service');

const OUTLET_ID = '11111111-1111-4111-8111-111111111111';
const TABLE_ID = '33333333-3333-4333-8333-333333333333';
const ITEM_ID = '22222222-2222-4222-8222-222222222222';

function validPayload(overrides = {}) {
  return {
    outlet_id: OUTLET_ID,
    table_id: TABLE_ID,
    customer_name: 'Guest',
    items: [{ menu_item_id: ITEM_ID, quantity: 2 }],
    ...overrides,
  };
}

beforeEach(() => {
  mockTableFindFirst.mockReset();
  mockCreateOrder.mockReset().mockResolvedValue({
    id: 'order-1', order_number: 'OUT-0001', total_amount: 210,
  });
});

describe('placePublicOrderSchema', () => {
  test('rejects a client-supplied 100% discount', () => {
    const { error } = placePublicOrderSchema.validate(
      validPayload({ discount_type: 'percentage', discount_value: 100 })
    );
    expect(error).toBeDefined();
    expect(error.message).toMatch(/discount_type/);
  });

  test('rejects status, customer_id and total fields', () => {
    for (const extra of [{ status: 'paid' }, { customer_id: ITEM_ID }, { grand_total: 0 }, { is_paid: true }]) {
      const { error } = placePublicOrderSchema.validate(validPayload(extra));
      expect(error).toBeDefined();
    }
  });

  test('rejects client item prices and unbounded quantity/basket', () => {
    expect(placePublicOrderSchema.validate(validPayload({
      items: [{ menu_item_id: ITEM_ID, quantity: 1, unit_price: 1 }],
    })).error).toBeDefined();
    expect(placePublicOrderSchema.validate(validPayload({
      items: [{ menu_item_id: ITEM_ID, quantity: 21 }],
    })).error).toBeDefined();
    expect(placePublicOrderSchema.validate(validPayload({
      items: Array.from({ length: 51 }, () => ({ menu_item_id: ITEM_ID, quantity: 1 })),
    })).error).toBeDefined();
  });

  test('accepts a normal order and a no-table order', () => {
    expect(placePublicOrderSchema.validate(validPayload()).error).toBeUndefined();
    const noTable = validPayload();
    delete noTable.table_id;
    expect(placePublicOrderSchema.validate(noTable).error).toBeUndefined();
  });
});

describe('placeCustomerOrder', () => {
  test('no table: creates a takeaway-style QR order without crashing', async () => {
    const order = await onlineOrderService.placeCustomerOrder({
      outlet_id: OUTLET_ID,
      items: [{ menu_item_id: ITEM_ID, quantity: 1 }],
    });
    expect(order.id).toBe('order-1');
    expect(mockTableFindFirst).not.toHaveBeenCalled();
    const forwarded = mockCreateOrder.mock.calls[0][0];
    expect(forwarded.table_id).toBeNull();
    expect(forwarded.order_type).toBe('qr_order');
    expect(forwarded.status).toBe('pending');
    expect(forwarded.discount_type).toBeUndefined();
    expect(forwarded.discount_value).toBeUndefined();
  });

  test('discount fields are never forwarded even if the schema is bypassed', async () => {
    mockTableFindFirst.mockResolvedValue({ id: TABLE_ID, table_number: 'T1' });
    await onlineOrderService.placeCustomerOrder(validPayload({
      discount_type: 'percentage', discount_value: 100, status: 'paid', grand_total: 0,
    }));
    const forwarded = mockCreateOrder.mock.calls[0][0];
    expect(forwarded.discount_type).toBeUndefined();
    expect(forwarded.discount_value).toBeUndefined();
    expect(forwarded.grand_total).toBeUndefined();
    expect(forwarded.status).toBe('pending');
  });

  test('invalid table is rejected BEFORE creating an order (no orphan)', async () => {
    mockTableFindFirst.mockResolvedValue(null);
    await expect(onlineOrderService.placeCustomerOrder(validPayload()))
      .rejects.toThrow(/Invalid table or outlet/);
    expect(mockCreateOrder).not.toHaveBeenCalled();
  });
});
