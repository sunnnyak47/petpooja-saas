/**
 * Batch 4A: write-side IDOR closure sampling (cross-tenant write -> 404),
 * guest-invoice void/re-issue, variant/addon recipe replace semantics.
 */

const OUTLET_A = '11111111-1111-4111-8111-111111111111';
const OUTLET_C = '33333333-3333-4333-8333-333333333333'; // other chain
const HO_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const HO_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

jest.mock('../src/config/database', () => {
  const hoByOutlet = {
    '11111111-1111-4111-8111-111111111111': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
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
const { _clearOutletCache } = require('../src/middleware/outlet-scope.middleware');
const tyro = require('../src/modules/integrations/tyro.service');
const procurement = require('../src/modules/inventory/procurement.service');
const customers = require('../src/modules/customers/customer.service');
const inventory = require('../src/modules/inventory/inventory.service');
const guestInvoices = require('../src/modules/reports/guest-invoice.service');

const staffA = { id: 'u1', role: 'manager', outlet_id: OUTLET_A, head_office_id: HO_1 };
const ownerNoOutlet = { id: 'u2', role: 'owner', outlet_id: null, head_office_id: HO_1 };

beforeEach(() => { _clearOutletCache(); dbMock.__state.delegates = {}; });

describe('write-side IDOR: Tyro finalise (PATCH by UUID)', () => {
  test('cross-tenant finalise 404s and does not write; own outlet succeeds', async () => {
    let updates = 0;
    dbMock.__state.delegates = {
      terminalTransaction: {
        findUnique: async () => ({ id: 'tx-1', outlet_id: OUTLET_C, amount_cents: 1000 }),
        update: async ({ data }) => { updates += 1; return { id: 'tx-1', ...data }; },
      },
    };
    await expect(tyro.finaliseTransaction('tx-1', { result: 'APPROVED' }, staffA))
      .rejects.toMatchObject({ statusCode: 404 });
    expect(updates).toBe(0);

    dbMock.__state.delegates.terminalTransaction.findUnique =
      async () => ({ id: 'tx-1', outlet_id: OUTLET_A, amount_cents: 1000, status: 'pending' });
    const row = await tyro.finaliseTransaction('tx-1', { result: 'APPROVED' }, staffA);
    expect(row.status).toBeDefined();
    expect(updates).toBe(1);
  });
});

describe('write-side IDOR: procurement PO approve/delete/update', () => {
  function poDelegate(outletId) {
    const state = { updates: 0 };
    return {
      state,
      purchaseOrder: {
        findFirst: async () => ({ id: 'po-1', outlet_id: outletId, status: 'draft', is_deleted: false }),
        update: async ({ data }) => { state.updates += 1; return { id: 'po-1', outlet_id: outletId, ...data }; },
      },
    };
  }

  test('owner with no outlet cannot approve/delete another chain PO (was outlet_id:undefined)', async () => {
    const d = poDelegate(OUTLET_C);
    dbMock.__state.delegates = d;
    await expect(procurement.approvePurchaseOrder('po-1', 'u2', ownerNoOutlet))
      .rejects.toMatchObject({ statusCode: 404 });
    await expect(procurement.deletePurchaseOrder('po-1', ownerNoOutlet))
      .rejects.toMatchObject({ statusCode: 404 });
    await expect(procurement.updatePurchaseOrder('po-1', ownerNoOutlet, { notes: 'x' }))
      .rejects.toMatchObject({ statusCode: 404 });
    expect(d.state.updates).toBe(0);
  });

  test('owner with no outlet can approve own-chain PO; staff pinned to outlet', async () => {
    const d = poDelegate(OUTLET_A);
    dbMock.__state.delegates = d;
    const approved = await procurement.approvePurchaseOrder('po-1', 'u2', ownerNoOutlet);
    expect(approved.status).toBe('approved');
    await expect(procurement.deletePurchaseOrder('po-1', { ...staffA, outlet_id: OUTLET_C, head_office_id: HO_2 }))
      .rejects.toMatchObject({ statusCode: 404 });
  });

  test('supplier/preset writes cross-tenant 404', async () => {
    dbMock.__state.delegates = {
      supplier: {
        findFirst: async () => ({ id: 's-1', outlet_id: OUTLET_C, is_deleted: false }),
        update: async () => { throw new Error('must not write'); },
      },
      itemPreset: {
        findFirst: async () => ({ id: 'p-1', outlet_id: OUTLET_C, is_deleted: false }),
        update: async () => { throw new Error('must not write'); },
      },
    };
    await expect(procurement.updateSupplier('s-1', ownerNoOutlet, { name: 'x' }))
      .rejects.toMatchObject({ statusCode: 404 });
    await expect(procurement.deleteItemPreset('p-1', ownerNoOutlet))
      .rejects.toMatchObject({ statusCode: 404 });
  });
});

describe('write-side IDOR: loyalty redeem', () => {
  test('cross-tenant customer redeem 404s before touching points', async () => {
    let loyaltyReads = 0;
    dbMock.__state.delegates = {
      customer: { findFirst: async () => null }, // tenant filter excludes other chain
      loyaltyPoints: { findFirst: async () => { loyaltyReads += 1; return { current_balance: 500 }; } },
    };
    await expect(customers.redeemPoints('cust-other', OUTLET_A, null, 100, staffA))
      .rejects.toMatchObject({ statusCode: 404 });
    expect(loyaltyReads).toBe(0);
  });
});

// ── Guest invoice void / re-issue ────────────────────────────────────────
function makeOrder() {
  return {
    id: 'order-1', outlet_id: OUTLET_A, order_number: 'ORD-1', invoice_number: 'INV-1001',
    status: 'paid', subtotal: 900, discount_amount: 0, loyalty_discount: 0,
    taxable_amount: 900, cgst: 22.5, sgst: 22.5, igst: 0, total_tax: 45,
    round_off: 0, grand_total: 945,
    order_items: [{
      id: 'oi-1', name: 'Dal', quantity: 1, unit_price: 900, variant_price: 0,
      item_total: 900, gst_rate: 5, hsn_code: '9963', item_tax: 45, is_deleted: false,
    }],
    outlet: { id: OUTLET_A, head_office_id: HO_1, name: 'Test', gstin: '03ABCDE1234F1Z5', state: 'Punjab' },
  };
}

function guestPrisma() {
  const store = [];
  const audits = [];
  const prisma = {
    store, audits,
    order: { findFirst: async () => makeOrder() },
    guestInvoice: {
      findMany: async () => store.filter((r) => !r.is_deleted)
        .sort((a, b) => (a.generation - b.generation) || (a.guest_index - b.guest_index)),
      create: async ({ data }) => {
        const row = { id: `gi-${store.length + 1}`, is_deleted: false, ...data };
        store.push(row);
        return row;
      },
      update: async ({ where, data }) => {
        const row = store.find((r) => r.id === where.id);
        Object.assign(row, data);
        return row;
      },
    },
    auditLog: { create: async ({ data }) => { audits.push(data); return data; } },
  };
  prisma.$transaction = async (fn) => fn(prisma);
  return prisma;
}

describe('guest invoices: void + re-issue', () => {
  const user = { id: 'u1', role: 'owner', outlet_id: OUTLET_A, head_office_id: HO_1 };

  test('void requires reason, flips status, audits, is idempotent', async () => {
    const prisma = guestPrisma();
    await guestInvoices.issueGuestInvoices(prisma, 'order-1', { mode: 'equal', count: 2 }, user);

    await expect(guestInvoices.voidGuestInvoices(prisma, 'order-1', { reason: '' }, user))
      .rejects.toThrow(/reason/);
    await expect(guestInvoices.voidGuestInvoices(prisma, 'order-1', {}, user))
      .rejects.toThrow(/reason/);

    const voided = await guestInvoices.voidGuestInvoices(
      prisma, 'order-1', { reason: 'Wrong guest GSTIN' }, user,
    );
    expect(voided.already_voided).toBe(false);
    expect(voided.voided).toHaveLength(2);
    expect(voided.voided.every((r) => r.status === 'voided' && r.void_reason === 'Wrong guest GSTIN')).toBe(true);
    expect(voided.reconciliation.reconciles).toBe(true);
    expect(voided.reconciliation.guests_total.grand_total).toBe(945);
    expect(prisma.audits.map((a) => a.action)).toContain('GUEST_INVOICES_VOIDED');

    const again = await guestInvoices.voidGuestInvoices(
      prisma, 'order-1', { reason: 'Different reason' }, user,
    );
    expect(again.already_voided).toBe(true);
    expect(again.reason).toBe('Wrong guest GSTIN'); // original preserved
    expect(prisma.store).toHaveLength(2); // nothing deleted/duplicated

    const listed = await guestInvoices.listGuestInvoices(prisma, 'order-1', user);
    expect(listed.invoices).toHaveLength(0); // active set empty after void
    expect(listed.voided_invoices).toHaveLength(2);
  });

  test('re-issue after void creates generation 2 with -R2 numbers, reconciles, idempotent', async () => {
    const prisma = guestPrisma();
    await guestInvoices.issueGuestInvoices(prisma, 'order-1', { mode: 'equal', count: 2 }, user);

    // Different split while active + no reason -> honest error, no void.
    await expect(guestInvoices.reissueGuestInvoices(
      prisma, 'order-1', { mode: 'equal', count: 3 }, user,
    )).rejects.toThrow(/reason/);
    expect(prisma.store.filter((r) => r.status === 'issued')).toHaveLength(2);

    const reissued = await guestInvoices.reissueGuestInvoices(
      prisma, 'order-1', { mode: 'equal', count: 3, reason: 'Third guest joined' }, user,
    );
    expect(reissued.generation).toBe(2);
    expect(reissued.invoices.map((r) => r.invoice_number))
      .toEqual(['INV-1001-G1-R2', 'INV-1001-G2-R2', 'INV-1001-G3-R2']);
    expect(reissued.reconciliation.reconciles).toBe(true);
    expect(reissued.voided).toHaveLength(2);
    expect(prisma.audits.map((a) => a.action))
      .toEqual(expect.arrayContaining(['GUEST_INVOICES_VOIDED', 'GUEST_INVOICES_REISSUED']));
    // Exactly one active set, totals = original bill (no double-count).
    const active = prisma.store.filter((r) => r.status === 'issued');
    expect(active).toHaveLength(3);
    expect(active.reduce((s, r) => s + r.grand_total, 0)).toBe(945);

    // Repeat re-issue with same split: idempotent, no new generation.
    const repeat = await guestInvoices.reissueGuestInvoices(
      prisma, 'order-1', { mode: 'equal', count: 3, reason: 'again' }, user,
    );
    expect(repeat.already_issued).toBe(true);
    expect(repeat.generation).toBe(2);
    expect(prisma.store).toHaveLength(5);
  });

  test('cross-tenant void/re-issue 404s', async () => {
    const prisma = guestPrisma();
    const foreign = { id: 'u9', role: 'manager', outlet_id: OUTLET_C, head_office_id: HO_2 };
    await expect(guestInvoices.voidGuestInvoices(prisma, 'order-1', { reason: 'x y z' }, foreign))
      .rejects.toMatchObject({ statusCode: 404 });
    await expect(guestInvoices.reissueGuestInvoices(prisma, 'order-1', { mode: 'equal', count: 2 }, foreign))
      .rejects.toMatchObject({ statusCode: 404 });
  });
});

// ── Variant/addon recipe replace ─────────────────────────────────────────
describe('variant/addon recipe configure (create-or-replace)', () => {
  function recipeDelegates() {
    const state = { recipe: null, ingredients: [] };
    const delegates = {
      itemVariant: {
        findFirst: async () => ({ id: 'var-1', menu_item: { outlet_id: OUTLET_A } }),
      },
      itemAddon: {
        findFirst: async () => ({ id: 'add-1', menu_item: { outlet_id: OUTLET_C } }),
      },
      inventoryItem: {
        findMany: async ({ where }) => where.id.in
          .filter((id) => id.startsWith('inv-'))
          .map((id) => ({ id })),
      },
      recipe: {
        findFirst: async () => state.recipe,
        create: async ({ data }) => {
          state.recipe = { id: 'rec-1', ...data };
          state.ingredients = data.ingredients.create;
          return { ...state.recipe, ingredients: state.ingredients };
        },
        update: async ({ data }) => {
          state.ingredients = data.ingredients.create;
          return { id: 'rec-1', ingredients: state.ingredients };
        },
      },
      recipeIngredient: {
        deleteMany: async () => { state.ingredients = []; return { count: 0 }; },
      },
    };
    delegates.$transaction = async (fn) => fn(delegates);
    return { state, delegates };
  }

  test('second save replaces ingredients instead of unique-violating', async () => {
    const { state, delegates } = recipeDelegates();
    dbMock.__state.delegates = delegates;
    // getDbClient mock spreads delegates; $transaction must be on client.
    const first = await inventory.createVariantRecipe('var-1', {
      ingredients: [{ inventory_item_id: 'inv-dough', quantity: 50, unit: 'g' }],
    }, staffA);
    expect(first.ingredients).toHaveLength(1);

    const second = await inventory.createVariantRecipe('var-1', {
      ingredients: [
        { inventory_item_id: 'inv-dough', quantity: 80, unit: 'g' },
        { inventory_item_id: 'inv-cheese', quantity: 30, unit: 'g' },
      ],
    }, staffA);
    expect(second.ingredients).toHaveLength(2);
    expect(state.ingredients.map((i) => i.quantity)).toEqual([80, 30]);
  });

  test('foreign ingredient id and cross-tenant addon are rejected', async () => {
    const { delegates } = recipeDelegates();
    dbMock.__state.delegates = delegates;
    await expect(inventory.createVariantRecipe('var-1', {
      ingredients: [{ inventory_item_id: 'foreign-item', quantity: 1, unit: 'g' }],
    }, staffA)).rejects.toMatchObject({ statusCode: 404 });
    await expect(inventory.createAddonRecipe('add-1', {
      ingredients: [{ inventory_item_id: 'inv-cheese', quantity: 10, unit: 'g' }],
    }, staffA)).rejects.toMatchObject({ statusCode: 404 });
  });
});
