/**
 * Batch 3A: service-layer UUID IDOR closure (404 cross-tenant, owner =
 * own head office only), pending-gateway refund reconciliation, and
 * variant/addon recipe deduction.
 */

const OUTLET_A = '11111111-1111-4111-8111-111111111111';
const OUTLET_B = '22222222-2222-4222-8222-222222222222'; // same chain as A
const OUTLET_C = '33333333-3333-4333-8333-333333333333'; // other chain
const HO_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const HO_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

jest.mock('../src/config/database', () => {
  const hoByOutlet = {
    '11111111-1111-4111-8111-111111111111': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    '22222222-2222-4222-8222-222222222222': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    '33333333-3333-4333-8333-333333333333': 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  };
  const state = { delegates: {} };
  return {
    __state: state,
    getDbClient: () => ({
      outlet: {
        findFirst: async ({ where }) => (hoByOutlet[where.id]
          ? { id: where.id, head_office_id: hoByOutlet[where.id] } : null),
      },
      ...state.delegates,
    }),
  };
});
jest.mock('../src/socket/index', () => ({ getIO: () => null }));

const dbMock = require('../src/config/database');
const { assertOwned, isOwned, fetchOwned, outletScopeWhere } = require('../src/utils/tenant-scope');
const { _clearOutletCache } = require('../src/middleware/outlet-scope.middleware');

const staffA = { id: 'u1', role: 'manager', outlet_id: OUTLET_A, head_office_id: HO_1 };
const owner1 = { id: 'u2', role: 'owner', outlet_id: OUTLET_A, head_office_id: HO_1 };
const owner2 = { id: 'u3', role: 'owner', outlet_id: OUTLET_C, head_office_id: HO_2 };
const superAdmin = { id: 'u4', role: 'super_admin', outlet_id: null, head_office_id: null };

beforeEach(() => { _clearOutletCache(); dbMock.__state.delegates = {}; });

describe('tenant-scope helper', () => {
  test('staff: own outlet ok, sibling + other chain 404', async () => {
    await expect(assertOwned({ outlet_id: OUTLET_A }, staffA)).resolves.toBeTruthy();
    await expect(assertOwned({ outlet_id: OUTLET_B }, staffA)).rejects.toMatchObject({ statusCode: 404 });
    await expect(assertOwned({ outlet_id: OUTLET_C }, staffA)).rejects.toMatchObject({ statusCode: 404 });
  });

  test('owner: sibling outlet in own chain ok, other chain 404 (no owner bypass)', async () => {
    await expect(assertOwned({ outlet_id: OUTLET_B }, owner1)).resolves.toBeTruthy();
    await expect(assertOwned({ outlet_id: OUTLET_C }, owner1)).rejects.toMatchObject({ statusCode: 404 });
    await expect(assertOwned({ outlet_id: OUTLET_A }, owner2)).rejects.toMatchObject({ statusCode: 404 });
  });

  test('super_admin and internal (null actor) pass; missing row 404s for everyone', async () => {
    await expect(isOwned({ outlet_id: OUTLET_C }, superAdmin)).resolves.toBe(true);
    await expect(isOwned({ outlet_id: OUTLET_C }, null)).resolves.toBe(true);
    await expect(assertOwned(null, superAdmin)).rejects.toMatchObject({ statusCode: 404 });
  });

  test('head-office-owned row (customer): same chain ok, other chain 404', async () => {
    await expect(isOwned({ head_office_id: HO_1 }, staffA)).resolves.toBe(true);
    await expect(isOwned({ head_office_id: HO_2 }, staffA)).resolves.toBe(false);
    await expect(isOwned({ head_office_id: HO_2 }, owner1)).resolves.toBe(false);
  });

  test('parent-relation outlet (variant -> menu_item) is honoured', async () => {
    const variant = { menu_item: { outlet_id: OUTLET_C } };
    await expect(isOwned(variant, staffA)).resolves.toBe(false);
    await expect(isOwned(variant, owner2)).resolves.toBe(true);
  });

  test('scope-less actor fails closed; outletScopeWhere shapes', async () => {
    await expect(isOwned({ outlet_id: OUTLET_A }, { role: 'manager', outlet_id: null, head_office_id: null }))
      .resolves.toBe(false);
    expect(outletScopeWhere(staffA)).toEqual({ outlet_id: OUTLET_A });
    expect(outletScopeWhere(owner1)).toEqual({ outlet: { head_office_id: HO_1 } });
    expect(outletScopeWhere(superAdmin)).toEqual({});
    expect(outletScopeWhere({ role: 'manager' })).toEqual({ outlet_id: '__no_scope__' });
  });

  test('fetchOwned: cross-tenant id indistinguishable from missing', async () => {
    const delegate = { findFirst: async ({ where }) => (where.id === 'x' ? { id: 'x', outlet_id: OUTLET_C } : null) };
    await expect(fetchOwned(delegate, 'x', staffA, { label: 'Order' }))
      .rejects.toMatchObject({ statusCode: 404, message: 'Order not found' });
    await expect(fetchOwned(delegate, 'missing', staffA, { label: 'Order' }))
      .rejects.toMatchObject({ statusCode: 404, message: 'Order not found' });
  });
});

