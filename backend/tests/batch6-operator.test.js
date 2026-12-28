/**
 * Batch 6 Track A — operator-day regression tests.
 * Each test pins a bug found by driving a realistic Ludhiana restaurant day
 * against the real backend (see workspace/msrm/b6-operator-diary.md).
 */
const { buildOrderItems, computeOrderTotals } = require('../src/modules/orders/pricing.service');
const { computeSplit } = require('../src/modules/orders/order.split.service');
const { TENANT_ROLE_DEFS, STAFF_ROLE_MAP } = require('../src/modules/auth/tenant-rbac');
const { updateVariantSchema, updateAddonSchema } = require('../src/modules/menu/menu.validation');
const { recalcOrderTotals } = require('../src/modules/orders/order.service');

const IN = { country_code: 'IN', gst_inclusive: false, state: 'Punjab', default_gst_rate: 5 };

describe('addon tax is per-unit (₹733 vs ₹735 bug)', () => {
  const dal = {
    id: 'dal', name: 'Dal Makhani', base_price: 250, gst_rate: 5, is_available: true,
    variants: [], category: { station: 'KITCHEN' },
    addons: [{ id: 'butter', name: 'Extra Butter', price: 40, is_active: true, addon_group_id: null, addon_group: null }],
  };
  const naan = {
    id: 'naan', name: 'Butter Naan', base_price: 60, gst_rate: 5, is_available: true,
    variants: [], addons: [], category: { station: 'GRILL' },
  };

  test('2x(Dal+Butter) + 2xNaan: subtotal 700, GST 35, grand 735', () => {
    const { orderItemsData, subtotal, tax } = buildOrderItems(
      [
        { menu_item_id: 'dal', quantity: 2, addons: [{ addon_id: 'butter', quantity: 1 }] },
        { menu_item_id: 'naan', quantity: 2 },
      ],
      new Map([['dal', dal], ['naan', naan]]),
      IN,
    );
    expect(subtotal).toBe(700);
    const totals = computeOrderTotals(subtotal, IN, 'IN', tax);
    expect(totals.totalTax).toBe(35);
    expect(totals.cgst).toBe(17.5);
    expect(totals.sgst).toBe(17.5);
    expect(totals.grandTotal).toBe(735);
    expect(orderItemsData[0].item_tax).toBe(29);
  });
});

describe('equal split distributes remainder paise one each', () => {
  test('839 / 3 = 279.67, 279.67, 279.66', () => {
    const { portions } = computeSplit(839, { mode: 'equal', count: 3 });
    expect(portions.map((p) => p.amount)).toEqual([279.67, 279.67, 279.66]);
  });
  test('100 / 3 = 33.34, 33.33, 33.33', () => {
    const { portions } = computeSplit(100, { mode: 'equal', count: 3 });
    expect(portions.map((p) => p.amount)).toEqual([33.34, 33.33, 33.33]);
  });
});

describe('tenant RBAC presets (fresh-install zero-permission bug)', () => {
  const byName = Object.fromEntries(TENANT_ROLE_DEFS.map((d) => [d.name, d.permissions]));
  test('manager and cashier can run POS', () => {
    for (const role of ['manager', 'cashier']) {
      expect(byName[role]).toEqual(expect.arrayContaining(['CREATE_ORDER', 'VIEW_ORDERS', 'MANAGE_PAYMENTS']));
    }
  });
  test('waiter can take orders but cannot take payment or void', () => {
    expect(byName.waiter).toContain('CREATE_ORDER');
    expect(byName.waiter).not.toContain('MANAGE_PAYMENTS');
    expect(byName.waiter).not.toContain('VOID_ORDER');
  });
  test('kitchen staff is KDS-only', () => {
    expect(byName.kitchen_staff).toEqual(['VIEW_ORDERS']);
  });
  test('spoken staff roles map to least-privilege seeded roles', () => {
    expect(STAFF_ROLE_MAP.waiter).toBe('waiter');
    expect(STAFF_ROLE_MAP.chef).toBe('kitchen_staff');
    expect(STAFF_ROLE_MAP.captain).toBe('waiter');
    expect(STAFF_ROLE_MAP.delivery).toBe('delivery_boy');
  });
});

describe('variant/addon PATCH validation strips injected outlet_id', () => {
  test('updateVariantSchema keeps only variant fields', () => {
    const { error, value } = updateVariantSchema.validate(
      { price_addition: 120, outlet_id: '86b45fa1-486d-4533-aab3-634b50b4ac12' },
      { stripUnknown: true },
    );
    expect(error).toBeUndefined();
    expect(value).toEqual({ price_addition: 120 });
  });
  test('updateAddonSchema keeps only addon fields', () => {
    const { error, value } = updateAddonSchema.validate(
      { price: 50, outlet_id: '86b45fa1-486d-4533-aab3-634b50b4ac12' },
      { stripUnknown: true },
    );
    expect(error).toBeUndefined();
    expect(value).toEqual({ price: 50 });
  });
});

describe('tip survives totals recompute (add-items dropped gratuity)', () => {
  test('recalcOrderTotals adds tip on top of rounded base', async () => {
    const tx = {
      orderItem: {
        findMany: async () => [
          { item_total: 99, quantity: 1, gst_rate: 5 },
          { item_total: 49, quantity: 1, gst_rate: 5 },
        ],
      },
    };
    // subtotal 148, GST 7.40, total 155.40 -> grand 155, + tip 20 = 175
    const totals = await recalcOrderTotals(tx, 'order-1', IN, 0, 0, 20);
    expect(totals.subtotal).toBe(148);
    expect(totals.totalTax).toBe(7.4);
    expect(totals.grandTotal).toBe(175);
    expect(totals.tip).toBe(20);
  });
});
