/**
 * Batch 2 (M-P1-4): discount role caps + PIN override, coupon validation /
 * race-safe consumption, modifier group rules with DB pricing.
 */
const policy = require('../src/modules/discounts/discount.policy');
const { buildOrderItems, resolveModifiers } = require('../src/modules/orders/pricing.service');

const OUTLET = '11111111-1111-4111-8111-111111111111';
const OTHER_OUTLET = '99999999-9999-4999-8999-999999999999';

describe('manual discount role caps', () => {
  const caps = policy.DEFAULT_CAPS;
  test('cashier within 10% cap passes, 50% is forbidden with remedy', () => {
    expect(policy.assertManualDiscountAllowed({
      caps, actorRole: 'cashier', discountAmount: 100, subtotal: 1000,
    }).override).toBe(false);
    expect(() => policy.assertManualDiscountAllowed({
      caps, actorRole: 'cashier', discountAmount: 500, subtotal: 1000,
    })).toThrow(/exceeds the 10% cap.*PIN override/);
  });

  test('manager PIN authorises up to manager cap, not beyond', () => {
    const ok = policy.assertManualDiscountAllowed({
      caps, actorRole: 'cashier', authorizerRole: 'manager', discountAmount: 250, subtotal: 1000,
    });
    expect(ok).toMatchObject({ effectiveRole: 'manager', override: true });
    expect(() => policy.assertManualDiscountAllowed({
      caps, actorRole: 'cashier', authorizerRole: 'manager', discountAmount: 500, subtotal: 1000,
    })).toThrow(/30% cap/);
  });

  test('owner is uncapped; unknown role cannot discount; flat amount cap applies', () => {
    expect(policy.assertManualDiscountAllowed({
      caps, actorRole: 'owner', discountAmount: 1000, subtotal: 1000,
    }).cap.max_percent).toBe(100);
    expect(() => policy.assertManualDiscountAllowed({
      caps, actorRole: 'chef', discountAmount: 10, subtotal: 1000,
    })).toThrow(/0% cap/);
    const custom = { cashier: { max_percent: 50, max_amount: 200 } };
    expect(() => policy.assertManualDiscountAllowed({
      caps: custom, actorRole: 'cashier', discountAmount: 250, subtotal: 1000,
    })).toThrow(/200 cap/);
  });

  test('outlet discount_caps setting overrides defaults; malformed JSON ignored', async () => {
    const prisma = {
      outletSetting: {
        findFirst: async () => ({ setting_value: JSON.stringify({ cashier: { max_percent: 15, max_amount: 300 } }) }),
      },
    };
    const loaded = await policy.loadDiscountCaps(prisma, OUTLET);
    expect(loaded.cashier).toEqual({ max_percent: 15, max_amount: 300 });
    expect(loaded.manager.max_percent).toBe(30);

    const bad = { outletSetting: { findFirst: async () => ({ setting_value: '{nope' }) } };
    expect((await policy.loadDiscountCaps(bad, OUTLET)).cashier.max_percent).toBe(10);
  });
});

function couponRow(overrides = {}) {
  return {
    id: 'disc-1', outlet_id: OUTLET, name: 'Festive', code: 'FEST10',
    type: 'percentage', value: 10, min_order_value: 500, max_discount: 150,
    channels: ['pos'], start_date: null, end_date: null,
    is_active: true, is_deleted: false, max_uses: null, max_uses_per_customer: null,
    ...overrides,
  };
}