describe('cross-tenant 404 sampling per module', () => {
  test('menu: updateVariant on other-chain variant 404s, owner same-chain passes guard', async () => {
    const menuService = require('../src/modules/menu/menu.service');
    dbMock.__state.delegates = {
      itemVariant: {
        findFirst: async () => ({ id: 'v1', menu_item: { outlet_id: OUTLET_C } }),
        update: async () => ({ id: 'v1' }),
      },
    };
    await expect(menuService.updateVariant('v1', staffA, { name: 'x' }))
      .rejects.toMatchObject({ statusCode: 404 });
    await expect(menuService.updateVariant('v1', owner1, { name: 'x' }))
      .rejects.toMatchObject({ statusCode: 404 });
    await expect(menuService.updateVariant('v1', owner2, { name: 'x' })).resolves.toEqual({ id: 'v1' });
  });

  test('tables: updateTableArea other-chain 404s', async () => {
    const tableService = require('../src/modules/orders/table.service');
    dbMock.__state.delegates = {
      tableArea: {
        findFirst: async () => ({ id: 'a1', outlet_id: OUTLET_C }),
        update: async () => ({ id: 'a1' }),
      },
    };
    await expect(tableService.updateTableArea('a1', { name: 'x' }, staffA))
      .rejects.toMatchObject({ statusCode: 404 });
    await expect(tableService.updateTableArea('a1', { name: 'x' }, owner1))
      .rejects.toMatchObject({ statusCode: 404 });
  });

  test('kot: markItemReady other-chain KOT 404s for staff and owner', async () => {
    const kotService = require('../src/modules/orders/kot.service');
    dbMock.__state.delegates = {
      kOT: { findFirst: async () => ({ id: 'k1', outlet_id: OUTLET_C }) },
      kOTItem: { findFirst: async () => ({ id: 'ki1' }) },
    };
    await expect(kotService.markItemReady('k1', 'ki1', staffA)).rejects.toMatchObject({ statusCode: 404 });
    await expect(kotService.markItemReady('k1', 'ki1', owner1)).rejects.toMatchObject({ statusCode: 404 });
  });

  test('aggregator: acceptOnlineOrder other-chain 404s', async () => {
    const agg = require('../src/modules/integrations/aggregator.service');
    dbMock.__state.delegates = {
      order: { findFirst: async () => ({ id: 'o1', outlet_id: OUTLET_C, status: 'created' }) },
    };
    await expect(agg.acceptOnlineOrder('o1', 10, staffA)).rejects.toMatchObject({ statusCode: 404 });
    await expect(agg.acceptOnlineOrder('o1', 10, owner1)).rejects.toMatchObject({ statusCode: 404 });
  });

  test('procurement: getPurchaseOrder other-chain 404s for owner (was bypass)', async () => {
    const procurement = require('../src/modules/inventory/procurement.service');
    dbMock.__state.delegates = {
      purchaseOrder: { findFirst: async () => ({ id: 'po1', outlet_id: OUTLET_C }) },
    };
    await expect(procurement.getPurchaseOrder('po1', owner1)).rejects.toMatchObject({ statusCode: 404 });
    await expect(procurement.getPurchaseOrder('po1', owner2)).resolves.toMatchObject({ id: 'po1' });
  });

  test('ondc: acceptOrder other-chain 404s for owner (was bypass)', async () => {
    const ondc = require('../src/modules/ondc/ondc.service');
    dbMock.__state.delegates = {
      ondcOrder: { findFirst: async () => ({ id: 'oo1', outlet_id: OUTLET_C, status: 'pending' }) },
    };
    await expect(ondc.acceptOrder('oo1', 10, owner1)).rejects.toMatchObject({ statusCode: 404 });
  });

  test('customers: addAddress to other-tenant customer 404s', async () => {
    const customerService = require('../src/modules/customers/customer.service');
    dbMock.__state.delegates = {
      customer: { findFirst: async () => null }, // tenant filter excludes it
      customerAddress: { create: async () => ({ id: 'addr1' }), updateMany: async () => ({}) },
    };
    await expect(customerService.addAddress('cust-9', { line1: 'x' }, staffA))
      .rejects.toMatchObject({ statusCode: 404 });
  });

  test('inventory: createVariantRecipe on other-chain variant 404s', async () => {
    const inventoryService = require('../src/modules/inventory/inventory.service');
    dbMock.__state.delegates = {
      itemVariant: {
        findFirst: async () => ({ id: 'v1', menu_item: { outlet_id: OUTLET_C } }),
      },
      recipe: { create: async () => ({ id: 'r1' }) },
    };
    await expect(inventoryService.createVariantRecipe('v1', { ingredients: [] }, owner1))
      .rejects.toMatchObject({ statusCode: 404 });
  });

  test('billing: assertInvoiceOwnership fails closed without head office', async () => {
    const billing = require('../src/modules/headoffice/billing.api.service');
    dbMock.__state.delegates = {
      subscriptionInvoice: { findFirst: async () => ({ id: 'inv1', head_office_id: HO_2 }) },
    };
    await expect(billing.assertInvoiceOwnership('inv1', null)).rejects.toMatchObject({ statusCode: 404 });
    await expect(billing.assertInvoiceOwnership('inv1', HO_1)).rejects.toMatchObject({ statusCode: 404 });
    await expect(billing.assertInvoiceOwnership('inv1', HO_2)).resolves.toMatchObject({ id: 'inv1' });
  });
});

/* ── Refund reconciliation ─────────────────────────────────────────────── */

const { reconcilePendingRefunds } = require('../src/modules/orders/refund.service');

function makeRefundDb(refunds) {
  const db = {
    refunds: refunds.map((r) => ({ is_deleted: false, created_at: new Date(Date.now() - 3600e3), ...r })),
    payments: [{
      id: 'pay-1', order_id: 'order-1', outlet_id: OUTLET_A, method: 'upi_razorpay',
      amount: 1000, status: 'success', refund_amount: 400, transaction_id: 'pay_rzp1', is_deleted: false,
    }],
    orderRow: {
      id: 'order-1', outlet_id: OUTLET_A, status: 'paid', is_paid: true,
      refunded_amount: 400, customer_id: null, loyalty_points_used: 0,
    },
    audits: [],
  };
  const client = {
    refund: {
      findMany: async ({ where }) => db.refunds.filter((r) => {
        if (where.status && r.status !== where.status) return false;
        if (where.payment_id && r.payment_id !== where.payment_id) return false;
        if (where.gateway_refund_id?.not === null && !r.gateway_refund_id) return false;
        return true;
      }),
      updateMany: async ({ where, data }) => {
        const row = db.refunds.find((r) => r.id === where.id && r.status === where.status);
        if (!row) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
    },
    payment: {
      findMany: async () => db.payments.filter((p) => !p.is_deleted),
      findFirst: async ({ where }) => db.payments.find((p) => (
        (where.id && p.id === where.id)
        || (where.transaction_id && p.transaction_id === where.transaction_id)
      )) || null,
      create: async ({ data }) => {
        const row = { id: `pay-new-${db.payments.length}`, is_deleted: false, refund_amount: 0, ...data };
        db.payments.push(row);
        return row;
      },
      update: async ({ where, data }) => {
        const row = db.payments.find((p) => p.id === where.id);
        Object.assign(row, data);
        return row;
      },
    },
    order: {
      findFirst: async () => db.orderRow,
      update: async ({ data }) => { Object.assign(db.orderRow, data); return db.orderRow; },
    },
    auditLog: { create: async ({ data }) => { db.audits.push(data); return data; } },
    loyaltyTransaction: { findMany: async () => [] },
    $transaction: async (fn) => fn(client),
  };
  return { db, client };
}

const pendingRefund = (over = {}) => ({
  id: 'rfnd-local-1', outlet_id: OUTLET_A, order_id: 'order-1', payment_id: 'pay-1',
  amount: 400, method: 'upi_razorpay', status: 'pending_gateway',
  gateway_refund_id: 'rfnd_rzp1', reason: 'guest left', processed_by: 'mgr-1',
  payment: { id: 'pay-1', transaction_id: 'pay_rzp1' }, ...over,
});

describe('pending-gateway refund reconciliation', () => {
  test('gateway processed -> finalised once, negative payment + audit, idempotent rerun', async () => {
    const { db, client } = makeRefundDb([pendingRefund()]);
    const deps = {
      prisma: client,
      fetchRefund: async () => ({ id: 'rfnd_rzp1', amount: 40000, status: 'processed' }),
      fetchPaymentRefunds: async () => [],
    };
    const first = await reconcilePendingRefunds({ actor: null, olderThanMinutes: 0 }, deps);
    expect(first).toMatchObject({ checked: 1, processed: 1, failed: 0 });
    expect(db.refunds[0].status).toBe('processed');
    expect(db.payments.some((p) => p.amount === -400 && p.transaction_id === 'rfnd_rzp1')).toBe(true);
    expect(db.audits.some((a) => a.action === 'REFUND_RECONCILED_PROCESSED')).toBe(true);

    const second = await reconcilePendingRefunds({ actor: null, olderThanMinutes: 0 }, deps);
    expect(second).toMatchObject({ checked: 0, processed: 0 });
    expect(db.payments.filter((p) => p.amount === -400)).toHaveLength(1);
  });

  test('gateway failed -> reservation rolled back, refundable restored', async () => {
    const { db, client } = makeRefundDb([pendingRefund()]);
    const summary = await reconcilePendingRefunds({ actor: null, olderThanMinutes: 0 }, {
      prisma: client,
      fetchRefund: async () => ({ id: 'rfnd_rzp1', amount: 40000, status: 'failed' }),
      fetchPaymentRefunds: async () => [],
    });
    expect(summary).toMatchObject({ checked: 1, failed: 1 });
    expect(db.refunds[0].status).toBe('failed');
    expect(db.orderRow.refunded_amount).toBe(0);
    expect(db.payments[0].refund_amount).toBe(0);
  });

  test('gateway still pending -> left pending', async () => {
    const { db, client } = makeRefundDb([pendingRefund()]);
    const summary = await reconcilePendingRefunds({ actor: null, olderThanMinutes: 0 }, {
      prisma: client,
      fetchRefund: async () => ({ id: 'rfnd_rzp1', amount: 40000, status: 'pending' }),
      fetchPaymentRefunds: async () => [],
    });
    expect(summary).toMatchObject({ checked: 1, still_pending: 1, processed: 0, failed: 0 });
    expect(db.refunds[0].status).toBe('pending_gateway');
  });

  test('lost response: adopts the single amount-matching refund from payment list', async () => {
    const { db, client } = makeRefundDb([pendingRefund({ gateway_refund_id: null })]);
    const summary = await reconcilePendingRefunds({ actor: null, olderThanMinutes: 0 }, {
      prisma: client,
      fetchRefund: async () => { throw new Error('should not be called'); },
      fetchPaymentRefunds: async () => [{ id: 'rfnd_adopted', amount: 40000, status: 'processed' }],
    });
    expect(summary).toMatchObject({ processed: 1 });
    expect(db.refunds[0].gateway_refund_id).toBe('rfnd_adopted');
  });

  test('lost response, nothing at gateway -> reservation failed (call never landed)', async () => {
    const { db, client } = makeRefundDb([pendingRefund({ gateway_refund_id: null })]);
    const summary = await reconcilePendingRefunds({ actor: null, olderThanMinutes: 0 }, {
      prisma: client,
      fetchRefund: async () => { throw new Error('should not be called'); },
      fetchPaymentRefunds: async () => [],
    });
    expect(summary).toMatchObject({ failed: 1 });
    expect(db.orderRow.refunded_amount).toBe(0);
  });

  test('ambiguous matches -> left pending for manual review, no money guessed', async () => {
    const { db, client } = makeRefundDb([pendingRefund({ gateway_refund_id: null })]);
    const summary = await reconcilePendingRefunds({ actor: null, olderThanMinutes: 0 }, {
      prisma: client,
      fetchRefund: async () => { throw new Error('should not be called'); },
      fetchPaymentRefunds: async () => [
        { id: 'rfnd_a', amount: 40000, status: 'processed' },
        { id: 'rfnd_b', amount: 40000, status: 'processed' },
      ],
    });
    expect(summary).toMatchObject({ ambiguous: 1, processed: 0, failed: 0 });
    expect(db.refunds[0].status).toBe('pending_gateway');
  });

  test('unconfigured gateway -> honest 503, no mock success', async () => {
    const { client } = makeRefundDb([pendingRefund()]);
    const prevId = process.env.RAZORPAY_KEY_ID;
    const prevSecret = process.env.RAZORPAY_KEY_SECRET;
    delete process.env.RAZORPAY_KEY_ID;
    delete process.env.RAZORPAY_KEY_SECRET;
    try {
      await expect(reconcilePendingRefunds({ actor: null }, { prisma: client }))
        .rejects.toMatchObject({ statusCode: 503 });
    } finally {
      if (prevId !== undefined) process.env.RAZORPAY_KEY_ID = prevId;
      if (prevSecret !== undefined) process.env.RAZORPAY_KEY_SECRET = prevSecret;
    }
  });

  test('mock HTTP: fetchRazorpayRefund hits Razorpay refund endpoint with auth', async () => {
    process.env.RAZORPAY_KEY_ID = 'rzp_test_dummy';
    process.env.RAZORPAY_KEY_SECRET = 'dummy_secret';
    try {
      const { fetchRazorpayRefund } = require('../src/modules/integrations/payment.service');
      const calls = [];
      const fetchImpl = async (url, opts) => {
        calls.push({ url, opts });
        return { ok: true, json: async () => ({ id: 'rfnd_x', amount: 100, status: 'processed' }) };
      };
      const data = await fetchRazorpayRefund('rfnd_x', fetchImpl);
      expect(data.status).toBe('processed');
      expect(calls[0].url).toBe('https://api.razorpay.com/v1/refunds/rfnd_x');
      expect(calls[0].opts.headers.Authorization).toMatch(/^Basic /);
    } finally {
      delete process.env.RAZORPAY_KEY_ID;
      delete process.env.RAZORPAY_KEY_SECRET;
    }
  });
});

/* ── Variant/addon recipe deduction ────────────────────────────────────── */

const { deductInventoryForOrder } = require('../src/modules/inventory/inventory-deduction.service');

function makeDeductionTx() {
  const stock = new Map(); // inventory_item_id -> current_stock
  const claims = [];
  const ledger = [];
  const recipes = {
    menu_item_id: {
      'item-1': {
        yield_quantity: 1,
        ingredients: [{ inventory_item_id: 'inv-dough', quantity: 1, inventory_item: { name: 'Dough', unit: 'pcs', min_threshold: 0 } }],
      },
    },
    variant_id: {
      'var-large': {
        yield_quantity: 1,
        ingredients: [
          { inventory_item_id: 'inv-dough', quantity: 0.5, inventory_item: { name: 'Dough', unit: 'pcs', min_threshold: 0 } },
          { inventory_item_id: 'inv-cheese', quantity: 50, inventory_item: { name: 'Cheese', unit: 'g', min_threshold: 0 } },
        ],
      },
    },
    addon_id: {
      'addon-cheese': {
        yield_quantity: 1,
        ingredients: [{ inventory_item_id: 'inv-cheese', quantity: 30, inventory_item: { name: 'Cheese', unit: 'g', min_threshold: 0 } }],
      },
    },
  };
  const tx = {
    order: {
      findFirst: async () => ({
        id: 'order-1', outlet_id: OUTLET_A,
        order_items: [{
          id: 'oi-1', menu_item_id: 'item-1', variant_id: 'var-large', quantity: 2,
          addons: [{ addon_id: 'addon-cheese', quantity: 1 }],
        }],
      }),
    },
    inventoryDeduction: {
      findMany: async () => claims.filter((c) => c.status === 'deducted'),
      create: async ({ data }) => {
        if (claims.some((c) => c.order_item_id === data.order_item_id)) {
          const e = new Error('unique constraint'); e.code = 'P2002'; throw e;
        }
        claims.push(data);
        return data;
      },
    },
    stockTransaction: {
      findFirst: async () => null,
      create: async ({ data }) => { ledger.push(data); return data; },
    },
    recipe: {
      findFirst: async ({ where }) => {
        const key = where.menu_item_id ? 'menu_item_id' : where.variant_id ? 'variant_id' : 'addon_id';
        const id = where[key];
        return recipes[key][id] || null;
      },
    },
    outletSetting: { findFirst: async () => null },
    inventoryStock: {
      findFirst: async ({ where }) => ({ current_stock: stock.get(where.inventory_item_id) ?? 1000 }),
      upsert: async ({ where, create, update }) => {
        const id = where.outlet_id_inventory_item_id.inventory_item_id;
        const next = stock.has(id) ? stock.get(id) + (update.current_stock.decrement ? -update.current_stock.decrement : 0)
          : 1000 + create.current_stock;
        stock.set(id, next);
        return { current_stock: next };
      },
    },
  };
  return { tx, stock, claims, ledger };
}

describe('variant/addon recipe deduction', () => {
  test('base + variant delta + addon components deduct together, exactly once', async () => {
    const { tx, stock, ledger } = makeDeductionTx();
    const result = await deductInventoryForOrder(tx, 'order-1', OUTLET_A, { channel: 'pos' });
    expect(result.deducted).toBe(2); // dough + cheese ledger rows
    // dough: base 1x2 + variant 0.5x2 = 3 ; cheese: variant 50x2 + addon 30x1x2 = 160
    expect(stock.get('inv-dough')).toBe(1000 - 3);
    expect(stock.get('inv-cheese')).toBe(1000 - 160);
    expect(ledger).toHaveLength(2);

    // Replay: claim row exists -> no second deduction.
    const replay = await deductInventoryForOrder(tx, 'order-1', OUTLET_A, { channel: 'pos' });
    expect(replay.already_deducted).toBe(true);
    expect(stock.get('inv-dough')).toBe(1000 - 3);
    expect(stock.get('inv-cheese')).toBe(1000 - 160);
  });
});