describe('coupon evaluation (server-side, DB amount)', () => {
  test('percentage with max_discount cap; amount never exceeds subtotal', () => {
    expect(policy.evaluateCoupon(couponRow(), { outletId: OUTLET, orderTotal: 2000 }))
      .toEqual({ valid: true, discountAmount: 150 });
    expect(policy.evaluateCoupon(couponRow({ type: 'flat', value: 5000, max_discount: null }),
      { outletId: OUTLET, orderTotal: 800 })).toEqual({ valid: true, discountAmount: 800 });
  });

  test('expired / not-yet-active / min-order / wrong outlet / wrong channel rejected', () => {
    const past = new Date(Date.now() - 86400000);
    const future = new Date(Date.now() + 86400000);
    expect(policy.evaluateCoupon(couponRow({ end_date: past }), { outletId: OUTLET, orderTotal: 1000 }).message)
      .toMatch(/expired/);
    expect(policy.evaluateCoupon(couponRow({ start_date: future }), { outletId: OUTLET, orderTotal: 1000 }).message)
      .toMatch(/not yet active/);
    expect(policy.evaluateCoupon(couponRow(), { outletId: OUTLET, orderTotal: 100 }).message)
      .toMatch(/Minimum order/);
    expect(policy.evaluateCoupon(couponRow(), { outletId: OTHER_OUTLET, orderTotal: 1000 }).valid).toBe(false);
    expect(policy.evaluateCoupon(couponRow(), { outletId: OUTLET, orderTotal: 1000, channel: 'qr' }).message)
      .toMatch(/channel/);
  });

  test('global and per-customer usage limits; bogo-by-code refused honestly', () => {
    expect(policy.evaluateCoupon(couponRow({ max_uses: 1 }),
      { outletId: OUTLET, orderTotal: 1000, usageCount: 1 }).message).toMatch(/usage limit reached/);
    expect(policy.evaluateCoupon(couponRow({ max_uses_per_customer: 1 }),
      { outletId: OUTLET, orderTotal: 1000, customerUsageCount: 1 }).message).toMatch(/for this customer/);
    expect(policy.evaluateCoupon(couponRow({ type: 'bogo' }),
      { outletId: OUTLET, orderTotal: 1000 }).valid).toBe(false);
  });
});

describe('coupon consumption (transactional, single-use race-safe)', () => {
  function fakeTx(discount, usages) {
    return {
      discount: { findFirst: async () => discount },
      discountUsage: {
        count: async ({ where }) => usages.filter((u) => !u.is_deleted
          && u.discount_id === where.discount_id
          && (!where.customer_id || u.customer_id === where.customer_id)).length,
        findFirst: async ({ where }) => usages.find((u) => !u.is_deleted
          && u.discount_id === where.discount_id && u.order_id === where.order_id) || null,
        create: async ({ data }) => { const row = { id: `u${usages.length + 1}`, is_deleted: false, ...data }; usages.push(row); return row; },
        update: async ({ where, data }) => { const row = usages.find((u) => u.id === where.id); Object.assign(row, data); return row; },
        updateMany: async ({ where, data }) => {
          let count = 0;
          for (const u of usages) {
            if (u.order_id === where.order_id && !u.is_deleted
              && (!where.discount_id?.not || u.discount_id !== where.discount_id.not)) {
              Object.assign(u, data); count += 1;
            }
          }
          return { count };
        },
      },
      $queryRawUnsafe: jest.fn(async () => [{ id: discount.id }]),
    };
  }

  test('consumes once, locks the discount row, second order rejected at max_uses=1', async () => {
    const usages = [];
    const tx = fakeTx(couponRow({ max_uses: 1 }), usages);
    const first = await policy.consumeCoupon(tx, {
      code: 'fest10', outletId: OUTLET, orderId: 'order-1', orderTotal: 1000,
    });
    expect(first.discountAmount).toBe(100);
    expect(tx.$queryRawUnsafe).toHaveBeenCalledWith(
      expect.stringContaining('FOR UPDATE'), 'disc-1',
    );
    await expect(policy.consumeCoupon(tx, {
      code: 'FEST10', outletId: OUTLET, orderId: 'order-2', orderTotal: 1000,
    })).rejects.toThrow(/usage limit reached/);
    expect(usages).toHaveLength(1);
  });

  test('re-applying to the same order is idempotent; release frees the use', async () => {
    const usages = [];
    const tx = fakeTx(couponRow({ max_uses: 1 }), usages);
    await policy.consumeCoupon(tx, { code: 'FEST10', outletId: OUTLET, orderId: 'o1', orderTotal: 1000 });
    await policy.consumeCoupon(tx, { code: 'FEST10', outletId: OUTLET, orderId: 'o1', orderTotal: 1000 });
    expect(usages.filter((u) => !u.is_deleted)).toHaveLength(1);
    await policy.releaseCouponUsage(tx, 'o1');
    const again = await policy.consumeCoupon(tx, {
      code: 'FEST10', outletId: OUTLET, orderId: 'o2', orderTotal: 1000,
    });
    expect(again.discountAmount).toBe(100);
  });

  test('per-customer limit enforced at consumption', async () => {
    const usages = [{ id: 'u0', discount_id: 'disc-1', order_id: 'old', customer_id: 'cust-1', is_deleted: false }];
    const tx = fakeTx(couponRow({ max_uses_per_customer: 1 }), usages);
    await expect(policy.consumeCoupon(tx, {
      code: 'FEST10', outletId: OUTLET, orderId: 'o9', customerId: 'cust-1', orderTotal: 1000,
    })).rejects.toThrow(/for this customer/);
  });
});

describe('modifier rules (required/min/max, DB price)', () => {
  const group = {
    id: 'g1', name: 'Spice level', min_selection: 1, max_selection: 1, is_required: true, is_active: true,
  };
  const extras = {
    id: 'g2', name: 'Extras', min_selection: 0, max_selection: 2, is_required: false, is_active: true,
  };
  const item = {
    id: 'item-1', name: 'Biryani', base_price: 300, is_available: true, gst_rate: 5,
    variants: [], category: { station: 'KITCHEN' },
    addons: [
      { id: 'a1', name: 'Mild', price: 0, is_active: true, addon_group_id: 'g1', addon_group: group },
      { id: 'a2', name: 'Hot', price: 0, is_active: true, addon_group_id: 'g1', addon_group: group },
      { id: 'a3', name: 'Raita', price: 40, is_active: true, addon_group_id: 'g2', addon_group: extras },
      { id: 'a4', name: 'Salad', price: 30, is_active: true, addon_group_id: 'g2', addon_group: extras },
      { id: 'a5', name: 'Papad', price: 20, is_active: true, addon_group_id: 'g2', addon_group: extras },
      { id: 'a6', name: 'Old', price: 10, is_active: false, addon_group_id: 'g2', addon_group: extras },
    ],
  };

  test('required group missing / over max / duplicate / inactive rejected', () => {
    expect(() => resolveModifiers(item, [])).toThrow(/at least 1.*Spice level/);
    expect(() => resolveModifiers(item, [{ addon_id: 'a1' }, { addon_id: 'a2' }]))
      .toThrow(/at most 1.*Spice level/);
    expect(() => resolveModifiers(item, [{ addon_id: 'a1' }, { addon_id: 'a3' }, { addon_id: 'a4' }, { addon_id: 'a5' }]))
      .toThrow(/at most 2.*Extras/);
    expect(() => resolveModifiers(item, [{ addon_id: 'a1' }, { addon_id: 'a1' }]))
      .toThrow(/Duplicate modifier/);
    expect(() => resolveModifiers(item, [{ addon_id: 'a1' }, { addon_id: 'a6' }]))
      .toThrow(/not available/);
    expect(() => resolveModifiers(item, [{ addon_id: 'a1' }, { addon_id: 'nope' }]))
      .toThrow(/Addon not found/);
  });

  test('valid selection priced from DB, client price ignored end-to-end', () => {
    const { orderItemsData, subtotal } = buildOrderItems(
      [{
        menu_item_id: 'item-1', quantity: 2,
        addons: [{ addon_id: 'a2', quantity: 1, price: 9999 }, { addon_id: 'a3', quantity: 1, price: 1 }],
      }],
      new Map([['item-1', item]]),
      { country_code: 'IN', gst_inclusive: false, state: 'PB', default_gst_rate: 5 },
    );
    // (300 base + 0 hot + 40 raita) x2 — client prices never read.
    expect(subtotal).toBe(680);
    expect(orderItemsData[0].addons_total).toBe(40);
    expect(orderItemsData[0].addons.map((a) => a.price)).toEqual([0, 40]);
  });
});
