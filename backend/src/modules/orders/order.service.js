/**
 * @fileoverview Order service — creates orders, manages items, generates KOTs, processes payments.
 * Region-aware tax engine: AU 10% GST inclusive, IN multi-slab GST exclusive.
 * @module modules/orders/order.service
 */

const { getDbClient } = require('../../config/database');
const { getIO } = require('../../socket/index');
const logger = require('../../config/logger');
const { NotFoundError, BadRequestError, ForbiddenError, ConflictError } = require('../../utils/errors');
const { generateOrderNumber, parsePagination, getFinancialYear, generateInvoiceNumber: formatInvoiceNumber } = require('../../utils/helpers');
const { calculateItemTax } = require('./tax.service');
const { round2 } = require('../../utils/money');
const { resolveOutletTaxConfig } = require('../../utils/outlet');
const { buildOrderItems, computeOrderTotals, computeGrandTotal, resolveModifiers } = require('./pricing.service');
const discountPolicy = require('../discounts/discount.policy');
const customerService = require('../customers/customer.service');
const { sendOrderReadySms } = require('../../utils/sms.service');
const autoFreeService = require('./autofree.service');
const { deductInventoryForOrder } = require('../inventory/inventory-deduction.service');
const eodService = require('../reports/eod.service');
const { assertOwned, actorFromOutletArg } = require('../../utils/tenant-scope');

/**
 * Fetch the tax configuration for an outlet by reading its HeadOffice settings.
 * Returns the outletConfig shape expected by calculateItemTax.
 * @param {object} prismaClient - Prisma client (or transaction)
 * @param {string} outletId - Outlet UUID
 * @returns {Promise<{country_code: string, gst_inclusive: boolean, state: string, currency: string}>}
 */
async function getOutletTaxConfig(prismaClient, outletId) {
  const outlet = await prismaClient.outlet.findFirst({
    where: { id: outletId, is_deleted: false },
    select: { state: true, country: true, currency: true, head_office: { select: { country_code: true, region: true, gst_inclusive: true, currency: true } } },
  });
  if (!outlet) return { country_code: 'IN', gst_inclusive: false, state: '', currency: 'INR', default_gst_rate: 5 };

  // Detect country from EVERY available signal so the backend never disagrees with the
  // frontend (which keys off head_office.region). Self-signup historically set region but
  // left country_code null — without region here the backend would treat an AU outlet as
  // exclusive and add GST on top, while the UI showed inclusive prices. Any AU signal wins.
  const hoCountry = outlet.head_office?.country_code;
  const isAU = hoCountry === 'AU' || outlet.head_office?.region === 'AU'
    || outlet.currency === 'AUD' || outlet.head_office?.currency === 'AUD'
    || outlet.country === 'Australia';
  // ANY AU signal must win — a head office mis-seeded with country_code='IN' was
  // overriding a genuinely Australian outlet (currency AUD, country Australia),
  // producing CGST/SGST 5% splits on AU bills instead of a single 10% GST.
  const countryCode = isAU ? 'AU' : (hoCountry || 'IN');
  // AU GST is inclusive by law — always true for AU regardless of DB default
  // (Prisma defaults gst_inclusive to false; ?? won't override false, only null/undefined)
  const gstInclusive = isAU ? true : (outlet.head_office?.gst_inclusive ?? false);
  const currency = outlet.head_office?.currency || outlet.currency || 'INR';
  // Default GST rate to apply when a menu item has no gst_rate configured (0 or null)
  // AU: 10% mandatory, IN: 5% restaurant food (standard slab)
  const defaultGstRate = countryCode === 'AU' ? 10 : 5;

  return {
    country_code: countryCode,
    gst_inclusive: gstInclusive,
    state: outlet.state || '',
    currency,
    default_gst_rate: defaultGstRate,
  };
}

// computeGrandTotal is imported from ./pricing.service (single source of truth,
// reused by both this module and the pure pricing helpers).

/**
 * Atomically allocate the next per-outlet, per-day order sequence.
 *
 * Replaces the racy `prisma.order.count() + 1` that ran OUTSIDE the transaction
 * (concurrent orders collided on daily_sequence). Mirrors the atomic upsert
 * pattern used by generateInvoiceNumber. MUST be called inside the order
 * transaction so the increment and the order insert commit together.
 *
 * Falls back to the legacy count()+1 if the counter table is unavailable (e.g.
 * before the migration is applied), so nothing breaks pre-migration.
 *
 * @param {object} tx - Prisma transaction client
 * @param {string} outletId - Outlet UUID
 * @param {Date} [now=new Date()] - Reference time (its UTC date keys the counter)
 * @returns {Promise<number>} Next daily sequence (>= 1)
 */
async function nextDailySequence(tx, outletId, now = new Date()) {
  // Key on the UTC date so it matches generateOrderNumber's date component.
  const day = now.toISOString().slice(0, 10);
  // UTC day bounds → index-friendly range scan on orders(outlet_id, created_at),
  // and identical bucketing to order_number's UTC date component.
  const startMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const dayStart = new Date(startMs).toISOString();
  const dayEnd = new Date(startMs + 86400000).toISOString();
  try {
    // Atomically allocate the next sequence, FLOORED at today's true high-water
    // mark. order_number is derived deterministically from this value
    // (`${code}-${YYYYMMDD}-${seq}`) and is globally @unique, so a blind counter+1
    // re-emits an existing order_number — and the duplicate-key error rolls back
    // the whole order tx, reverting the increment and wedging the counter forever
    // — whenever the counter lags the real max (e.g. it was seeded from COUNT()
    // while soft-deleted/cancelled orders left gaps). GREATEST(counter+1,
    // MAX(daily_sequence)+1, COUNT(*)+1) can never return an already-used seq, so
    // a lagging counter self-heals on the next order instead of erroring forever.
    // The `counter.seq + 1` term is the race-safe primary (serialized by the row
    // lock on ON CONFLICT); the floor CTE is the self-heal for a stale counter.
    const rows = await tx.$queryRawUnsafe(
      `WITH floor AS (
         SELECT GREATEST(COALESCE(MAX(daily_sequence), 0), COUNT(*)) + 1 AS n
         FROM orders
         WHERE outlet_id = $1::uuid
           AND created_at >= $3::timestamptz AND created_at < $4::timestamptz
       )
       INSERT INTO outlet_daily_counters (outlet_id, day, seq)
       SELECT $1::uuid, $2, GREATEST(1, floor.n) FROM floor
       ON CONFLICT (outlet_id, day) DO UPDATE
         SET seq = GREATEST(outlet_daily_counters.seq + 1, EXCLUDED.seq)
       RETURNING seq`,
      outletId, day, dayStart, dayEnd,
    );
    return Number(rows[0].seq);
  } catch (err) {
    // Last-resort fallback (counter table genuinely unavailable). Use the
    // MAX(daily_sequence)/COUNT high-water mark — NOT the legacy count()+1, which
    // under-counted when soft-deleted orders left gaps and produced the duplicate
    // order_number in the first place. Non-transactional client: a failed upsert
    // above marks `tx` aborted, so any further `tx` query would itself error.
    logger.warn('OutletDailyCounter upsert failed — falling back to MAX(daily_sequence)+1', { error: err.message });
    const prisma = getDbClient();
    const rows = await prisma.$queryRawUnsafe(
      `SELECT GREATEST(COALESCE(MAX(daily_sequence), 0), COUNT(*)) + 1 AS n
       FROM orders
       WHERE outlet_id = $1::uuid
         AND created_at >= $2::timestamptz AND created_at < $3::timestamptz`,
      outletId, dayStart, dayEnd,
    );
    return Number(rows[0].n);
  }
}

/**
 * Build the socket payload broadcast to the /kitchen namespace for a new KOT.
 * Shared by generateKOT and punchKOT so both emit byte-identical shapes.
 *
 * @param {object} kot - Created KOT row (id, kot_number, station)
 * @param {object} order - { outlet_id, id, order_number, order_type, table_id }
 * @param {Array} items - The KOT's items (name, variant_name, quantity, notes, addons)
 * @returns {object} Socket payload for the 'new_kot' event
 */
function buildKotSocketPayload(kot, order, items) {
  return {
    id: kot.id,
    kot_number: kot.kot_number,
    station: kot.station,
    status: 'pending',
    outlet_id: order.outlet_id,
    order_id: order.id,
    order_number: order.order_number,
    order_type: order.order_type,
    table_id: order.table_id,
    items_count: items.length,
    kot_items: items.map((item) => ({
      order_item: {
        name: item.name,
        variant_name: item.variant_name,
        quantity: item.quantity,
        notes: item.notes,
        addons: item.addons?.map((a) => ({ name: a.name })) || [],
      },
    })),
  };
}

/**
 * Recalculate tax totals for all items on an order using the proper tax engine.
 * Used by addItemsToOrder and mergeOrder.
 * @param {object} tx - Prisma transaction client
 * @param {string} orderId - Order UUID
 * @param {object} taxConfig - From getOutletTaxConfig
 * @returns {Promise<{subtotal:number, cgst:number, sgst:number, igst:number, totalTax:number, totalAmount:number, grandTotal:number, roundOff:number}>}
 */
async function recalcOrderTotals(tx, orderId, taxConfig, discountAmount = 0, loyaltyAmount = 0, tipAmount = 0) {
  const allItems = await tx.orderItem.findMany({
    where: { order_id: orderId, is_deleted: false },
  });

  let subtotalPaise = 0;
  for (const oi of allItems) subtotalPaise += Math.round(Number(oi.item_total) * 100);
  const subtotal = subtotalPaise / 100;

  // Preserve any order-level discount/loyalty across a totals recompute — adding
  // items (or merging) must NOT silently drop a discount already on the order,
  // which would over-charge the guest and tax the un-discounted base. Clamp so
  // the total can never go negative and spread the reduction proportionally
  // across the taxable base so GST is charged on the post-discount amount
  // (mirrors the apply-discount path's recomputeOrderWithDiscount).
  const discount = Math.min(Math.max(Number(discountAmount) || 0, 0), subtotal);
  const loyalty = Math.min(Math.max(Number(loyaltyAmount) || 0, 0), Math.max(subtotal - discount, 0));
  const reduction = discount + loyalty;
  const factor = subtotal > 0 ? Math.max(subtotal - reduction, 0) / subtotal : 0;

  let totalCgstPaise = 0;
  let totalSgstPaise = 0;
  let totalIgstPaise = 0;
  let totalTaxPaise = 0;

  for (const oi of allItems) {
    const qty = Number(oi.quantity) || 1;
    const itemTotal = Number(oi.item_total);

    // AU GST is a uniform 10% — never let an Indian per-item slab (e.g. a menu
    // item seeded with gst_rate=5) leak into an Australian bill.
    const gstRate = taxConfig.country_code === 'AU'
      ? (taxConfig.default_gst_rate || 10)
      : (Number(oi.gst_rate) || taxConfig.default_gst_rate || 0);
    const discountedUnitBase = (itemTotal * factor) / qty;
    const tax = calculateItemTax(
      { base_price: discountedUnitBase, quantity: qty, gst_rate: gstRate, is_inclusive: taxConfig.gst_inclusive },
      { country_code: taxConfig.country_code, state: taxConfig.state }
    );

    totalCgstPaise += Math.round(tax.cgst * 100);
    totalSgstPaise += Math.round(tax.sgst * 100);
    totalIgstPaise += Math.round(tax.igst * 100);
    totalTaxPaise += Math.round(tax.total_tax * 100);
  }

  const totalCgst = totalCgstPaise / 100;
  const totalSgst = totalSgstPaise / 100;
  const totalIgst = totalIgstPaise / 100;
  const totalTax = totalTaxPaise / 100;

  const taxableAmount = round2(Math.max(subtotal - reduction, 0));

  let totalAmount;
  if (taxConfig.gst_inclusive) {
    // Price already includes tax — total is just the (discounted) taxable base.
    totalAmount = taxableAmount;
  } else {
    totalAmount = round2(taxableAmount + totalTax);
  }

  const { grandTotal: baseGrandTotal, roundOff } = computeGrandTotal(totalAmount, taxConfig.country_code);
  // Tip sits on top of the rounded base (mirrors addTip) and must survive
  // every recompute — add-items/merge previously dropped it silently.
  const tip = round2(Math.max(Number(tipAmount) || 0, 0));
  const grandTotal = round2(baseGrandTotal + tip);

  return { subtotal, discount, loyalty, tip, taxableAmount, cgst: totalCgst, sgst: totalSgst, igst: totalIgst, totalTax, totalAmount: round2(totalAmount + tip), grandTotal, roundOff };
}

/**
 * Generates the next invoice number for an outlet by incrementing its sequence.
 * @param {object} tx - Prisma transaction client
 * @param {string} outletId - Outlet UUID
 * @returns {Promise<string>} Formatted invoice number
 */
async function generateInvoiceNumber(tx, outletId) {
  const fy = getFinancialYear();
  const sequence = await tx.invoiceSequence.upsert({
    where: { outlet_id_financial_year: { outlet_id: outletId, financial_year: fy } },
    update: { last_sequence: { increment: 1 } },
    create: { outlet_id: outletId, financial_year: fy, last_sequence: 1 },
  });

  const outlet = await tx.outlet.findUnique({ where: { id: outletId }, select: { code: true } });
  return formatInvoiceNumber(fy, outlet.code, sequence.last_sequence);
}


/**
 * Resolves a PIN to the highest manager/owner role it holds at an outlet.
 * Returns null when no PIN was supplied; throws when a supplied PIN is bad.
 */
async function authorizerRoleFromPin(prisma, managerPin, outletId) {
  if (!managerPin) return null;
  const manager = await authorizeManagerPin(prisma, managerPin, outletId);
  const roles = (manager.user?.user_roles || []).map((ur) => ur.role?.name).filter(Boolean);
  roles.sort((a, b) => discountPolicy.roleRank(b) - discountPolicy.roleRank(a));
  return { role: roles[0] || 'manager', user_id: manager.user_id };
}

/**
 * Resolves the discount for a new order (createOrder / punchKOT) BEFORE the
 * write transaction, so totals can be computed. Coupon amount comes from
 * the DB row (client type/value ignored); manual discounts are role-capped
 * with optional manager-PIN override. Coupon consumption itself happens
 * inside the order transaction via discountPolicy.consumeCoupon.
 *
 * @param {object} prisma
 * @param {object} data - { outlet_id, customer_id, discount_type, discount_value,
 *   discount_reason, coupon_code, manager_pin, source }
 * @param {number} subtotal
 * @param {object|null} actor - req.user ({ id, role }); null = public/legacy
 * @returns {Promise<{amount:number, type:string|null, value:number, reason:string|null,
 *   couponCode:string|null, audit:object|null}>}
 */
async function resolveNewOrderDiscount(prisma, data, subtotal, actor) {
  const couponCode = data.coupon_code ? String(data.coupon_code).trim().toUpperCase() : null;
  if (couponCode) {
    const result = await discountPolicy.validateCouponCode(prisma, {
      code: couponCode,
      outletId: data.outlet_id,
      orderTotal: subtotal,
      customerId: data.customer_id || null,
      channel: data.source === 'qr' ? 'qr' : 'pos',
    });
    if (!result.valid) throw new BadRequestError(result.message);
    return {
      amount: result.discountAmount,
      type: result.discount.type,
      value: Number(result.discount.value),
      reason: data.discount_reason || `Coupon: ${couponCode}`,
      couponCode,
      discountId: result.discount.id,
      audit: { kind: 'coupon', code: couponCode, discount_id: result.discount.id },
    };
  }

  let amount = 0;
  if (data.discount_type === 'percentage') {
    amount = subtotal * (Math.min(Number(data.discount_value) || 0, 100) / 100);
  } else if (data.discount_type === 'flat') {
    amount = Number(data.discount_value) || 0;
  }
  amount = round2(Math.min(Math.max(amount, 0), subtotal));
  if (amount <= 0) {
    return { amount: 0, type: null, value: 0, reason: null, couponCode: null, discountId: null, audit: null };
  }
  if (!data.discount_reason || String(data.discount_reason).trim().length < 3) {
    throw new BadRequestError('A discount reason is required');
  }
  const authorizer = await authorizerRoleFromPin(prisma, data.manager_pin, data.outlet_id);
  const caps = await discountPolicy.loadDiscountCaps(prisma, data.outlet_id);
  const check = discountPolicy.assertManualDiscountAllowed({
    caps,
    actorRole: actor?.role,
    authorizerRole: authorizer?.role,
    discountAmount: amount,
    subtotal,
  });
  return {
    amount,
    type: data.discount_type,
    value: Number(data.discount_value) || 0,
    reason: data.discount_reason,
    couponCode: null,
    discountId: null,
    audit: {
      kind: 'manual',
      actor_role: actor?.role || null,
      effective_role: check.effectiveRole,
      override: check.override,
      authorized_by: authorizer?.user_id || null,
      cap_percent: check.cap.max_percent,
    },
  };
}

/**
 * Order totals with a discount spread over the taxable base (GST charged
 * post-discount). Shared by createOrder and punchKOT — punchKOT previously
 * ignored cart discounts entirely and overcharged.
 */
function totalsWithDiscount(orderItemsData, subtotal, discountAmount, taxCfg, countryCode, tax) {
  if (!(discountAmount > 0)) {
    return computeOrderTotals(subtotal, taxCfg, countryCode, tax);
  }
  const factor = subtotal > 0 ? Math.max(subtotal - discountAmount, 0) / subtotal : 0;
  let cgstPaise = 0, sgstPaise = 0, igstPaise = 0, totalTaxPaise = 0;
  for (const oi of orderItemsData) {
    const qty = Number(oi.quantity) || 1;
    const discountedUnitBase = (Number(oi.item_total) * factor) / qty;
    const rate = taxCfg.country_code === 'AU' ? (taxCfg.default_gst_rate || 10) : oi.gst_rate;
    const t = calculateItemTax(
      { base_price: discountedUnitBase, quantity: qty, gst_rate: rate, is_inclusive: taxCfg.gst_inclusive },
      taxCfg,
    );
    cgstPaise += Math.round(t.cgst * 100);
    sgstPaise += Math.round(t.sgst * 100);
    igstPaise += Math.round(t.igst * 100);
    totalTaxPaise += Math.round(t.total_tax * 100);
  }
  const totalTax = totalTaxPaise / 100;
  const discountedSubtotal = round2(Math.max(subtotal - discountAmount, 0));
  const totalAmount = taxCfg.gst_inclusive ? discountedSubtotal : round2(discountedSubtotal + totalTax);
  const { grandTotal, roundOff } = computeGrandTotal(totalAmount, countryCode);
  return {
    cgst: cgstPaise / 100, sgst: sgstPaise / 100, igst: igstPaise / 100,
    totalTax, totalAmount, grandTotal, roundOff,
  };
}

/**
 * Inside the order transaction: consume the coupon (race-safe) and write
 * the discount audit row. No-op for no-discount orders.
 */
async function persistOrderDiscount(tx, order, resolved, actorId) {
  if (!resolved || !(resolved.amount > 0)) return;
  if (resolved.couponCode) {
    await discountPolicy.consumeCoupon(tx, {
      code: resolved.couponCode,
      outletId: order.outlet_id,
      orderId: order.id,
      customerId: order.customer_id || null,
      orderTotal: Number(order.subtotal),
      channel: order.source === 'qr' ? 'qr' : 'pos',
    });
  }
  await tx.auditLog.create({
    data: {
      user_id: actorId || null,
      outlet_id: order.outlet_id,
      action: resolved.couponCode ? 'COUPON_APPLIED' : 'DISCOUNT_APPLIED',
      entity_type: 'order',
      entity_id: order.id,
      new_values: {
        discount_amount: resolved.amount,
        discount_type: resolved.type,
        discount_value: resolved.value,
        discount_reason: resolved.reason,
        coupon_code: resolved.couponCode,
        ...resolved.audit,
      },
    },
  });
}

/**
 * Creates a new order with items, calculates totals and taxes.
 * @param {object} data - Order data including items array
 * @param {string} staffId - Staff user ID creating the order
 * @returns {Promise<object>} Complete order with items and totals
 */
async function createOrder(data, staffId, actor = null) {
  const prisma = getDbClient();

  try {
    const outlet = await prisma.outlet.findFirst({
      where: { id: data.outlet_id, is_deleted: false, is_active: true },
      include: { head_office: { select: { country_code: true, region: true, gst_inclusive: true, currency: true } } },
    });
    if (!outlet) throw new NotFoundError('Outlet not found or inactive');
    await eodService.assertBusinessDayOpen(prisma, data.outlet_id);

    // Tax config for this outlet (shared detection — see utils/outlet)
    const outletTaxConfig = resolveOutletTaxConfig(outlet);
    const { country_code: countryCode, gst_inclusive: gstInclusive } = outletTaxConfig;

    if (data.table_id) {
      const table = await prisma.table.findFirst({
        where: { id: data.table_id, outlet_id: data.outlet_id, is_deleted: false },
      });
      if (!table) throw new NotFoundError('Table not found');
      if (table.status === 'occupied' && table.current_order_id) {
        throw new BadRequestError('Table is already occupied. Use add items to existing order.');
      }
    } else if ((data.order_type || 'dine_in') === 'dine_in') {
      // Table is mandatory for dine-in orders only when the outlet enables it.
      const setting = await prisma.outletSetting.findFirst({
        where: { outlet_id: data.outlet_id, setting_key: 'require_table_for_dine_in' },
        select: { setting_value: true },
      });
      const requireTable = setting?.setting_value === 'true';
      if (requireTable) {
        throw new BadRequestError('Please select a table before placing a dine-in order.');
      }
    }

    const menuItemIds = data.items.map((i) => i.menu_item_id);
    const menuItems = await prisma.menuItem.findMany({
      where: { id: { in: menuItemIds }, outlet_id: data.outlet_id, is_deleted: false },
      include: { variants: { where: { is_deleted: false } }, addons: { where: { is_deleted: false }, include: { addon_group: true } }, category: { select: { station: true } } },
    });
    const menuItemMap = new Map(menuItems.map((mi) => [mi.id, mi]));

    // Build items + per-item tax (shared pure pricing engine).
    // Pass customer_state for inter-state detection (IN only).
    const taxCfg = { ...outletTaxConfig, customer_state: data.delivery_address_state || '' };
    const { orderItemsData, subtotal, tax } = buildOrderItems(data.items, menuItemMap, taxCfg);

    // Cart-level discount: coupon amount from DB / manual role-capped with
    // optional manager-PIN override (discount.policy). Tax recomputed on
    // the discounted base via the shared helper.
    const resolvedDiscount = await resolveNewOrderDiscount(prisma, data, subtotal, actor);
    const discountAmount = resolvedDiscount.amount;
    const {
      cgst: totalCgst, sgst: totalSgst, igst: totalIgst,
      totalTax, totalAmount, grandTotal, roundOff,
    } = totalsWithDiscount(orderItemsData, subtotal, discountAmount, taxCfg, countryCode, tax);

    let orderNumber;
    const order = await prisma.$transaction(async (tx) => {
      // Atomic per-outlet/day sequence (race-safe — runs inside the tx).
      const dailySequence = await nextDailySequence(tx, data.outlet_id);
      orderNumber = generateOrderNumber(outlet.code, dailySequence);

      const newOrder = await tx.order.create({
        data: {
          outlet_id: data.outlet_id,
          order_number: orderNumber,
          order_type: data.order_type || 'dine_in',
          status: data.status || 'created',
          table_id: data.table_id || null,
          customer_id: data.customer_id || null,
          customer_name: data.customer_name ? String(data.customer_name).slice(0, 150) : null,
          customer_phone: data.customer_phone ? String(data.customer_phone).slice(0, 15) : null,
          staff_id: staffId,
          subtotal,
          taxable_amount: round2(Math.max(subtotal - discountAmount, 0)),
          discount_amount: discountAmount,
          covers: Math.max(parseInt(data.covers, 10) || 0, 0),
          ...(discountAmount > 0 ? {
            discount_type: resolvedDiscount.type,
            discount_value: resolvedDiscount.value,
            discount_reason: resolvedDiscount.reason,
            coupon_code: resolvedDiscount.couponCode,
            discount_id: resolvedDiscount.discountId,
          } : {}),
          cgst: round2(totalCgst),
          sgst: round2(totalSgst),
          igst: round2(totalIgst),
          total_tax: round2(totalTax),
          total_amount: round2(totalAmount),
          round_off: round2(roundOff),
          grand_total: grandTotal,
          source: data.source || 'pos',
          notes: data.notes || null,
          daily_sequence: dailySequence,
        },
      });

      // Items must be created individually to map addons to their new ids;
      // all addon rows are then flushed in a single createMany.
      const allAddonRows = [];
      for (const oi of orderItemsData) {
        const createdItem = await tx.orderItem.create({
          data: {
            order_id: newOrder.id,
            menu_item_id: oi.menu_item_id,
            variant_id: oi.variant_id,
            name: oi.name,
            variant_name: oi.variant_name,
            quantity: oi.quantity,
            unit_price: oi.unit_price,
            variant_price: oi.variant_price,
            addons_total: oi.addons_total,
            item_total: oi.item_total,
            gst_rate: oi.gst_rate,
            item_tax: oi.item_tax,
            kitchen_station: oi.kitchen_station,
            notes: oi.notes,
          },
        });

        if (oi.addons.length > 0) {
          for (const a of oi.addons) allAddonRows.push({ ...a, order_item_id: createdItem.id });
        }
      }
      if (allAddonRows.length > 0) {
        await tx.orderItemAddon.createMany({ data: allAddonRows });
      }

      await tx.orderStatusHistory.create({
        data: { order_id: newOrder.id, from_status: null, to_status: data.status || 'created', changed_by: staffId },
      });

      await persistOrderDiscount(tx, newOrder, resolvedDiscount, staffId);

      // Dine-in table seize INSIDE the transaction so two concurrent orders
      // cannot grab the same table (M7). The conditional updateMany only matches
      // while the table is still free; count === 0 means a concurrent order won
      // the race, so the losing order throws and the whole transaction rolls back.
      if (data.table_id) {
        const seized = await tx.table.updateMany({
          where: { id: data.table_id, current_order_id: null, status: { not: 'occupied' } },
          data: {
            status: 'occupied', current_order_id: newOrder.id,
            ...(data.covers ? { covers: Math.max(parseInt(data.covers, 10) || 0, 0) } : {}),
          },
        });
        if (seized.count === 0) {
          throw new ConflictError('Table is already occupied. Use add items to existing order.');
        }
      }

      return newOrder;
    }, {
      // Same headroom as punchKOT: a large ticket does one insert per item inside
      // this interactive tx; don't let Prisma's default 5s ceiling abort it → 500.
      maxWait: 8000,
      timeout: 20000,
    });

    // Emit socket in background — don't block the HTTP response
    setImmediate(async () => {
      try {
        if ((data.status || 'created') !== 'pending') {
          const io = getIO();
          if (io) {
            const fullOrder = await getOrderById(order.id);
            io.of('/orders').to(`outlet:${data.outlet_id}`).emit('new_order', fullOrder);
            if (data.table_id) {
              io.of('/orders').to(`outlet:${data.outlet_id}`).emit('table_status_change', {
                table_id: data.table_id, status: 'occupied', order_id: order.id,
              });
            }
          }
        }
      } catch (e) {
        logger.warn('Socket emit failed after createOrder', { error: e.message });
      }
    });

    logger.info('Order created', { orderId: order.id, orderNumber, outlet: outlet.code });
    // Return just the fields callers actually need — skips the expensive getOrderById JOIN
    return {
      id: order.id,
      order_number: orderNumber,
      grand_total: grandTotal,
      subtotal,
      taxable_amount: round2(Math.max(subtotal - discountAmount, 0)),
      discount_amount: discountAmount,
      cgst: round2(totalCgst), sgst: round2(totalSgst), igst: round2(totalIgst),
      total_tax: round2(totalTax),
      total_amount: round2(totalAmount),
      round_off: round2(roundOff),
      status: data.status || 'created',
      outlet_id: data.outlet_id,
      table_id: data.table_id || null,
    };
  } catch (error) {
    if (error instanceof NotFoundError || error instanceof BadRequestError || error instanceof ConflictError) throw error;
    logger.error('Create order failed', { error: error.message });
    throw error;
  }
}

/**
 * Retrieves a full order with all items, addons, status history, and payments.
 * @param {string} orderId - Order UUID
 * @param {string} [outletId] - Optional outlet UUID for scoped access (non-super_admin callers)
 * @returns {Promise<object>} Complete order object
 */
async function getOrderById(orderId, outletId = null) {
  const prisma = getDbClient();
  try {
    const where = { id: orderId, is_deleted: false };
    if (outletId) where.outlet_id = outletId;
    const order = await prisma.order.findFirst({
      where,
      include: {
        // Full header fields so a receipt/bill rendered from this order carries the
        // outlet's address, contact and tax IDs (GSTIN for IN, ABN for AU) — not just
        // the name. Used by the Order History "Print Receipt" flow and POS bill print.
        outlet: { select: {
          id: true, name: true, code: true, gstin: true, currency: true,
          address_line1: true, address_line2: true, city: true, state: true, pincode: true,
          phone: true, email: true, fssai_number: true, abn: true, acn: true,
          bill_header: true, bill_footer: true,
        } },
        table: { select: { id: true, table_number: true } },
        customer: { select: { id: true, full_name: true, phone: true } },
        staff: { select: { id: true, full_name: true } },
        order_items: {
          where: { is_deleted: false },
          include: { addons: true, variant: { select: { name: true } } },
          orderBy: { created_at: 'asc' },
        },
        status_history: { orderBy: { created_at: 'asc' } },
        kots: { include: { kot_items: true }, orderBy: { created_at: 'asc' } },
        payments: { where: { is_deleted: false } },
      },
    });
    if (!order) throw new NotFoundError('Order not found');
    return order;
  } catch (error) {
    if (error instanceof NotFoundError) throw error;
    throw error;
  }
}

/**
 * Lists orders with filtering and pagination.
 * @param {string} outletId - Outlet UUID
 * @param {object} query - Filter params
 * @returns {Promise<{orders: object[], total: number, page: number, limit: number}>}
 */
async function listOrders(outletId, query = {}) {
  const prisma = getDbClient();
  try {
    const { page, limit, offset, sort: rawSort, order: sortOrder } = parsePagination(query);
    const ALLOWED_SORTS = ['created_at', 'grand_total', 'status', 'order_number', 'updated_at', 'order_type'];
    const sort = ALLOWED_SORTS.includes(rawSort) ? rawSort : 'created_at';
    const where = { outlet_id: outletId, is_deleted: false };

    if (query.status) {
      if (typeof query.status === 'string' && query.status.includes(',')) {
        where.status = { in: query.status.split(',') };
      } else {
        where.status = query.status;
      }
    }
    // "Active" orders for the Live Orders screen: every order still in play — dine-in,
    // takeaway or delivery, paid or not — that isn't fully done. The trigger that removes
    // an order from this list depends on the order type:
    //   • Takeaway / delivery → leaves when the KITCHEN hands it over (all KOTs
    //     served/completed), regardless of payment. Collecting payment must NOT clear it;
    //     money owed is tracked separately in Collect Payments / open bills. A prepaid
    //     takeaway therefore stays here until the kitchen serves/pickup is done.
    //   • Dine-in (and anything else) → the table/tab stays active until it's BOTH settled
    //     (paid) AND the kitchen work is finished, so a served-but-unpaid table doesn't vanish.
    const explicitStatus = where.status;
    if (query.running === 'true' || query.running === true) {
      // 'completed' and 'refunded' are TERMINAL (order finished / closed). Exclude them up
      // front so a finished-but-unpaid order can't leak back in via the is_paid:false leg below.
      where.status = { notIn: ['cancelled', 'voided', 'completed', 'refunded'] };
      const kitchenStillWorking = { kots: { some: { is_deleted: false, status: { notIn: ['served', 'completed'] } } } };
      where.OR = [
        {
          // Takeaway / delivery: payment-independent. Stays while the kitchen still has work,
          // or while it's an open draft not yet sent to the kitchen (no live KOTs, unpaid).
          order_type: { in: ['takeaway', 'delivery'] },
          OR: [
            kitchenStillWorking,
            { AND: [{ is_paid: false }, { kots: { none: { is_deleted: false } } }] },
          ],
        },
        {
          // Dine-in and any other type: stays until paid AND kitchen-served.
          order_type: { notIn: ['takeaway', 'delivery'] },
          OR: [
            { is_paid: false },
            kitchenStillWorking,
          ],
        },
      ];
    }
    if ((query.running === 'true' || query.running === true) && explicitStatus) {
      // running + explicit status must intersect, not silently override.
      where.AND = [...(where.AND || []), { status: explicitStatus }];
    }
    if (query.search) {
      const searchOr = [
        { order_number: { contains: query.search, mode: 'insensitive' } },
        { invoice_number: { contains: query.search, mode: 'insensitive' } },
        { customer: { full_name: { contains: query.search, mode: 'insensitive' } } },
        { customer: { phone: { contains: query.search } } },
      ];
      // Preserve running OR by nesting under AND.
      where.AND = [...(where.AND || []), { OR: searchOr }];
    }
    if (query.is_paid !== undefined) where.is_paid = query.is_paid === 'true' || query.is_paid === true;
    if (query.payment_method) {
      where.AND = [...(where.AND || []), { payments: { some: { method: query.payment_method, is_deleted: false } } }];
    }
    if (query.order_type) where.order_type = query.order_type;
    if (query.source) where.source = query.source;
    if (query.from || query.to) {
      // Outlet-local day boundaries: a 00:30 IST order belongs to that IST
      // date, not the previous UTC date.
      const { getDateRange, safeTz } = require('../reports/report-helpers');
      let tz = safeTz(null);
      try {
        const outlet = await prisma.outlet.findUnique({ where: { id: outletId }, select: { timezone: true } });
        tz = safeTz(outlet?.timezone);
      } catch (_) {}
      const range = getDateRange(query.from, query.to, tz);
      where.created_at = { gte: range.start, lt: range.end };
    }
    if (query.table_id) where.table_id = query.table_id;
    // Free-text search (Orders/Running-Orders search box): order number,
    // customer name/phone, or any item name. AND-wrapped so it composes
    // with the running-orders OR above instead of replacing it.
    if (query.search && String(query.search).trim()) {
      const term = String(query.search).trim();
      where.AND = [...(where.AND || []), {
        OR: [
          { order_number: { contains: term, mode: 'insensitive' } },
          { customer_name: { contains: term, mode: 'insensitive' } },
          { customer_phone: { contains: term } },
          { customer: { full_name: { contains: term, mode: 'insensitive' } } },
          { customer: { phone: { contains: term } } },
          { order_items: { some: { is_deleted: false, name: { contains: term, mode: 'insensitive' } } } },
        ],
      }];
    }

    const [orders, total] = await Promise.all([
      prisma.order.findMany({
        where,
        skip: offset,
        take: limit,
        orderBy: { [sort]: sortOrder },
        include: {
          table: { select: { table_number: true } },
          staff: { select: { full_name: true } },
          customer: { select: { full_name: true, phone: true } },
          payments: { where: { is_deleted: false }, select: {
            id: true, method: true, amount: true, status: true, processed_at: true,
            splits: { where: { is_deleted: false }, select: { method: true, amount: true } },
          } },
          // The card (EnhancedOrderCard) renders the item list and the item/KOT counts, so
          // each list row must carry the live items array AND a kots count — not just an
          // order_items count. Without this the cards showed "0 ITEMS / 0 KOTS" beside a real total.
          order_items: { where: { is_deleted: false }, orderBy: { created_at: 'asc' } },
          // Lightweight kot slice (status only) so we can derive `kitchen_stage` below
          // without bloating the response with kot_items / station / printed_at, etc.
          kots: { where: { is_deleted: false }, select: { status: true } },
          _count: { select: { order_items: true, kots: true } },
        },
      }),
      prisma.order.count({ where }),
    ]);

    // ── Augment each order with a derived `kitchen_stage` ────────────────────
    // The order.status enum is created → confirmed → ready → billed → paid and
    // has no "served" value (served is a KOT-level status). Without a derived
    // field the Order History jumps from "Ready" straight to "Paid" because
    // we never persist the intermediate "all-KOTs-served" moment.
    // kitchen_stage gives the UI a stable label for that moment:
    //   • paid          → terminal money state wins
    //   • cancelled/voided/refunded → terminal failure states win
    //   • status in (ready, billed) AND every KOT is served/completed
    //                   → 'served' (or 'picked_up' for takeaway/delivery)
    //   • status in (ready, billed) but some KOTs still in flight
    //                   → 'ready'  (kitchen done from cook's view, customer not yet handed)
    //   • status in (confirmed, created)
    //                   → 'confirmed'
    //   • everything else → null (let the UI fall back to order.status)
    const augmented = orders.map(o => {
      const kots = o.kots || [];
      const allKotsServed = kots.length > 0 && kots.every(k => k.status === 'served' || k.status === 'completed');
      let kitchen_stage = null;
      if (o.is_paid) kitchen_stage = 'paid';
      else if (['cancelled', 'voided', 'refunded'].includes(o.status)) kitchen_stage = o.status;
      else if (['ready', 'billed'].includes(o.status)) {
        kitchen_stage = allKotsServed
          ? (['takeaway', 'delivery'].includes(o.order_type) ? 'picked_up' : 'served')
          : 'ready';
      } else if (['confirmed', 'created'].includes(o.status)) {
        kitchen_stage = kots.length > 0 ? 'confirmed' : 'created';
      }
      return { ...o, kitchen_stage };
    });

    return { orders: augmented, total, page, limit };
  } catch (error) {
    logger.error('List orders failed', { error: error.message });
    throw error;
  }
}

/**
 * Adds items to an existing (running) order and recalculates totals.
 * @param {string} orderId - Order UUID
 * @param {Array} items - New items to add
 * @param {string} staffId - Staff ID
 * @param {string} [outletId] - Optional outlet UUID for scoped access (defense-in-depth)
 * @returns {Promise<object>} Updated order
 */
async function addItemsToOrder(orderId, items, staffId, outletId = null) {
  const prisma = getDbClient();
  try {
    const orderWhere = { id: orderId, is_deleted: false };
    if (outletId) orderWhere.outlet_id = outletId;
    const order = await prisma.order.findFirst({
      where: orderWhere,
    });
    if (!order) throw new NotFoundError('Order not found');
    if (['paid', 'cancelled', 'voided', 'refunded'].includes(order.status)) {
      throw new BadRequestError(`Cannot add items to ${order.status} order`);
    }
    await eodService.assertBusinessDayOpen(prisma, order.outlet_id);

    const menuItemIds = items.map((i) => i.menu_item_id);
    const menuItems = await prisma.menuItem.findMany({
      where: { id: { in: menuItemIds }, outlet_id: order.outlet_id, is_deleted: false },
      include: { variants: { where: { is_deleted: false } }, addons: { where: { is_deleted: false }, include: { addon_group: true } }, category: { select: { station: true } } },
    });
    const menuItemMap = new Map(menuItems.map((mi) => [mi.id, mi]));

    // Fetch tax config before the transaction so default_gst_rate is available for item creation
    const preTxTaxConfig = await getOutletTaxConfig(prisma, order.outlet_id);

    let addedSubtotal = 0;

    await prisma.$transaction(async (tx) => {
      // NOTE: this loop mirrors buildOrderItems pricing. Availability IS
      // enforced (Batch 6: an 86'd item could be added to a running order).
      const allAddonRows = [];
      for (const item of items) {
        const menuItem = menuItemMap.get(item.menu_item_id);
        if (!menuItem) throw new BadRequestError(`Menu item not found: ${item.menu_item_id}`);
        if (!menuItem.is_available) throw new BadRequestError(`Item '${menuItem.name}' is currently unavailable`);

        let unitPrice = Number(menuItem.base_price);
        let variantPrice = 0;
        let variantName = null;

        if (item.variant_id) {
          const variant = menuItem.variants.find((v) => v.id === item.variant_id);
          if (!variant) throw new BadRequestError(`Variant not found`);
          variantPrice = Number(variant.price_addition);
          variantName = variant.name;
        }

        const { orderAddons, addonsTotal } = resolveModifiers(menuItem, item.addons);

        // variantPrice may be negative (smaller size below base); floor effective unit at 0.
        const effectiveUnit = Math.max(0, unitPrice + variantPrice + addonsTotal);
        const itemTotal = effectiveUnit * item.quantity;
        addedSubtotal += itemTotal;

        const createdItem = await tx.orderItem.create({
          data: {
            order_id: orderId, menu_item_id: item.menu_item_id, variant_id: item.variant_id || null,
            name: menuItem.name, variant_name: variantName, quantity: item.quantity,
            unit_price: unitPrice, variant_price: variantPrice, addons_total: addonsTotal,
            // AU GST is a uniform 10% — coerce like buildOrderItems so an AU order
            // never persists an Indian per-item slab that a later recompute would trust.
            item_total: itemTotal, gst_rate: preTxTaxConfig.country_code === 'AU'
              ? (preTxTaxConfig.default_gst_rate || 10)
              : (Number(menuItem.gst_rate) || preTxTaxConfig.default_gst_rate || 0),
            kitchen_station: menuItem.kitchen_station || menuItem.category?.station || 'KITCHEN', notes: item.notes || null,
          },
        });

        if (orderAddons.length > 0) {
          for (const a of orderAddons) allAddonRows.push({ ...a, order_item_id: createdItem.id });
        }
      }
      if (allAddonRows.length > 0) {
        await tx.orderItemAddon.createMany({ data: allAddonRows });
      }

      // Recalculate full order totals using proper tax engine — PRESERVING any
      // discount/loyalty already on the order (else adding items silently drops
      // the discount and taxes the full base, over-charging the guest).
      const taxConfig = await getOutletTaxConfig(tx, order.outlet_id);
      const totals = await recalcOrderTotals(
        tx, orderId, taxConfig,
        Number(order.discount_amount) || 0,
        Number(order.loyalty_discount) || 0,
        Number(order.tip_amount) || 0,
      );

      await tx.order.update({
        where: { id: orderId },
        data: {
          subtotal: totals.subtotal,
          taxable_amount: round2(totals.taxableAmount),
          discount_amount: round2(totals.discount),
          cgst: round2(totals.cgst),
          sgst: round2(totals.sgst),
          igst: round2(totals.igst),
          total_tax: round2(totals.totalTax),
          total_amount: round2(totals.totalAmount),
          round_off: round2(totals.roundOff),
          grand_total: totals.grandTotal,
        },
      });
    });

    return await getOrderById(orderId);
  } catch (error) {
    if (error instanceof NotFoundError || error instanceof BadRequestError) throw error;
    throw error;
  }
}

/**
 * Generates KOTs from un-KOT'd items, split by kitchen station.
 * @param {string} orderId - Order UUID
 * @param {string} [outletId] - Optional outlet UUID for scoped access (defense-in-depth)
 * @returns {Promise<object[]>} Array of generated KOT objects
 */
async function generateKOT(orderId, outletId = null) {
  const prisma = getDbClient();
  try {
    const kotWhere = { id: orderId, is_deleted: false };
    if (typeof outletId === 'string') kotWhere.outlet_id = outletId;
    const order = await prisma.order.findFirst({
      where: kotWhere,
      include: {
        order_items: { where: { is_kot_sent: false, is_deleted: false }, include: { addons: true } },
        outlet: { select: { id: true, code: true } },
      },
    });
    if (!order) throw new NotFoundError('Order not found');
    // Write-side IDOR (Batch 4A): actor object = verify chain ownership.
    if (outletId && typeof outletId === 'object') await assertOwned(order, outletId, { label: 'Order' });
    if (order.status === 'pending') {
      throw new BadRequestError('Cannot generate KOT for a pending online order. Please accept the order first.');
    }

    const unsentItems = order.order_items;
    if (unsentItems.length === 0) {
      throw new BadRequestError('No new items to send to kitchen');
    }

    const stationGroups = {};
    for (const item of unsentItems) {
      const station = item.kitchen_station || 'KITCHEN';
      if (!stationGroups[station]) stationGroups[station] = [];
      stationGroups[station].push(item);
    }

    const kots = [];
    await prisma.$transaction(async (tx) => {
      for (const [station, items] of Object.entries(stationGroups)) {
        const kotNumber = `KOT-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).substr(2, 3).toUpperCase()}`;

        const kot = await tx.kOT.create({
          data: {
            outlet_id: order.outlet_id, order_id: orderId,
            kot_number: kotNumber, station, items_count: items.length,
            status: 'pending',
            printed_at: new Date(),
          },
        });

        for (const item of items) {
          await tx.kOTItem.create({
            data: { kot_id: kot.id, order_item_id: item.id, quantity: item.quantity },
          });
          await tx.orderItem.update({
            where: { id: item.id },
            data: { is_kot_sent: true, kot_id: kot.id, status: 'sent' },
          });
        }

        kots.push({ ...kot, items });
      }

      if (order.status === 'created') {
        await tx.order.update({ where: { id: order.id }, data: { status: 'confirmed' } });
        await tx.orderStatusHistory.create({
          data: { order_id: orderId, from_status: 'created', to_status: 'confirmed' },
        });
      }
    });

    setImmediate(() => {
      try {
        const io = getIO();
        if (io) {
          for (const kot of kots) {
            const payload = buildKotSocketPayload(kot, order, kot.items);
            io.of('/kitchen').to(`outlet:${order.outlet_id}`).emit('new_kot', payload);
            io.of('/kitchen').to(`station:${order.outlet_id}:${kot.station}`).emit('new_kot', payload);
          }
          io.of('/orders').to(`outlet:${order.outlet_id}`).emit('order_status_change', {
            order_id: orderId, status: 'confirmed',
          });
        }
      } catch (e) {
        logger.warn('Socket emit failed after generateKOT', { error: e.message });
      }
    });

    logger.info('KOTs generated', { orderId, kotCount: kots.length });
    return kots;
  } catch (error) {
    if (error instanceof NotFoundError || error instanceof BadRequestError) throw error;
    throw error;
  }
}

/**
 * Deducts inventory for all items in an order based on recipes.
 * Delegates to the shared exactly-once deduction service (per-order-item
 * claim rows) used by every channel. Runs inside the caller's transaction.
 *
 * @param {object} tx - Prisma transaction client
 * @param {string} orderId
 * @param {string} outletId
 * @param {object} [opts] - {channel, forceAllowNegative, performedBy}
 * @returns {Promise<{deducted: number, alerts: object[], warnings: object[]}>}
 */
async function _deductInventoryForOrder(tx, orderId, outletId, opts = {}) {
  return deductInventoryForOrder(tx, orderId, outletId, opts);
}

/**
 * Processes payment for an order. Marks as PAID, triggers stock deduction.
 * @param {string} orderId - Order UUID
 * @param {object} paymentData - Payment method, amount, splits
 * @param {string} staffId - Staff processing payment
 * @param {string} [outletId] - Optional outlet UUID for scoped access (defense-in-depth)
 * @returns {Promise<object>} Payment result with invoice info
 */
async function processPayment(orderId, paymentData, staffId, outletId = null) {
  const prisma = getDbClient();
  try {
    const paymentWhere = { id: orderId, is_deleted: false };
    if (outletId) paymentWhere.outlet_id = outletId;
    const order = await prisma.order.findFirst({
      where: paymentWhere,
    });
    if (!order) throw new NotFoundError('Order not found');
    // Idempotent retry of a settled payment returns the original result
    // instead of 'already paid' (double-tap / network retry safety).
    const idempotencyKey = paymentData.idempotency_key
      ? String(paymentData.idempotency_key).slice(0, 100) : null;
    if (idempotencyKey && prisma.payment.findFirst) {
      const existing = await prisma.payment.findFirst({
        where: { outlet_id: order.outlet_id, idempotency_key: idempotencyKey, is_deleted: false },
      });
      if (existing) {
        if (existing.order_id !== orderId) {
          throw new BadRequestError('Idempotency key already used for a different order');
        }
        return {
          payment: existing,
          idempotent_replay: true,
          order: {
            id: orderId, order_number: order.order_number, status: order.status,
            is_paid: order.is_paid, grand_total: order.grand_total,
            invoice_number: order.invoice_number, outlet_id: order.outlet_id,
            table_id: order.table_id,
          },
        };
      }
    }
    if (order.is_paid) throw new BadRequestError('Order is already paid');
    if (['cancelled', 'voided'].includes(order.status)) {
      throw new BadRequestError(`Cannot pay for ${order.status} order`);
    }
    await eodService.assertBusinessDayOpen(prisma, order.outlet_id);

    const grandTotal = Number(order.grand_total);

    // --- Prior partial tenders (split bill / multi-tender) --------------------
    // An order may already carry one or more partial payments recorded via the
    // multi-tender flow (order.split.service.recordTender). The closing payment
    // only needs to cover the REMAINING balance, so reconcile against
    // grand_total minus what has already been successfully tendered. With no
    // prior payments alreadyPaid is 0 and behaviour is identical to before.
    // Net of refunds: a refunded tender re-opens that much of the bill.
    const { getPaymentTotals } = require('./payment-totals');
    const alreadyPaid = (await getPaymentTotals(prisma, orderId)).net;

    // --- Loyalty redemption (H5) ---------------------------------------------
    // loyalty_points_redeem reduces the amount owed, but ONLY if we can actually
    // decrement the customer's balance inside the payment transaction below.
    // Here we just validate eligibility and compute the discount so the payment
    // amount can be reconciled against (grand_total - loyalty_discount) before the
    // tolerance check. Points are never allowed to drive the charge below zero.
    const pointsToRedeem = Number(paymentData.loyalty_points_redeem) || 0;
    let loyaltyDiscount = 0;
    let loyaltyCfg = null;
    if (pointsToRedeem > 0) {
      if (!order.customer_id) {
        throw new BadRequestError('Cannot redeem loyalty points without a customer on the order');
      }
      loyaltyCfg = await customerService.getLoyaltyConfig(order.outlet_id);
      if (!loyaltyCfg.enabled) {
        throw new BadRequestError('Loyalty programme is not enabled for this outlet');
      }
      if (pointsToRedeem < loyaltyCfg.min_redemption) {
        throw new BadRequestError(`Minimum ${loyaltyCfg.min_redemption} points required to redeem`);
      }
      const loyalty = await prisma.loyaltyPoints.findFirst({ where: { customer_id: order.customer_id } });
      const available = loyalty?.current_balance || 0;
      if (available < pointsToRedeem) {
        throw new BadRequestError(`Insufficient loyalty points. Available: ${available}`);
      }
      // Cap the redemption discount at the order grand total so points can never
      // produce a negative charge or a refund.
      loyaltyDiscount = round2(Math.min(pointsToRedeem * Number(loyaltyCfg.redeem_value), grandTotal));
      // Also enforce the configured per-order points-liability cap (max_redemption_pct,
      // M2). The frontend caps redemption client-side, but a crafted API call could
      // otherwise pay the whole bill in points and bypass the owner's business rule.
      const maxPct = Number(loyaltyCfg.max_redemption_pct) || 0;
      if (maxPct > 0) {
        loyaltyDiscount = Math.min(loyaltyDiscount, round2(grandTotal * (maxPct / 100)));
      }
    }

    const amountOwed = round2(grandTotal - loyaltyDiscount - alreadyPaid);

    // Region-aware match tolerance: AU grand totals are cent-precise (computeGrandTotal
    // rounds AU to the cent), so the 1-unit slack that absorbs IN whole-rupee rounding
    // would let an AU bill settle up to ~0.99 short. Use a tight 0.05 for AU (still well
    // above the 0.01 split-sum tolerance) and keep 1 for IN. The outlet lookup is
    // best-effort — a missing/unavailable outlet falls back to the existing default.
    let tolerance = 1;
    try {
      const { country_code } = await getOutletTaxConfig(prisma, order.outlet_id);
      if (country_code === 'AU') tolerance = 0.05;
    } catch (_) { /* outlet lookup unavailable — keep the default whole-unit tolerance */ }

    if (Math.abs(Number(paymentData.amount) - amountOwed) > tolerance) {
      const priorNote = alreadyPaid > 0 ? ` (already tendered ${alreadyPaid} of ${grandTotal})` : '';
      throw new BadRequestError(
        loyaltyDiscount > 0
          ? `Payment amount ${paymentData.amount} does not match amount owed ${amountOwed} (order total ${grandTotal} less loyalty discount ${loyaltyDiscount}${alreadyPaid > 0 ? ` less already tendered ${alreadyPaid}` : ''})`
          : `Payment amount ${paymentData.amount} does not match amount owed ${amountOwed}${priorNote}`
      );
    }

    // --- Manual-tender method guard (M-P0-3) --------------------------------
    // Gateway-labelled methods must not settle an order on staff say-so:
    // online_prepaid/wallet are rejected outright, loyalty_points requires a
    // real redemption, upi_razorpay without a gateway id is normalised to
    // the manual 'upi' it actually is (POS maps its UPI-QR button to
    // upi_razorpay), and any tender carrying a razorpay_payment_id is
    // verified server-to-server (captured, INR, bound to THIS order, amount
    // matches) before it can settle. See payment.service.classifyManualPayment.
    const paymentService = require('../integrations/payment.service');
    const razorpayPaymentId = paymentData.razorpay_payment_id || null;
    const classified = paymentService.classifyManualPayment({
      method: paymentData.method,
      razorpayPaymentId,
      loyaltyPointsRedeem: pointsToRedeem,
    });
    let gatewayPayment = null;
    if (classified.gateway) {
      gatewayPayment = await paymentService.verifyGatewayPaymentForOrder({
        razorpayPaymentId,
        razorpayOrderId: paymentData.razorpay_order_id || null,
        orderId,
        expectedAmount: Number(paymentData.amount),
      });
      // A captured gateway payment may settle exactly one order, once.
      const reused = await prisma.payment.findFirst({
        where: { transaction_id: razorpayPaymentId, status: 'success', is_deleted: false },
        select: { id: true, order_id: true },
      });
      if (reused) {
        throw new BadRequestError('This Razorpay payment has already been recorded');
      }
    }
    // Split legs get the same guard (no gateway verification per leg, so
    // gateway/credit/loyalty legs are rejected; upi_razorpay legs normalise
    // to manual upi).
    if (paymentData.method === 'split' && Array.isArray(paymentData.splits)) {
      for (const split of paymentData.splits) {
        const leg = paymentService.classifyManualPayment({
          method: split.method, razorpayPaymentId: null, loyaltyPointsRedeem: 0,
        });
        if (leg.due) {
          throw new BadRequestError("A split leg cannot use method 'due'");
        }
        split.method = leg.method;
      }
    }

    // --- Due / credit sale ---------------------------------------------------
    // 'due' is NOT money collected: record a pending receivable and free the
    // table, but the order stays unpaid so Collect Payments can settle it
    // later with a real tender. (Previously 'due' marked the order paid.)
    if (classified.due && pointsToRedeem > 0) {
      throw new BadRequestError('Loyalty points cannot be redeemed on a due/credit sale');
    }
    if (classified.due) {
      const dueResult = await prisma.$transaction(async (tx) => {
        const payment = await tx.payment.create({
          data: {
            outlet_id: order.outlet_id, order_id: orderId,
            method: 'due', amount: paymentData.amount,
            transaction_id: paymentData.transaction_id || null,
            status: 'pending', processed_by: staffId, processed_at: new Date(),
            gateway_response: { due_credit: true },
          },
        });
        if (order.table_id) {
          await tx.table.update({
            where: { id: order.table_id },
            data: { status: 'dirty', current_order_id: null, cleaning_started_at: new Date(), auto_free_at: null, reminder_count: 0 },
          });
        }
        const { alerts: deductionAlerts } = await _deductInventoryForOrder(tx, orderId, order.outlet_id, { channel: 'due', performedBy: staffId });
        return { payment, deductionAlerts };
      });
      logger.info('Due/credit recorded (order remains unpaid)', { orderId, amount: paymentData.amount });
      return {
        payment: dueResult.payment,
        due: true,
        order: {
          id: orderId, order_number: order.order_number, status: order.status,
          is_paid: false, grand_total: order.grand_total,
          invoice_number: order.invoice_number, outlet_id: order.outlet_id,
          table_id: order.table_id,
        },
      };
    }

    // --- Split payment reconciliation (M4) -----------------------------------
    // The split amounts must sum to the tendered payment amount, and the payment
    // amount must match the amount owed (grand_total less any loyalty discount).
    if (paymentData.method === 'split' && Array.isArray(paymentData.splits)) {
      const splitSum = paymentData.splits.reduce((acc, s) => acc + Number(s.amount || 0), 0);
      if (Math.abs(splitSum - Number(paymentData.amount)) > 0.01) {
        throw new BadRequestError(
          `Split amounts (${round2(splitSum)}) must sum to payment amount (${paymentData.amount})`
        );
      }
    }

    // When auto-free is enabled, a dine-in table is NOT freed on payment — it is
    // scheduled to auto-free later (once also kitchen-served) via a grace popup.
    const autoFreeCfg = await autoFreeService.getAutoFreeConfig(prisma, order.outlet_id);
    const deferTableFree = autoFreeCfg.enabled && order.order_type === 'dine_in' && !!order.table_id;

    const result = await prisma.$transaction(async (tx) => {
      const payment = await tx.payment.create({
        data: {
          outlet_id: order.outlet_id, order_id: orderId,
          method: classified.method, amount: paymentData.amount,
          // Gateway payments store the Razorpay payment id as transaction_id
          // (existing column — no schema change) plus the binding details in
          // gateway_response for reconciliation/refund matching.
          transaction_id: razorpayPaymentId || paymentData.transaction_id || null,
          ...(gatewayPayment ? {
            gateway_response: {
              gateway: 'razorpay',
              razorpay_payment_id: gatewayPayment.id,
              razorpay_order_id: gatewayPayment.order_id,
              status: gatewayPayment.status,
              amount: Number(gatewayPayment.amount) / 100,
              currency: gatewayPayment.currency,
              method: gatewayPayment.method,
            },
          } : {}),
          status: 'success', processed_by: staffId, processed_at: new Date(),
          idempotency_key: idempotencyKey,
        },
      });

      if (paymentData.method === 'split' && paymentData.splits) {
        for (const split of paymentData.splits) {
          await tx.paymentSplit.create({
            data: {
              payment_id: payment.id, method: split.method,
              amount: split.amount, transaction_id: split.transaction_id || null,
            },
          });
        }
      }

      // Redeem loyalty points atomically with the payment (H5). Re-check the
      // balance inside the transaction with a conditional decrement so concurrent
      // redemptions can't overspend; persist loyalty_discount/loyalty_points_used
      // and the redeem ledger entry so the reduced charge is fully reconciled.
      if (pointsToRedeem > 0 && loyaltyDiscount > 0) {
        const decremented = await tx.loyaltyPoints.updateMany({
          where: { customer_id: order.customer_id, current_balance: { gte: pointsToRedeem } },
          data: { total_redeemed: { increment: pointsToRedeem }, current_balance: { decrement: pointsToRedeem } },
        });
        if (decremented.count === 0) {
          throw new BadRequestError('Insufficient loyalty points');
        }
        const updatedLoyalty = await tx.loyaltyPoints.findFirst({ where: { customer_id: order.customer_id } });
        await tx.loyaltyTransaction.create({
          data: {
            customer_id: order.customer_id,
            outlet_id: order.outlet_id,
            order_id: orderId,
            type: 'redeem',
            points: -pointsToRedeem,
            balance_after: updatedLoyalty?.current_balance ?? 0,
            description: `Redeemed ${pointsToRedeem} pts for ₹${loyaltyDiscount.toFixed(2)} discount`,
          },
        });
      }

      // Concurrency guard (H-sev double-tap settle): the is_paid check at the top of
      // processPayment runs OUTSIDE this transaction, so two near-simultaneous settle
      // requests can both pass it, both create a payment row and both reach here. The
      // conditional updateMany only matches while the order is still unpaid — under
      // READ COMMITTED the second writer blocks on the row lock, then re-evaluates
      // is_paid=false against the winner's committed row and matches 0 rows. We throw
      // so the whole transaction rolls back (payment.create, loyalty decrement and
      // inventory deduction all revert), guaranteeing the order is charged exactly once.
      const invoiceNumber = order.invoice_number || await generateInvoiceNumber(tx, order.outlet_id);
      const paidFlip = await tx.order.updateMany({
        where: { id: orderId, is_paid: false },
        data: {
          is_paid: true,
          paid_at: new Date(),
          status: 'paid',
          // Paid straight from the POS without "Generate Bill": every sale
          // still needs its tax-invoice number.
          ...(order.invoice_number ? {} : { invoice_number: invoiceNumber }),
          ...(pointsToRedeem > 0 && loyaltyDiscount > 0
            ? { loyalty_points_used: pointsToRedeem, loyalty_discount: loyaltyDiscount }
            : {}),
        },
      });
      if (paidFlip.count === 0) {
        throw new BadRequestError('Order is already paid');
      }

      if (order.table_id) {
        // Post-payment the table is NOT freed outright — it enters a 'dirty'
        // (cleaning) state. The floor operator marks it free via the cleaning
        // popup + timed reminder loop (autofree.service / kot.routes tables/*).
        // Stamp cleaning_started_at (anchors the 10-min assign-during-cleaning
        // window) and reset any reminder schedule; auto_free_at stays null until
        // the operator picks a cleaning-timer duration.
        await tx.table.update({
          where: { id: order.table_id },
          data: {
            status: 'dirty',
            current_order_id: null,
            cleaning_started_at: new Date(),
            auto_free_at: null,
            reminder_count: 0,
          },
        });
      }

      await tx.orderStatusHistory.create({
        data: { order_id: orderId, from_status: order.status, to_status: 'paid', changed_by: staffId },
      });

      // --- Inventory deduction (atomic with payment) ---
      const { alerts: deductionAlerts, warnings: deductionWarnings } = await _deductInventoryForOrder(tx, orderId, order.outlet_id, { channel: order.source === 'qr' || order.source === 'online' ? 'qr' : 'pos', performedBy: staffId });

      return { payment, invoiceNumber, deductionAlerts, deductionWarnings };
    });

    // Auto-86: re-evaluate availability for this order's items against the new
    // (committed) stock, and pause/resume them across all delivery channels.
    // Fire-and-forget — never affects the payment response.
    (async () => {
      try {
        const items = await prisma.orderItem.findMany({
          where: { order_id: orderId, is_deleted: false }, select: { menu_item_id: true },
        });
        const ids = [...new Set(items.map((i) => i.menu_item_id).filter(Boolean))];
        if (ids.length) await require('../integrations/auto86.service').evaluateAvailability(order.outlet_id, ids);
      } catch (_) { /* non-critical */ }
    })();

    // Loyalty accrual is a non-critical side-effect — defer it so the payment response
    // isn't blocked on the extra DB round-trips (matters most on a cross-region DB).
    if (order.customer_id) {
      setImmediate(() => {
        customerService.earnPoints(order.customer_id, order.outlet_id, order.id, Number(order.grand_total))
          .catch((loyaltyErr) => logger.warn('Loyalty points failed (non-critical):', loyaltyErr.message));
      });
    }

    const io = getIO();
    if (io) {
      io.of('/orders').to(`outlet:${order.outlet_id}`).emit('order_complete', { order_id: orderId });
      if (order.table_id) {
        // Floor updates live: the table is now cleaning ('dirty'), not free.
        io.of('/orders').to(`outlet:${order.outlet_id}`).emit('table_status_change', {
          table_id: order.table_id, status: 'dirty',
        });
      }
    }
    // NB: the table now enters the 'dirty' cleaning lifecycle on payment (above),
    // which supersedes the old predictive auto-free grace popup for POS-paid
    // dine-in orders. `deferTableFree` is retained only for reference; the cleaning
    // reminder loop is driven from the Tables floor (kot.routes /tables/* + poll).
    void deferTableFree;

    logger.info('Payment processed', { orderId, method: paymentData.method, amount: paymentData.amount });

    // Emit low-stock alerts from the atomic deduction that ran inside the transaction
    if (result.deductionAlerts && result.deductionAlerts.length > 0) {
      const ioRef = getIO();
      if (ioRef) {
        for (const alert of result.deductionAlerts) {
          ioRef.of('/orders').to(`outlet:${order.outlet_id}`).emit('low_stock_alert', alert);
        }
      }
    }

    // Defer the full-order re-fetch (a 7-relation join) + accounting + usage metering
    // OFF the response path. The payment is already durably committed; these only need
    // the full order, which we fetch in the background.
    setImmediate(async () => {
      try {
        const fullOrder = await getOrderById(orderId);
        if (fullOrder?.is_paid) {
          try {
            require('../accounting/accounting.posting.service')
              .postOrderPaid(fullOrder)
              .catch((e) => logger.warn('Ledger postOrderPaid failed', { error: e.message }));
          } catch (e) { logger.warn('Ledger hook error', { error: e.message }); }
          try {
            require('../headoffice/billing.metering.service')
              .recordOrderUsage(fullOrder)
              .catch((e) => logger.warn('Usage metering failed', { error: e.message }));
          } catch (e) { logger.warn('Metering hook error', { error: e.message }); }
        }
      } catch (e) { logger.warn('processPayment post-commit re-fetch failed', { error: e.message }); }
    });

    // Slim, immediate response built from data already in hand — the committed
    // transaction is the source of truth, and no caller consumes the full order object
    // from the payment response (only `payment` and `order.is_paid` are read).
    return {
      payment: result.payment,
      inventory_warnings: result.deductionWarnings || [],
      order: {
        id: orderId,
        order_number: order.order_number,
        status: 'paid',
        is_paid: true,
        grand_total: order.grand_total,
        invoice_number: result.invoiceNumber,
        outlet_id: order.outlet_id,
        table_id: order.table_id,
      },
    };
  } catch (error) {
    if (error instanceof NotFoundError || error instanceof BadRequestError) throw error;
    throw error;
  }
}

/**
 * Generates a bill (invoice) for an order without processing payment.
 * @param {string} orderId - Order UUID
 * @param {string} staffId - Staff generating the bill
 * @returns {Promise<object>} Updated order with invoice number
 */
async function generateBill(orderId, staffId) {
  const prisma = getDbClient();
  try {
    const order = await prisma.order.findFirst({
      where: { id: orderId, is_deleted: false },
    });
    if (!order) throw new NotFoundError('Order not found');
    if (order.is_paid) throw new BadRequestError('Order is already paid');
    if (order.status === 'cancelled') throw new BadRequestError('Cannot bill a cancelled order');
    await eodService.assertBusinessDayOpen(prisma, order.outlet_id);
    
    // Prevent re-billing if already has invoice (optional, usually okay to re-print)
    if (order.invoice_number && order.status === 'billed') {
      return await getOrderById(orderId);
    }

    const result = await prisma.$transaction(async (tx) => {
      const invoiceNumber = await generateInvoiceNumber(tx, order.outlet_id);

      const updatedOrder = await tx.order.update({
        where: { id: orderId },
        data: {
          status: 'billed',
          invoice_number: invoiceNumber,
        },
      });

      await tx.orderStatusHistory.create({
        data: {
          order_id: orderId,
          from_status: order.status,
          to_status: 'billed',
          changed_by: staffId,
        },
      });

      return updatedOrder;
    });

    const io = getIO();
    if (io) {
      io.of('/orders').to(`outlet:${order.outlet_id}`).emit('order_status_change', {
        order_id: orderId, status: 'billed', invoice_number: result.invoice_number
      });
    }

    logger.info('Bill generated', { orderId, invoiceNumber: result.invoice_number });
    return await getOrderById(orderId);
  } catch (error) {
    if (error instanceof NotFoundError || error instanceof BadRequestError) throw error;
    throw error;
  }
}

/**
 * Cancels an order, freeing the table and notifying the kitchen.
 * @param {string} orderId - Order UUID
 * @param {string} reason - Cancellation reason
 * @param {string} staffId - Staff performing cancellation
 * @returns {Promise<object>} Cancelled order
 */
async function cancelOrder(orderId, reason, staffId) {
  const prisma = getDbClient();
  try {
    const order = await prisma.order.findFirst({
      where: { id: orderId, is_deleted: false },
      include: { kots: true, order_items: true }
    });
    if (!order) throw new NotFoundError('Order not found');
    if (order.is_paid) throw new BadRequestError('Cannot cancel a paid order. Use refund instead.');
    if (order.status === 'cancelled') return order;
    await eodService.assertBusinessDayOpen(prisma, order.outlet_id);

    await prisma.$transaction(async (tx) => {
      if (order.invoice_number) {
        // CASE A: Bill generated -> Keep record but cancel it
        await tx.order.update({
          where: { id: orderId },
          data: {
            status: 'cancelled',
            cancelled_at: new Date(),
            cancelled_by: staffId,
            cancel_reason: reason,
          },
        });

        await tx.orderStatusHistory.create({
          data: {
            order_id: orderId,
            from_status: order.status,
            to_status: 'cancelled',
            changed_by: staffId,
            reason,
          },
        });

        await tx.auditLog.create({
          data: {
            user_id: staffId,
            outlet_id: order.outlet_id,
            action: 'ORDER_CANCELLED',
            entity_type: 'order',
            entity_id: orderId,
            metadata: { reason },
          },
        });
      } else {
        // CASE B: No bill generated. Keep the order as a VISIBLE 'cancelled' record so it
        // shows in Order History and the audit trail (previously it was fully soft-deleted
        // and disappeared everywhere). We still clear its tickets from the live kitchen and
        // free the table. The order + items stay queryable; reports already exclude
        // cancelled orders by status, so this doesn't affect revenue/running counts.
        const kotIds = order.kots.map(k => k.id);
        if (kotIds.length > 0) {
          await tx.kOTItem.updateMany({ where: { kot_id: { in: kotIds } }, data: { is_deleted: true } });
        }
        await tx.kOT.updateMany({ where: { order_id: orderId }, data: { is_deleted: true } });

        await tx.order.update({
          where: { id: orderId },
          data: {
            status: 'cancelled',
            cancelled_at: new Date(),
            cancelled_by: staffId,
            cancel_reason: reason,
          },
        });

        await tx.orderStatusHistory.create({
          data: { order_id: orderId, from_status: order.status, to_status: 'cancelled', changed_by: staffId, reason },
        });

        await tx.auditLog.create({
          data: {
            user_id: staffId,
            outlet_id: order.outlet_id,
            action: 'ORDER_CANCELLED',
            entity_type: 'order',
            entity_id: orderId,
            metadata: { reason, billed: false },
          },
        });
      }

      // Always free the table
      if (order.table_id) {
        await tx.table.update({
          where: { id: order.table_id },
          data: { status: 'available', current_order_id: null },
        });
      }
    });

    const io = getIO();
    if (io) {
      // Notify orders namespace
      io.of('/orders').to(`outlet:${order.outlet_id}`).emit('order_status_change', {
        order_id: orderId, status: 'cancelled',
      });
      if (order.table_id) {
        io.of('/orders').to(`outlet:${order.outlet_id}`).emit('table_status_change', {
          table_id: order.table_id, status: 'available',
        });
      }
      // Notify kitchen for cancellation
      io.of('/kitchen').to(`outlet:${order.outlet_id}`).emit('order_cancelled', {
        order_id: orderId,
        order_number: order.order_number,
        reason
      });
    }

    // Restock raw materials used by this order (recipe-based reversal)
    try {
      const inventoryService = require('../inventory/inventory.service');
      await inventoryService.restockFromCancelledOrder(orderId);
      logger.info('Inventory restocked after order cancellation', { orderId });
    } catch (invErr) {
      logger.warn('Restock after cancel failed (non-fatal)', { orderId, error: invErr.message });
    }

    logger.warn('Order cancelled', { orderId, reason, staffId, purged: !order.invoice_number });
    return order.invoice_number ? await getOrderById(orderId) : { id: orderId, status: 'cancelled', purged: true };
  } catch (error) {
    if (error instanceof NotFoundError || error instanceof BadRequestError) throw error;
    throw error;
  }
}

const MANAGER_ROLES = ['super_admin', 'owner', 'manager'];

/**
 * Resolve a manager PIN to an authorized staff member AT a specific outlet.
 *
 * Scoping by outlet_id is required: manager_pin is NOT unique across outlets, so an
 * unscoped findFirst can resolve to the wrong staff row — and its ordering is not
 * deterministic, which made manager-PIN auth flaky (e.g. comp succeeded but void
 * failed with the same PIN). We fetch every matching staff at the outlet and accept
 * the PIN if any of them holds a manager role, so a duplicate non-manager row can't
 * shadow the real manager.
 *
 * @returns {Promise<object>} the authorized staff profile
 * @throws {ForbiddenError} if the PIN is unknown at the outlet or holds no manager role
 */
async function authorizeManagerPin(prisma, managerPin, outletId) {
  const staff = await prisma.staffProfile.findMany({
    where: { manager_pin: managerPin, outlet_id: outletId, is_deleted: false },
    include: { user: { include: { user_roles: { include: { role: true } } } } },
  });
  if (!staff.length) throw new ForbiddenError('Invalid manager PIN');
  const manager = staff.find((s) =>
    s.user.user_roles.some((ur) => MANAGER_ROLES.includes(ur.role.name))
  );
  if (!manager) throw new ForbiddenError('PIN does not belong to an authorized manager');
  return manager;
}

/**
 * Voids an order (requires manager PIN verification).
 * @param {string} orderId - Order UUID
 * @param {string} managerPin - Manager's PIN for authorization
 * @param {string} reason - Void reason
 * @param {string} staffId - Staff performing void
 * @returns {Promise<object>} Voided order
 */
async function voidOrder(orderId, managerPin, reason, staffId) {
  const prisma = getDbClient();
  try {
    const order = await prisma.order.findFirst({ where: { id: orderId, is_deleted: false } });
    if (!order) throw new NotFoundError('Order not found');
    if (['paid', 'cancelled', 'voided'].includes(order.status)) {
      throw new BadRequestError(`Cannot void a ${order.status} order`);
    }

    await eodService.assertBusinessDayOpen(prisma, order.outlet_id);
    const manager = await authorizeManagerPin(prisma, managerPin, order.outlet_id);

    await prisma.$transaction(async (tx) => {
      await tx.order.update({
        where: { id: orderId },
        data: { status: 'voided', void_reason: reason, voided_by: staffId },
      });

      if (order.table_id) {
        await tx.table.update({
          where: { id: order.table_id },
          data: { status: 'available', current_order_id: null },
        });
      }
      await tx.orderStatusHistory.create({
        data: { order_id: orderId, from_status: order.status, to_status: 'voided', changed_by: staffId, reason },
      });
      await tx.auditLog.create({
        data: {
          user_id: staffId, outlet_id: order.outlet_id,
          action: 'ORDER_VOIDED', entity_type: 'order', entity_id: orderId,
          new_values: { reason, authorized_by: manager.user_id },
        },
      });
    });

    // Reverse any recipe deduction (e.g. due/completed-then-voided orders).
    try {
      const inventoryService = require('../inventory/inventory.service');
      await inventoryService.restockFromCancelledOrder(orderId);
    } catch (invErr) {
      logger.warn('Restock after void failed (non-fatal)', { orderId, error: invErr.message });
    }
    logger.warn('Order voided', { orderId, reason, voidedBy: staffId });
    return await getOrderById(orderId);
  } catch (error) {
    if (error instanceof ForbiddenError || error instanceof NotFoundError || error instanceof BadRequestError) throw error;
    throw error;
  }
}

/**
 * Updates order status.
 * @param {string} orderId - Order UUID
 * @param {string} newStatus - New status
 * @param {string} staffId - Staff making the change
 * @param {string} [outletId] - Optional outlet UUID for scoped access (defense-in-depth)
 * @returns {Promise<object>}
 */
async function updateOrderStatus(orderId, newStatus, staffId, outletId = null) {
  const prisma = getDbClient();
  try {
    const statusWhere = { id: orderId, is_deleted: false };
    if (typeof outletId === 'string') statusWhere.outlet_id = outletId;
    const order = await prisma.order.findFirst({
      where: statusWhere,
      include: { outlet: { select: { name: true } } },
    });
    if (!order) throw new NotFoundError('Order not found');
    if (outletId && typeof outletId === 'object') await assertOwned(order, outletId, { label: 'Order' });

    // 'completed' is a terminal/closed state. Revenue, head-office, accounting and
    // payment-reconciliation queries all key settlement on is_paid (never on
    // status='completed'), so marking an UNPAID order completed would create a
    // finished-but-uncollected order that's invisible to revenue yet no longer
    // surfaces as an open/live bill — money that's never reconciled. Block it and
    // require payment first (processPayment / POS). Prepaid orders (online/Razorpay,
    // Swiggy/Zomato) already carry is_paid=true, so this only blocks the never-settled
    // case and leaves the legitimate "complete an already-paid order" path untouched.
    if (newStatus === 'completed' && !order.is_paid) {
      throw new BadRequestError('Cannot mark an unpaid order as completed — collect payment first');
    }

    // A PAID order must go through the refund flow. Cancelling/voiding it via this
    // status endpoint would BYPASS cancelOrder's paid-order guard, leaving the row
    // status='cancelled' AND is_paid=true with the payment never reversed, the table
    // never freed and stock never restocked — collected cash then reads as a voided
    // sale (dropped from revenue while the Payment row still counts). Block it.
    if ((newStatus === 'cancelled' || newStatus === 'voided') && order.is_paid) {
      throw new BadRequestError('Cannot cancel or void a paid order — issue a refund instead');
    }
    await eodService.assertBusinessDayOpen(prisma, order.outlet_id);

    await prisma.$transaction(async (tx) => {
      // If transitioning to 'paid' via status update, also set is_paid + paid_at
      // so revenue calculations stay consistent with processPayment flow.
      const updateData = { status: newStatus };
      if (newStatus === 'paid' && !order.is_paid) {
        updateData.is_paid = true;
        updateData.paid_at = new Date();
      }
      await tx.order.update({ where: { id: order.id }, data: updateData });
      await tx.orderStatusHistory.create({
        data: { order_id: orderId, from_status: order.status, to_status: newStatus, changed_by: staffId },
      });

      // Deduct on paid/completed regardless of how the order was settled
      // (POS, QR, webhook): the claim rows make this exactly-once, and it
      // heals channels that marked the order paid without deducting.
      if (newStatus === 'completed' || newStatus === 'paid') {
        await _deductInventoryForOrder(tx, orderId, order.outlet_id, {
          channel: 'status', forceAllowNegative: order.is_paid, performedBy: staffId,
        });
      }
    });

    if (newStatus === 'cancelled' || newStatus === 'voided') {
      try {
        const inventoryService = require('../inventory/inventory.service');
        await inventoryService.restockFromCancelledOrder(orderId);
      } catch (invErr) {
        logger.warn('Restock after status cancel/void failed (non-fatal)', { orderId, error: invErr.message });
      }
    }

    const io = getIO();
    if (io) {
      io.of('/orders').to(`outlet:${order.outlet_id}`).emit('order_status_change', {
        order_id: orderId, status: newStatus,
      });
    }

    // Notify customer via SMS when food is ready
    if (newStatus === 'ready' && order.customer_phone) {
      const outletName = order.outlet?.name || 'our kitchen';
      sendOrderReadySms(order.customer_phone, order.order_number, outletName).catch(() => {});
    }

    return await getOrderById(orderId);
  } catch (error) {
    if (error instanceof NotFoundError) throw error;
    throw error;
  }
}

/**
 * Refund entry point kept for existing callers; the implementation lives in
 * refund.service (partial/full, manual/gateway, idempotent, race-safe).
 * @param {string} orderId
 * @param {object} data - { refund_amount|amount, reason, method?, payment_id?,
 *   manager_pin?, idempotency_key? }
 * @param {string} userId
 * @param {object} [actor] - req.user; synthesised from userId for legacy calls
 */
async function refundOrder(orderId, data, userId, actor = null) {
  const prisma = getDbClient();
  const existing = await prisma.order.findUnique({ where: { id: orderId }, select: { outlet_id: true } });
  if (!existing) throw new NotFoundError('Order not found');
  await eodService.assertBusinessDayOpen(prisma, existing.outlet_id);
  const { processRefund } = require('./refund.service');
  return processRefund({
    orderId,
    data,
    actor: actor || { id: userId, role: null, outlet_id: null },
  });
}

/**
 * Tells every device of the outlet that these tables changed.
 * @param {string} outletId
 * @param {Array<string|null>} tableIds
 */
function notifyTablesChanged(outletId, tableIds) {
  const io = getIO();
  if (!io) return;
  for (const tableId of tableIds.filter(Boolean)) {
    io.of('/orders').to(`outlet:${outletId}`).emit('table_status_change', { table_id: tableId });
  }
}

async function transferTable(orderId, targetTableId, userId) {
  const prisma = getDbClient();
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) throw new NotFoundError('Order not found');
  if (!targetTableId) throw new BadRequestError('Target table ID required');
  if (order.is_paid || ['paid', 'cancelled', 'voided', 'refunded', 'completed'].includes(order.status)) {
    throw new BadRequestError(`Cannot move a ${order.status} order to another table`);
  }
  if (order.table_id === targetTableId) throw new BadRequestError('The order is already on this table');

  // Cross-outlet guard: the target table MUST belong to the same outlet as the
  // order. Without this an outlet-A user could seize any outlet-B table by id
  // (the route now also scopes the order via assertOrderOwnership).
  const targetTable = await prisma.table.findFirst({
    where: { id: targetTableId, is_deleted: false },
    select: { id: true, outlet_id: true },
  });
  if (!targetTable || targetTable.outlet_id !== order.outlet_id) {
    throw new NotFoundError('Target table not found');
  }

  const result = await prisma.$transaction(async (tx) => {
    // Free the old table, unless another order has taken it meanwhile.
    if (order.table_id) {
      await tx.table.updateMany({
        where: { id: order.table_id, OR: [{ current_order_id: orderId }, { current_order_id: null }] },
        data: { status: 'available', current_order_id: null },
      });
    }
    // Move order to new table
    await tx.order.update({ where: { id: orderId }, data: { table_id: targetTableId } });
    // Conditional seize — never evict another live order already occupying the
    // target table (keep-both, matching the offline-sync table policy).
    const seize = await tx.table.updateMany({
      where: { id: targetTableId, status: { not: 'occupied' } },
      data: { status: 'occupied', current_order_id: orderId },
    });
    logger.info('Table transferred', { orderId, from: order.table_id, to: targetTableId, userId });
    return { success: true, orderId, newTableId: targetTableId, table_occupied: seize.count === 0 };
  });
  notifyTablesChanged(order.outlet_id, [order.table_id, targetTableId]);
  return result;
}

async function mergeOrder(sourceOrderId, targetOrderId, userId, outletId = null) {
  const prisma = getDbClient();
  if (!targetOrderId || targetOrderId === 'auto') throw new BadRequestError('Valid target order ID required');
  // Scope BOTH fetches to the caller's outlet when it is known (super_admin/HO
  // roles pass no outletId and skip). assertOrderOwnership only guards the source
  // (params.id); the body-supplied target is otherwise unscoped, so scoping it
  // here makes a cross-outlet target resolve to null -> NotFoundError, blocking
  // cross-tenant item movement / order cancellation.
  const sourceWhere = outletId ? { id: sourceOrderId, outlet_id: outletId } : { id: sourceOrderId };
  const targetWhere = outletId ? { id: targetOrderId, outlet_id: outletId } : { id: targetOrderId };
  const [source, target] = await Promise.all([
    prisma.order.findFirst({ where: sourceWhere, include: { order_items: true } }),
    prisma.order.findFirst({ where: targetWhere }),
  ]);
  if (!source || !target) throw new NotFoundError('Source or target order not found');
  if (source.id === target.id) throw new BadRequestError('Cannot merge an order into itself');
  if (source.outlet_id !== target.outlet_id) {
    throw new NotFoundError('Source or target order not found');
  }
  for (const [label, o] of [['source', source], ['target', target]]) {
    if (o.is_paid || ['paid', 'cancelled', 'voided', 'refunded', 'completed'].includes(o.status)) {
      throw new BadRequestError(`Cannot merge a ${o.status} ${label} order`);
    }
  }
  // Money already tendered against either bill would be stranded by a merge.
  const { getPaymentTotals } = require('./payment-totals');
  for (const o of [source, target]) {
    const totals = await getPaymentTotals(prisma, o.id);
    if (totals.net > 0.01) {
      throw new BadRequestError('Cannot merge orders after a payment has been tendered');
    }
  }
  await eodService.assertBusinessDayOpen(prisma, target.outlet_id);

  const result = await prisma.$transaction(async (tx) => {
    // Move items from source to target
    await tx.orderItem.updateMany({ where: { order_id: sourceOrderId }, data: { order_id: targetOrderId } });
    // The kitchen keeps cooking these tickets, now for the surviving order.
    await tx.kOT.updateMany({ where: { order_id: sourceOrderId }, data: { order_id: targetOrderId } });
    // Keep deduction claims attached to the surviving order.
    if (tx.inventoryDeduction?.updateMany) {
      await tx.inventoryDeduction.updateMany({ where: { order_id: sourceOrderId }, data: { order_id: targetOrderId } });
    }
    // Recalculate target totals with proper tax engine, keeping the discounts
    // both bills already had: the guests were quoted those totals.
    const taxConfig = await getOutletTaxConfig(tx, target.outlet_id);
    const mergedTip = round2((Number(target.tip_amount) || 0) + (Number(source.tip_amount) || 0));
    const totals = await recalcOrderTotals(
      tx, targetOrderId, taxConfig,
      round2((Number(target.discount_amount) || 0) + (Number(source.discount_amount) || 0)),
      Number(target.loyalty_discount) || 0,
      mergedTip,
    );
    await tx.order.update({
      where: { id: targetOrderId },
      data: {
        subtotal: totals.subtotal,
        taxable_amount: round2(totals.taxableAmount),
        discount_amount: round2(totals.discount),
        cgst: Math.round(totals.cgst * 100) / 100,
        sgst: Math.round(totals.sgst * 100) / 100,
        igst: Math.round(totals.igst * 100) / 100,
        total_tax: Math.round(totals.totalTax * 100) / 100,
        total_amount: Math.round(totals.totalAmount * 100) / 100,
        round_off: Math.round(totals.roundOff * 100) / 100,
        grand_total: totals.grandTotal,
        tip_amount: mergedTip,
      },
    });
    // Cancel source order
    await tx.order.update({ where: { id: sourceOrderId }, data: { status: 'cancelled', notes: `Merged into ${targetOrderId}` } });
    if (source.table_id) {
      await tx.table.update({ where: { id: source.table_id }, data: { status: 'available', current_order_id: null } });
    }
    logger.info('Orders merged', { source: sourceOrderId, target: targetOrderId, userId });
    return { success: true, targetOrderId };
  });
  notifyTablesChanged(source.outlet_id, [source.table_id, target.table_id]);
  return result;
}

/**
 * Validates one offline-sync order's money snapshot (M-P0-2). The desktop's
 * price-at-sale numbers are honoured only when they are internally
 * consistent and within sane bounds — a cashier must not be able to sync a
 * paid ₹0 order, a discount larger than the bill, or totals that do not add
 * up. Returns an error string, or null when acceptable.
 * @param {object} o - Offline order payload
 * @param {{isNew: boolean}} opts - Date-window checks apply only to new orders
 *   (idempotent replays of already-synced orders must still dedupe).
 * @returns {string|null}
 */
function validateOfflineOrderMoney(o, { isNew }) {
  const num = (v) => Number(v) || 0;
  const subtotal = round2(num(o.subtotal));
  const tax = round2(num(o.tax_amount));
  const discount = round2(num(o.discount_amount));
  const serviceCharge = round2(num(o.service_charge));
  const roundOff = round2(num(o.round_off));
  const total = round2(num(o.total_amount));
  const items = Array.isArray(o.items) ? o.items : [];
  const status = o.status || 'confirmed';

  for (const [field, value] of [['subtotal', subtotal], ['tax_amount', tax],
    ['discount_amount', discount], ['total_amount', total], ['service_charge', serviceCharge]]) {
    if (!Number.isFinite(value) || value < 0) return `Invalid ${field}`;
  }
  if (discount > subtotal + 0.01) return 'discount_amount exceeds subtotal';
  if (round2(num(o.cgst_amount) + num(o.sgst_amount)) > tax + 0.01) {
    return 'cgst_amount + sgst_amount exceeds tax_amount';
  }

  // Per-item arithmetic + items must sum to the subtotal.
  let itemsSum = 0;
  for (const item of items) {
    const qty = Number(item.quantity);
    const unitPrice = num(item.unit_price);
    const addonTotal = num(item.addon_total);
    const totalPrice = num(item.total_price);
    if (!Number.isInteger(qty) || qty < 1 || qty > 999) return 'Invalid item quantity';
    if (unitPrice < 0 || totalPrice < 0 || addonTotal < 0) return 'Invalid item price';
    const expectedItem = round2(qty * unitPrice + addonTotal);
    if (Math.abs(totalPrice - expectedItem) > Math.max(1.01, expectedItem * 0.02)) {
      return 'Item total_price does not match quantity x unit_price';
    }
    itemsSum = round2(itemsSum + totalPrice);
  }
  if (items.length > 0 && Math.abs(itemsSum - subtotal) > Math.max(1.01, subtotal * 0.01)) {
    return 'Items do not sum to subtotal';
  }
  if (items.length === 0 && subtotal > 0 && !['merged', 'cancelled'].includes(status)) {
    return 'Order has a subtotal but no items';
  }

  // Grand-total arithmetic. Tax-exclusive (IN): subtotal - discount + tax.
  // Tax-inclusive (AU / gst_inclusive): tax already inside subtotal.
  const expectedExclusive = round2(subtotal - discount + tax + serviceCharge + roundOff);
  const expectedInclusive = round2(subtotal - discount + serviceCharge + roundOff);
  const tolerance = Math.max(1.01, total * 0.01);
  if (Math.abs(total - expectedExclusive) > tolerance
      && Math.abs(total - expectedInclusive) > tolerance) {
    return 'total_amount does not reconcile with subtotal, discount and tax';
  }

  // A paid order with real items can never total zero (100%-discount comps
  // must go through the manager-PIN void/comp flow, not offline sync).
  if (['paid', 'completed'].includes(status) && subtotal > 0 && total <= 0) {
    return 'Paid order total cannot be zero when subtotal is positive';
  }
  if (['paid', 'completed'].includes(status) && o.payment_method) {
    try {
      require('../integrations/payment.service').classifyManualPayment({
        method: o.payment_method, razorpayPaymentId: null, loyaltyPointsRedeem: 0,
      });
    } catch (err) {
      return err.message;
    }
    if (String(o.payment_method).toLowerCase() === 'due') {
      return "Offline paid order cannot use payment_method 'due'";
    }
  }

  const legs = o.payment_splits || [];
  if (legs.length) {
    const collected = round2(legs.reduce((sum, leg) => sum + num(leg.amount), 0));
    if (collected > total + 0.01) return 'payment_splits collected exceeds total_amount';
    for (const leg of legs) {
      try {
        const { due } = require('../integrations/payment.service').classifyManualPayment({
          method: leg.method, razorpayPaymentId: null, loyaltyPointsRedeem: 0,
        });
        if (due) return "payment_splits cannot use payment_method 'due'";
      } catch (err) {
        return err.message;
      }
    }
  }

  // Date window: no future-dated sales, and new orders may not be backdated
  // beyond the sync window (default 7 days) into closed periods.
  const now = Date.now();
  const maxFutureMs = 24 * 3600 * 1000;
  for (const field of ['created_at', 'paid_at', 'billed_at']) {
    if (o[field]) {
      const t = new Date(o[field]).getTime();
      if (!Number.isFinite(t)) return `Invalid ${field}`;
      if (t > now + maxFutureMs) return `${field} is in the future`;
    }
  }
  if (isNew && o.created_at) {
    const maxAgeDays = Number(process.env.OFFLINE_SYNC_MAX_AGE_DAYS) || 7;
    if (new Date(o.created_at).getTime() < now - maxAgeDays * 24 * 3600 * 1000) {
      return `created_at is older than the ${maxAgeDays}-day offline sync window`;
    }
  }
  return null;
}

/**
 * Books the individual tenders an offline device collected (split bill or part
 * payments). Each tender carries a client id stored as transaction_id, so a
 * resent order adds only the tenders the cloud does not have yet.
 * @param {object} tx - Prisma transaction client
 * @param {object} args
 * @param {object} args.o - Offline order payload
 * @param {string} args.orderId - Cloud order id
 * @param {string} args.outletId - Outlet id
 * @param {string} args.userId - Staff member syncing
 * @returns {Promise<number>} number of tenders newly booked
 */
async function bookOfflineTenders(tx, { o, orderId, outletId, userId }) {
  const legs = (o.payment_splits || []).map((leg, index) => ({
    ref: `offline:${leg.id || `${o.id}:${index}`}`,
    method: require('../integrations/payment.service').classifyManualPayment({
      method: leg.method, razorpayPaymentId: null, loyaltyPointsRedeem: 0,
    }).method,
    amount: round2(Number(leg.amount)),
  }));
  if (!legs.length) return 0;
  const booked = await tx.payment.findMany({
    where: { order_id: orderId, is_deleted: false, transaction_id: { in: legs.map((l) => l.ref) } },
    select: { transaction_id: true },
  });
  const have = new Set(booked.map((p) => p.transaction_id));
  const missing = legs.filter((l) => !have.has(l.ref));
  for (const leg of missing) {
    await tx.payment.create({
      data: {
        outlet_id: outletId,
        order_id: orderId,
        method: leg.method,
        amount: leg.amount,
        transaction_id: leg.ref,
        status: 'success',
        processed_by: userId,
        processed_at: o.paid_at ? new Date(o.paid_at) : new Date(),
        gateway_response: {
          offline_captured: true,
          ...(o.payment_note ? { note: o.payment_note } : {}),
        },
      },
    });
  }
  return missing.length;
}

/**
 * syncOfflineOrders — replays orders captured by the offline desktop POS (v2 contract).
 *
 * Semantics (price-at-sale wins — prices are NEVER re-derived from the menu):
 * - Idempotent on the client UUID: the cloud order is created WITH the client id,
 *   so a retried batch finds the existing row and returns 'exists' + its cloud
 *   order_number instead of duplicating.
 * - The client's financial snapshot is trusted verbatim (subtotal/tax/discount/total);
 *   when cgst+sgst are 0 but tax_amount > 0 the tax lands in igst (AU single-GST).
 * - Table keep-both policy: an occupied table never fails the sync — the order is
 *   created without seizing the table and the result carries conflict:'table_occupied'.
 * - Paid orders also get a Payment row mirroring processPayment's shape.
 * - KOTs are NOT created (they were printed offline); items land is_kot_sent:true.
 * - Per-order try/catch: one bad order can never fail the batch.
 *
 * @param {Array<object>} orders - Offline order payloads (see syncOfflineOrdersSchema)
 * @param {string|object} caller - Authenticated user performing the sync. The real
 *   controller passes the full req.user object ({ id, role, outlet_id, head_office_id })
 *   so we can enforce outlet scope; a bare userId STRING is the legacy/trusted path
 *   (offline self-test) and SKIPS the scope check. Either way it becomes staff_id.
 * @returns {Promise<Array<{id: string, status: 'synced'|'exists'|'failed', order_number?: string, conflict?: string, error?: string}>>}
 */
async function syncOfflineOrders(orders, caller) {
  const prisma = getDbClient();
  const results = [];
  // Backward-compatible caller: a bare string is the trusted legacy path (no scope
  // info) — enforce outlet scope only when a full req.user object was passed.
  const userId = typeof caller === 'string' ? caller : caller?.id;
  const scope = (caller && typeof caller === 'object') ? caller : null;

  // Normalise an offline status to the cloud lifecycle: a live/created order
  // lands as 'confirmed'; everything else (held/ready/billed/paid/cancelled/
  // completed/merged) passes through unchanged (Order.status is a free VarChar).
  const mapStatus = (s) => (s === 'active' || s === 'created') ? 'confirmed' : (s || 'confirmed');
  // Stable item-id contract: only override the OrderItem PK when the client sent
  // a real UUID. Custom/open items may carry an empty or non-uuid id, in which
  // case we fall back to Prisma's gen_random_uuid() default.
  const isUuid = (v) => typeof v === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
  // Forward-only lifecycle rank — a re-synced order may only advance, never
  // regress. created/confirmed/held=1 < ready=2 < billed=3 < paid/completed=4
  // < cancelled/merged=5 (terminal). 'merged' is a source ticket emptied by an
  // offline split/merge — like 'cancelled' it is a terminal end-state.
  const statusRank = (s) => ({
    created: 1, confirmed: 1, active: 1, held: 1,
    ready: 2, billed: 3, paid: 4, completed: 4, cancelled: 5, merged: 5,
  }[s] || 1);
  // A terminal cloud order is never mutated by a forward-merge (its financial
  // snapshot, items and table assignment are frozen); only the KOT status (a
  // kitchen-display concern) may still be reconciled onto it.
  const TERMINAL = new Set(['paid', 'completed', 'cancelled', 'merged']);
  // Offline KDS statuses map onto the cloud KOT lifecycle; 'sent' is the offline
  // alias for the cloud's freshly-printed 'pending'.
  const normalizeKotStatus = (s) => {
    const v = String(s || '').toLowerCase();
    if (!v) return 'pending';
    return v === 'sent' ? 'pending' : v;
  };

  for (let o of orders || []) {
    try {
      // Outlet is needed for the order_number, the region-aware tax split and
      // (when a new Customer is minted) the owning tenant. Fetch it WITH
      // head_office so resolveOutletTaxConfig sees every AU/IN signal.
      const outlet = await prisma.outlet.findFirst({
        where: { id: o.outlet_id, is_deleted: false },
        select: {
          id: true, code: true, head_office_id: true, timezone: true,
          currency: true, country: true, state: true,
          head_office: { select: { country_code: true, region: true, gst_inclusive: true, currency: true } },
        },
      });
      if (!outlet) {
        results.push({ id: o.id, status: 'failed', error: 'Outlet not found' });
        continue;
      }

      // ── Multi-tenant scope guard ────────────────────────────────────────
      // The outlet is resolved from the attacker-supplied o.outlet_id, so without
      // this a CREATE_ORDER user at one outlet could inject orders/payments into
      // another tenant. Enforce only when a full caller object was passed (the
      // legacy string path is trusted): super_admin syncs anywhere; an owner is
      // bounded to their head office; every other role to their own outlet. On
      // mismatch fail just this order (skipping create AND merge) and continue.
      if (scope && scope.role !== 'super_admin') {
        const inScope = scope.role === 'owner'
          ? outlet.head_office_id === scope.head_office_id
          : outlet.id === scope.outlet_id;
        if (!inScope) {
          results.push({ id: o.id, status: 'failed', error: 'Outlet not in scope' });
          continue;
        }
      }

      // ── Idempotency + forward-only merge ────────────────────────────────
      // The client UUID is the primary key. A retried batch finds the existing
      // row; if the incoming state is strictly MORE advanced we replay the
      // forward transition (never regress, never double-create a Payment).
      const existing = await prisma.order.findUnique({
        where: { id: o.id },
        select: {
          id: true, order_number: true, status: true, is_paid: true,
          grand_total: true, outlet_id: true, table_id: true, notes: true, invoice_number: true,
        },
      });
      // Cross-tenant merge guard (M-P0-2): the client UUID may collide with
      // (or deliberately target) another outlet's order. Never merge into,
      // mutate, or mint a Payment on an order owned by a different outlet.
      if (existing && existing.outlet_id !== o.outlet_id) {
        results.push({ id: o.id, status: 'failed', error: 'Order belongs to a different outlet' });
        continue;
      }

      // Money/date bounds — checked before ANY create or merge mutation.
      // Exception: a replay of an already-terminal cloud order is a dedupe
      // ack, not a mutation — never fail it on a legacy money snapshot or
      // the desktop would retry the batch forever.
      const isTerminalReplay = existing && TERMINAL.has(existing.status);
      const moneyError = isTerminalReplay
        ? null
        : validateOfflineOrderMoney(o, { isNew: !existing });
      if (moneyError) {
        results.push({ id: o.id, status: 'failed', error: moneyError });
        continue;
      }

      let offlinePaymentMethod = 'cash';
      try {
        offlinePaymentMethod = require('../integrations/payment.service')
          .classifyManualPayment({
            method: o.payment_method || 'cash', razorpayPaymentId: null, loyaltyPointsRedeem: 0,
          }).method;
      } catch (_) {
        // Unpaid orders may carry a preset method the guard rejects for
        // settlement; paid ones were already rejected by validation above.
        offlinePaymentMethod = String(o.payment_method || 'cash').toLowerCase();
      }

      // Invoice-number uniqueness within the outlet (a replay of the same
      // order keeping its own invoice number is fine).
      if (o.invoice_number && o.invoice_number !== existing?.invoice_number
          && typeof prisma.order.findFirst === 'function') {
        const invoiceClash = await prisma.order.findFirst({
          where: {
            outlet_id: o.outlet_id, invoice_number: o.invoice_number,
            is_deleted: false, id: { not: o.id },
          },
          select: { id: true },
        });
        if (invoiceClash) {
          results.push({ id: o.id, status: 'failed', error: 'invoice_number already used by another order at this outlet' });
          continue;
        }
      }

      // Locked-EOD guard: nothing may post into a locked business date
      // (outlet timezone) — new backdated orders, merges that change an
      // existing order, or payments dated inside the locked day. A pure
      // terminal replay is a dedupe ack and stays allowed.
      if (!isTerminalReplay && prisma.eODReport
          && typeof prisma.eODReport.findFirst === 'function') {
        const postingDates = [o.created_at, o.paid_at].filter(Boolean);
        let lockedDateKey = null;
        for (const postingDate of postingDates) {
          const dateKey = eodService.businessDateKey(postingDate, outlet.timezone);
          const lockedEod = await prisma.eODReport.findFirst({
            where: {
              outlet_id: o.outlet_id,
              report_date: new Date(`${dateKey}T00:00:00.000Z`),
              status: 'locked',
            },
            select: { id: true },
          });
          if (lockedEod) { lockedDateKey = dateKey; break; }
        }
        if (lockedDateKey) {
          results.push({ id: o.id, status: 'failed', error: `posting date ${lockedDateKey} falls in a locked EOD period` });
          continue;
        }
      }

      // Table must belong to this outlet; a foreign/unknown table id is
      // dropped (order still syncs, table untouched) rather than seized.
      if (o.table_id && prisma.table && typeof prisma.table.findFirst === 'function') {
        const tableRow = await prisma.table.findFirst({
          where: { id: o.table_id, outlet_id: o.outlet_id, is_deleted: false },
          select: { id: true },
        });
        if (!tableRow) o = { ...o, table_id: null };
      }

      if (existing) {
        const incomingStatus = mapStatus(o.status);
        const existingIsTerminal = TERMINAL.has(existing.status);
        const statusAdvances = statusRank(incomingStatus) > statusRank(existing.status);
        // Only mint a Payment the first time the order becomes paid (never for an
        // order the cloud already marks paid — that would double-charge).
        const becomesPaid = (incomingStatus === 'paid' || incomingStatus === 'completed') && !existing.is_paid;

        // ── Item-merge on idempotent replay ─────────────────────────────────
        // A lost 2xx can make the desktop resend an order it already created,
        // sometimes with items added after the first successful sync. Insert any
        // incoming item whose client order_items.id is NOT already an OrderItem
        // on this order; never touch or delete existing items. A terminal order
        // is frozen — no item is added to it. Guarded on item.id presence, so a
        // legacy id-less replay stays a pure no-op.
        const incomingWithIds = (o.items || []).filter((it) => it && isUuid(it.id));
        let itemsToInsert = [];
        // Cloud OrderItem ids the device no longer carries — split/merge moved
        // them OFF this order. Reconciled (soft-deleted) below so the surviving
        // items keep summing to the re-asserted total.
        let itemsToRemove = [];
        // Run the reconcile when the payload carries items (normal edit) OR the
        // incoming status is merged/cancelled — those legitimately arrive with an
        // EMPTY items array (a split/merge moved every line off the source), and
        // we still need to clear the source's stale cloud items so they don't
        // double-count against the target. A non-terminal empty payload never
        // reaches here, so a status-only replay can't wipe a live order's items.
        if ((incomingWithIds.length || incomingStatus === 'merged' || incomingStatus === 'cancelled') && !existingIsTerminal) {
          const existingItems = await prisma.orderItem.findMany({
            where: { order_id: existing.id, is_deleted: false },
            select: { id: true },
          });
          const haveIds = new Set(existingItems.map((r) => r.id));
          itemsToInsert = incomingWithIds.filter((it) => !haveIds.has(it.id));
          // The offline device's item set is authoritative: any live cloud item
          // whose id the payload no longer carries was moved off this order.
          // Guarded on incomingWithIds so a payload that omits items never wipes.
          const incomingIdSet = new Set(incomingWithIds.map((it) => it.id));
          itemsToRemove = existingItems
            .map((r) => r.id)
            .filter((id) => !incomingIdSet.has(id));
        }

        // ── Full-state reconcile signals — never regress/mutate a terminal order.
        // The device holds the FINAL order state (transfer, discount, void, more
        // items). grand_total is the summary signal for a financial change; a KOT
        // status change reconciles even when the order body is unchanged.
        const incomingGrand = round2(Number(o.total_amount) || 0);
        const grandChanged = Math.abs(incomingGrand - round2(Number(existing.grand_total) || 0)) > 0.001;
        const financialChange = !existingIsTerminal
          && (grandChanged || itemsToInsert.length > 0 || itemsToRemove.length > 0);
        const tableChanged = !existingIsTerminal && o.table_id != null && o.table_id !== existing.table_id;

        // Notes reconcile only when the payload explicitly carries a note; the
        // offline trace tag is re-appended so repeated re-syncs stay idempotent.
        let reconciledNotes = null;
        let notesChanged = false;
        if (!existingIsTerminal && o.notes != null && String(o.notes).trim() !== '') {
          const tag = o.order_number ? ` [offline:${o.order_number}]` : '';
          reconciledNotes = `${String(o.notes)}${tag}`.trim();
          notesChanged = reconciledNotes !== (existing.notes || null);
        }

        // KOT statuses (offline KDS) reconcile onto any matching cloud KOTs by
        // outlet_id+kot_number — allowed even on a terminal order (served/ready is
        // a kitchen-display fact, not an order-state regression).
        const kotsToUpsert = (o.kots || []).filter((k) => k && k.kot_number);

        const hasTenders = !existingIsTerminal && (o.payment_splits || []).length > 0;
        const reconcileNeeded = hasTenders || statusAdvances || itemsToInsert.length || itemsToRemove.length
          || financialChange || tableChanged || notesChanged || kotsToUpsert.length;

        let merged = false;
        let conflict;
        if (reconcileNeeded) {
          // Region-aware tax split for the re-asserted financial snapshot.
          let cgst = 0, sgst = 0, igst = 0, itemGstRate = 0;
          let subtotal = 0, discountAmount = 0, totalTax = 0, grandTotal = 0, roundOff = 0;
          let discountType = null, discountValue = 0;
          let itemTotals = [], itemsSum = 0, insertIds = new Set();
          const stationByItem = new Map();
          if (financialChange) {
            subtotal = round2(Number(o.subtotal) || 0);
            discountAmount = round2(Number(o.discount_amount) || 0);
            totalTax = round2(Number(o.tax_amount) || 0);
            grandTotal = round2(Number(o.total_amount) || 0);
            roundOff = round2(Number(o.round_off) || 0);
            discountValue = round2(Number(o.discount_value) || 0);
            discountType = o.discount_type || (discountAmount > 0 ? 'flat' : null);

            const { country_code: cc, gst_inclusive: gi, default_gst_rate: dgr } =
              resolveOutletTaxConfig(outlet);
            const clientCgst = round2(Number(o.cgst_amount) || 0);
            const clientSgst = round2(Number(o.sgst_amount) || 0);
            itemGstRate = dgr;
            if (cc === 'AU') {
              igst = totalTax;
              itemGstRate = 10;
            } else if (clientCgst + clientSgst > 0) {
              cgst = clientCgst;
              sgst = clientSgst;
            } else if (gi && totalTax > 0) {
              cgst = round2(totalTax / 2);
              sgst = round2(totalTax - cgst);
            }
          }
          if (itemsToInsert.length) {
            const allItems = o.items || [];
            itemTotals = allItems.map((i) => round2(Number(i.total_price) || 0));
            itemsSum = round2(itemTotals.reduce((a, b) => a + b, 0));
            insertIds = new Set(itemsToInsert.map((it) => it.id));

            // Best-effort station lookup for the inserted items (cosmetic).
            try {
              const menuIds = [...new Set(itemsToInsert.map((i) => i.menu_item_id).filter(Boolean))];
              if (menuIds.length) {
                const menuRows = await prisma.menuItem.findMany({
                  where: { id: { in: menuIds } },
                  select: { id: true, kitchen_station: true },
                });
                menuRows.forEach((mi) => stationByItem.set(mi.id, mi.kitchen_station || 'KITCHEN'));
              }
            } catch (_) { /* station lookup must not block the merge */ }
          }

          await prisma.$transaction(async (tx) => {
            // One consolidated Order.update carrying every reconciled column, so a
            // status+financial+table+notes merge is a single write (call-count
            // stability the tests rely on).
            const orderUpdateData = {};

            // Status forward-transition (+ paid / void bookkeeping).
            if (statusAdvances) {
              orderUpdateData.status = incomingStatus;
              if (o.invoice_number) orderUpdateData.invoice_number = o.invoice_number;
              if (becomesPaid) {
                orderUpdateData.is_paid = true;
                orderUpdateData.paid_at = o.paid_at ? new Date(o.paid_at) : new Date();
                if (!o.invoice_number && !existing.invoice_number) {
                  orderUpdateData.invoice_number = await generateInvoiceNumber(tx, existing.outlet_id);
                }
              }
              if (incomingStatus === 'cancelled') {
                orderUpdateData.cancelled_at = o.cancelled_at ? new Date(o.cancelled_at) : new Date();
                orderUpdateData.cancelled_by = userId;
                const reason = o.cancel_reason || o.notes;
                if (reason) orderUpdateData.cancel_reason = String(reason).slice(0, 500);
              }
            }

            // Table transfer (db-transfer-table replayed as the order's final table).
            if (tableChanged) orderUpdateData.table_id = o.table_id;

            // Notes (db-update-notes).
            if (notesChanged) orderUpdateData.notes = reconciledNotes;

            // Financial snapshot re-assert — the device numbers are authoritative
            // (discount, taxable, tax split, round-off, grand total all track it).
            if (financialChange) {
              Object.assign(orderUpdateData, {
                subtotal,
                taxable_amount: round2(Math.max(subtotal - discountAmount, 0)),
                discount_amount: discountAmount,
                discount_type: discountType,
                discount_value: discountValue,
                cgst,
                sgst,
                igst,
                total_tax: totalTax,
                round_off: roundOff,
                grand_total: grandTotal,
                total_amount: grandTotal,
              });
            }

            if (Object.keys(orderUpdateData).length) {
              await tx.order.update({ where: { id: existing.id }, data: orderUpdateData });
            }

            if (hasTenders) {
              await bookOfflineTenders(tx, {
                o, orderId: existing.id, outletId: existing.outlet_id, userId,
              });
            }

            // Otherwise create exactly ONE Payment when the order first becomes
            // paid and none exists yet — mirrors processPayment's row shape.
            if (!hasTenders && statusAdvances && becomesPaid) {
              const payExists = await tx.payment.findFirst({
                where: { order_id: existing.id, is_deleted: false },
                select: { id: true },
              });
              if (!payExists) {
                await tx.payment.create({
                  data: {
                    outlet_id: existing.outlet_id,
                    order_id: existing.id,
                    method: offlinePaymentMethod,
                    // Device price-at-sale is authoritative (matches the create
                    // path + the financial re-assert above). Using the stale
                    // existing.grand_total here undercharged by exactly the value
                    // of any items added offline after the first sync.
                    amount: round2(Number(o.total_amount) || Number(existing.grand_total) || 0),
                    status: 'success',
                    processed_by: userId,
                    processed_at: o.paid_at ? new Date(o.paid_at) : new Date(),
                    gateway_response: {
                      offline_captured: true,
                      ...(o.payment_note ? { note: o.payment_note } : {}),
                    },
                  },
                });
              }
            }

            if (statusAdvances) {
              await tx.orderStatusHistory.create({
                data: { order_id: existing.id, from_status: existing.status || null, to_status: incomingStatus, changed_by: userId },
              });
            }

            // Item-merge — insert only the NEW items (never modify/delete an
            // existing one). item_tax is a proportional share of the payload
            // total_tax over the FULL incoming item set (the last payload item
            // absorbs the rounding remainder), exactly as the create path does;
            // only ids not yet present are actually inserted.
            if (itemsToInsert.length) {
              const allItems = o.items || [];
              let remainingTax = totalTax;
              for (let idx = 0; idx < allItems.length; idx++) {
                const it = allItems[idx];
                const itemTotal = itemTotals[idx];
                const isLast = idx === allItems.length - 1;
                const share = itemsSum > 0
                  ? (isLast ? round2(remainingTax) : round2(totalTax * (itemTotal / itemsSum)))
                  : 0;
                remainingTax = round2(remainingTax - share);
                // Skip items already present (or id-less) — idempotent replay.
                if (!isUuid(it.id) || !insertIds.has(it.id)) continue;
                await tx.orderItem.create({
                  data: {
                    id: it.id, // client order_items.id — dedupes on the PK across retries
                    order_id: existing.id,
                    menu_item_id: it.menu_item_id,
                    variant_id: it.variant_id || null,
                    name: it.item_name,
                    variant_name: it.variant_name || null,
                    quantity: it.quantity,
                    unit_price: round2(Number(it.unit_price) || 0),
                    addons_total: round2(Number(it.addon_total) || 0),
                    item_total: itemTotal,
                    gst_rate: itemGstRate,
                    item_tax: share,
                    kitchen_station: stationByItem.get(it.menu_item_id) || 'KITCHEN',
                    notes: it.notes || null,
                    is_kot_sent: true,
                    status: 'sent',
                  },
                });
              }
            }

            // Item-removal reconcile — soft-delete any cloud OrderItem the device
            // no longer carries (split/merge moved it onto another order). The
            // device item set is authoritative, so the survivors sum to the
            // re-asserted total. Idempotent: the is_deleted:false guard makes a
            // repeat sync a count-0 no-op.
            if (itemsToRemove.length) {
              await tx.orderItem.updateMany({
                where: { order_id: existing.id, id: { in: itemsToRemove }, is_deleted: false },
                data: { is_deleted: true },
              });
            }

            // A settled, voided or emptied order no longer needs its table.
            const orderLeavesTable = statusAdvances
              && ['paid', 'completed', 'cancelled', 'merged'].includes(incomingStatus);
            // Table free/seize — a transfer frees the old table (only if it still
            // points at this order) and conditionally seizes the new one; a void
            // or merge simply releases the table the emptied order held (keep-both
            // never clobbers a table another live order now owns).
            if (tableChanged) {
              if (existing.table_id) {
                await tx.table.updateMany({
                  where: { id: existing.table_id, outlet_id: o.outlet_id, current_order_id: existing.id },
                  data: { status: 'available', current_order_id: null },
                });
              }
              if (!orderLeavesTable) {
                const seized = await tx.table.updateMany({
                  where: { id: o.table_id, outlet_id: o.outlet_id, current_order_id: null, status: { not: 'occupied' } },
                  data: { status: 'occupied', current_order_id: existing.id },
                });
                if (seized.count === 0) conflict = 'table_occupied';
              }
            } else if (orderLeavesTable) {
              // Paid offline, voided, or emptied by a split/merge — release the
              // table it held (only while it still points at this order).
              const freeId = existing.table_id || o.table_id;
              if (freeId) {
                await tx.table.updateMany({
                  where: { id: freeId, outlet_id: o.outlet_id, current_order_id: existing.id },
                  data: { status: 'available', current_order_id: null },
                });
              }
            }

            // KOT status reconcile — updateMany (KOT has no unique on kot_number),
            // a harmless no-op when no cloud KOT matches (KOTs printed offline are
            // not recreated on sync).
            for (const k of kotsToUpsert) {
              await tx.kOT.updateMany({
                where: { outlet_id: existing.outlet_id, kot_number: String(k.kot_number), is_deleted: false },
                data: { status: normalizeKotStatus(k.status) },
              });
            }

            // Inventory: deduct exactly once when the order becomes
            // paid/completed offline (money already collected on device,
            // so negative stock warns instead of wedging the sync).
            if (statusAdvances && (incomingStatus === 'paid' || incomingStatus === 'completed')) {
              await _deductInventoryForOrder(tx, existing.id, existing.outlet_id, {
                channel: 'offline', forceAllowNegative: true, performedBy: userId,
              });
            }
          }, { maxWait: 8000, timeout: 20000 });

          // Other terminals' floor plans follow at once.
          const syncIo = getIO();
          if (syncIo && existing.table_id) {
            syncIo.of('/orders').to(`outlet:${existing.outlet_id}`).emit('table_status_change', { table_id: existing.table_id });
          }

          // Offline cancel of a previously-deducted order restocks it.
          if (statusAdvances && incomingStatus === 'cancelled') {
            try {
              const inventoryService = require('../inventory/inventory.service');
              await inventoryService.restockFromCancelledOrder(existing.id);
            } catch (invErr) {
              logger.warn('Restock after offline cancel failed (non-fatal)', { id: existing.id, error: invErr.message });
            }
          }
          merged = true;
        }
        // Replay healing: a paid/completed order that never deducted
        // (legacy channel) deducts now; claim rows make repeats no-ops.
        if ((existing.is_paid || existing.status === 'completed' || existing.status === 'paid')
            && prisma.inventoryDeduction && prisma.stockTransaction) {
          try {
            const { ensureInventoryDeducted } = require('../inventory/inventory-deduction.service');
            await ensureInventoryDeducted(prisma, existing.id, existing.outlet_id, {
              channel: 'offline', forceAllowNegative: true, performedBy: userId,
            });
          } catch (invErr) {
            logger.warn('Offline replay inventory healing failed (non-fatal)', { id: existing.id, error: invErr.message });
          }
        }
        const mergeResult = { id: o.id, status: 'exists', order_number: existing.order_number, merged };
        if (conflict) mergeResult.conflict = conflict;
        results.push(mergeResult);
        continue;
      }

      // Best-effort kitchen_station lookup — cosmetic only. Deliberately NO
      // availability or price validation: the device already sold at these numbers.
      const stationByItem = new Map();
      try {
        const menuIds = [...new Set((o.items || []).map((i) => i.menu_item_id).filter(Boolean))];
        if (menuIds.length) {
          const menuRows = await prisma.menuItem.findMany({
            where: { id: { in: menuIds }, outlet_id: o.outlet_id },
            select: { id: true, kitchen_station: true, base_price: true },
          });
          menuRows.forEach((mi) => stationByItem.set(mi.id, mi.kitchen_station || 'KITCHEN'));
          // DB-price sanity floor: where an item resolves to this outlet's
          // menu (no variant), a synced unit_price below half the current
          // menu price is rejected — price-at-sale variance and discounts
          // pass, ₹0/₹1 pocket-the-cash syncs do not.
          const menuPriceById = new Map(menuRows.map((mi) => [mi.id, Number(mi.base_price)]));
          for (const item of o.items || []) {
            const dbPrice = menuPriceById.get(item.menu_item_id);
            if (dbPrice > 0 && !item.variant_id
                && Number(item.unit_price) < dbPrice * 0.5) {
              throw new BadRequestError(
                `Offline unit_price for '${item.item_name}' is far below the menu price`
              );
            }
          }
        }
      } catch (err) {
        if (err instanceof BadRequestError) throw err;
        /* station lookup failing must not block the sync */
      }

      // ── Customer resolution — never let an untrusted client id fail the order.
      // The desktop mints LOCAL Customer UUIDs that don't exist in the cloud, so
      // a blind pass-through P2003s forever. Verify the id; else find-or-create
      // by phone (Customer.phone is globally unique); else drop it to null.
      const custPhone = o.customer_phone ? String(o.customer_phone).slice(0, 15) : null;
      let resolvedCustomerId = null;
      if (o.customer_id) {
        const existingCust = await prisma.customer.findUnique({
          where: { id: o.customer_id }, select: { id: true },
        });
        if (existingCust) resolvedCustomerId = existingCust.id;
      }
      if (!resolvedCustomerId && custPhone) {
        // Upsert is race-safe on the unique phone; an order-less customer stays
        // scoped to its tenant via head_office_id (see Customer model comment).
        const cust = await prisma.customer.upsert({
          where: { phone: custPhone },
          update: {},
          create: {
            phone: custPhone,
            full_name: o.customer_name ? String(o.customer_name).slice(0, 150) : null,
            head_office_id: outlet.head_office_id || null,
          },
          select: { id: true },
        });
        resolvedCustomerId = cust.id;
      }

      // ── Financial mapping — trust the client's captured-at-sale numbers ──
      const subtotal = round2(Number(o.subtotal) || 0);
      const discountAmount = round2(Number(o.discount_amount) || 0);
      const totalTax = round2(Number(o.tax_amount) || 0);
      const grandTotal = round2(Number(o.total_amount) || 0);
      const roundOff = round2(Number(o.round_off) || 0);

      // Region-aware tax split (NOT the old cgst==0→IGST heuristic — an IN
      // gst_inclusive order also has cgst==0). Resolve the outlet region once:
      //  • AU → single 10% GST, the whole tax lands in igst.
      //  • IN → trust the client CGST/SGST split when present; otherwise, for a
      //    gst_inclusive order, derive the split from tax_amount.
      const { country_code: countryCode, gst_inclusive: gstInclusive, default_gst_rate: defaultGstRate } =
        resolveOutletTaxConfig(outlet);
      const clientCgst = round2(Number(o.cgst_amount) || 0);
      const clientSgst = round2(Number(o.sgst_amount) || 0);
      let cgst = 0, sgst = 0, igst = 0, itemGstRate = defaultGstRate;
      if (countryCode === 'AU') {
        igst = totalTax;
        itemGstRate = 10;
      } else if (clientCgst + clientSgst > 0) {
        cgst = clientCgst;
        sgst = clientSgst;
      } else if (gstInclusive && totalTax > 0) {
        cgst = round2(totalTax / 2);
        sgst = round2(totalTax - cgst);
      }

      // Status map: created/active (offline live orders) land as 'confirmed';
      // held/ready/billed/paid/cancelled/completed are kept as-is.
      const status = mapStatus(o.status);
      const isPaid = status === 'paid';
      const isTerminal = status === 'paid' || status === 'cancelled' || status === 'completed' || status === 'merged';

      const items = o.items || [];
      const itemTotals = items.map((i) => round2(Number(i.total_price) || 0));
      const itemsSum = round2(itemTotals.reduce((a, b) => a + b, 0));

      const offlineTag = o.order_number ? ` [offline:${o.order_number}]` : '';
      const notes = `${o.notes || ''}${offlineTag}`.trim() || null;

      const txResult = await prisma.$transaction(async (tx) => {
        const dailySequence = await nextDailySequence(tx, o.outlet_id);
        const orderNumber = generateOrderNumber(outlet.code, dailySequence);

        const created = await tx.order.create({
          data: {
            id: o.id, // client UUID — the idempotency key
            outlet_id: o.outlet_id,
            order_number: orderNumber,
            order_type: o.order_type || 'dine_in',
            status,
            table_id: o.table_id || null,
            customer_id: resolvedCustomerId,
            staff_id: userId,
            customer_name: o.customer_name ? String(o.customer_name).slice(0, 150) : null,
            customer_phone: custPhone,
            subtotal,
            // Clamp so a discount larger than the subtotal can't persist a
            // negative taxable_amount (matches createOrder).
            taxable_amount: round2(Math.max(subtotal - discountAmount, 0)),
            discount_amount: discountAmount,
            // Honor the device's discount snapshot (db-apply-discount) when present;
            // otherwise fall back to the derived flat type for a bare discount_amount.
            discount_type: o.discount_type || (discountAmount > 0 ? 'flat' : null),
            discount_value: round2(Number(o.discount_value) || 0),
            discount_reason: o.discount_reason ? String(o.discount_reason).slice(0, 200) : null,
            cgst,
            sgst,
            igst,
            total_tax: totalTax,
            total_amount: grandTotal,
            round_off: roundOff,
            grand_total: grandTotal,
            source: o.source || 'pos',
            notes,
            daily_sequence: dailySequence,
            // Older apps send paid orders without one.
            invoice_number: o.invoice_number || (isPaid ? await generateInvoiceNumber(tx, o.outlet_id) : null),
            is_paid: isPaid,
            paid_at: isPaid ? (o.paid_at ? new Date(o.paid_at) : new Date()) : null,
            ...(o.created_at ? { created_at: new Date(o.created_at) } : {}),
          },
        });

        // Items — client prices verbatim; item_tax is a proportional share of
        // total_tax by item_total (last item absorbs the rounding remainder so
        // the shares always sum exactly to total_tax).
        let remainingTax = totalTax;
        for (let idx = 0; idx < items.length; idx++) {
          const it = items[idx];
          const itemTotal = itemTotals[idx];
          const isLast = idx === items.length - 1;
          const share = itemsSum > 0
            ? (isLast ? round2(remainingTax) : round2(totalTax * (itemTotal / itemsSum)))
            : 0;
          remainingTax = round2(remainingTax - share);
          await tx.orderItem.create({
            data: {
              // Idempotent across retries: create WITH the client's local
              // order_items.id when it's a valid uuid; else let Prisma generate.
              ...(isUuid(it.id) ? { id: it.id } : {}),
              order_id: created.id,
              menu_item_id: it.menu_item_id,
              variant_id: it.variant_id || null,
              name: it.item_name,
              variant_name: it.variant_name || null,
              quantity: it.quantity,
              unit_price: round2(Number(it.unit_price) || 0),
              addons_total: round2(Number(it.addon_total) || 0),
              item_total: itemTotal,
              gst_rate: itemGstRate, // region-resolved (AU 10% / IN default)
              item_tax: share,
              kitchen_station: stationByItem.get(it.menu_item_id) || 'KITCHEN',
              notes: it.notes || null,
              is_kot_sent: true, // KOTs were printed on the offline device
              status: 'sent',
            },
          });
        }

        // Paid offline → record the tender. Mirrors processPayment's row shape
        // (status 'success' — revenue/refund reconciliation keys on it, not 'completed').
        if ((o.payment_splits || []).length) {
          await bookOfflineTenders(tx, { o, orderId: created.id, outletId: o.outlet_id, userId });
        } else if (isPaid) {
          await tx.payment.create({
            data: {
              outlet_id: o.outlet_id,
              order_id: created.id,
              method: offlinePaymentMethod,
              amount: grandTotal,
              status: 'success',
              processed_by: userId,
              processed_at: o.paid_at ? new Date(o.paid_at) : new Date(),
              gateway_response: {
                offline_captured: true,
                ...(o.payment_note ? { note: o.payment_note } : {}),
              },
            },
          });
        }

        if (status === 'paid' || status === 'completed') {
          await _deductInventoryForOrder(tx, created.id, o.outlet_id, {
            channel: 'offline', forceAllowNegative: true, performedBy: userId,
          });
        }

        await tx.orderStatusHistory.create({
          data: { order_id: created.id, from_status: null, to_status: status, changed_by: userId },
        });

        // Table keep-both policy: conditional seize, and an occupied table is a
        // soft conflict — the order is already created above, we just don't touch
        // the table and surface conflict:'table_occupied' to the client.
        let conflict;
        if (!isTerminal && o.table_id) {
          const seized = await tx.table.updateMany({
            where: { id: o.table_id, outlet_id: o.outlet_id, current_order_id: null, status: { not: 'occupied' } },
            data: { status: 'occupied', current_order_id: created.id },
          });
          if (seized.count === 0) conflict = 'table_occupied';
        }

        return { orderNumber, conflict };
      }, {
        // Same headroom as punchKOT: a big offline ticket writes many rows
        // sequentially in one interactive tx over Render↔DB latency.
        maxWait: 8000,
        timeout: 20000,
      });

      const result = { id: o.id, status: 'synced', order_number: txResult.orderNumber };
      if (txResult.conflict) result.conflict = txResult.conflict;
      results.push(result);
    } catch (err) {
      // One bad order must never fail the batch.
      logger.warn('syncOfflineOrders: order failed to sync', { id: o?.id, error: err.message });
      results.push({ id: o?.id, status: 'failed', error: err.message });
    }
  }

  return results;
}

/**
 * Sends an eBill (digital receipt) to a customer via SMS, Email, or returns
 * a WhatsApp deep-link URL for the caller to open.
 *
 * @param {string} orderId
 * @param {{ method: 'sms'|'email'|'whatsapp', phone?: string, email?: string }} opts
 * @returns {Promise<{ sent: boolean, channel: string, preview?: string, waUrl?: string }>}
 */
async function sendEBill(orderId, { method, phone, email }) {
  const { sendSms } = require('../../utils/sms.service');
  const { sendMail } = require('../../utils/mail.service');

  const order = await getOrderById(orderId);

  const outletName = order.outlet?.name || 'The Restaurant';
  const orderNum   = order.order_number || orderId.slice(-6).toUpperCase();
  const total      = Number(order.grand_total || 0);
  const currency   = order.outlet?.country_code === 'AU' ? 'A$' : '₹';
  const items      = (order.order_items || []).filter(i => !i.is_deleted);
  const itemLines  = items.map(i => `  • ${i.menu_item_name || i.name} x${i.quantity}`).join('\n');

  // ── SMS / WhatsApp text ──
  const shortMsg =
    `${outletName}\n` +
    `Order #${orderNum}\n` +
    itemLines + '\n' +
    `Total: ${currency}${total.toFixed(2)}\n` +
    `Thank you for dining with us!`;

  if (method === 'whatsapp') {
    const normalized = (phone || '').replace(/\D/g, '');
    const waUrl = `https://wa.me/${normalized}?text=${encodeURIComponent(shortMsg)}`;
    return { sent: false, channel: 'whatsapp', waUrl };
  }

  if (method === 'sms') {
    await sendSms(phone, shortMsg);
    return { sent: true, channel: 'sms' };
  }

  if (method === 'email') {
    const safe = (s) => String(s || '').replace(/[<>"&]/g, c => ({ '<':'&lt;','>':'&gt;','"':'&quot;','&':'&amp;' }[c]));
    const itemRows = items.map(i => {
      const lineTotal = (Number(i.unit_price || 0) + Number(i.variant_price || 0)) * i.quantity;
      return `<tr>
        <td style="padding:8px 12px;font-size:14px;color:#334155;">${safe(i.menu_item_name || i.name)}${i.variant ? ` <span style="color:#64748b;font-size:12px">(${safe(i.variant?.name)})</span>` : ''}</td>
        <td style="padding:8px 12px;text-align:center;font-size:14px;color:#334155;">${i.quantity}</td>
        <td style="padding:8px 12px;text-align:right;font-size:14px;color:#334155;font-family:monospace;">${currency}${lineTotal.toFixed(2)}</td>
      </tr>`;
    }).join('');

    const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f5f7fa;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f7fa;padding:40px 16px;">
    <tr><td align="center">
      <table width="520" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:14px;border:1px solid #e2e8f0;overflow:hidden;">
        <tr><td style="background:linear-gradient(135deg,#6366f1,#4f46e5);padding:28px 32px;color:#fff;">
          <div style="font-size:11px;font-weight:600;opacity:.7;text-transform:uppercase;letter-spacing:.1em;">${safe(outletName)}</div>
          <div style="font-size:22px;font-weight:800;margin-top:4px;">Your Digital Bill</div>
          <div style="font-size:13px;opacity:.8;margin-top:2px;">Order #${safe(orderNum)}</div>
        </td></tr>
        <tr><td style="padding:24px 32px;">
          <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">
            <thead><tr style="border-bottom:2px solid #e2e8f0;">
              <th style="padding:8px 12px;text-align:left;font-size:11px;color:#94a3b8;text-transform:uppercase;font-weight:600;">Item</th>
              <th style="padding:8px 12px;text-align:center;font-size:11px;color:#94a3b8;text-transform:uppercase;font-weight:600;">Qty</th>
              <th style="padding:8px 12px;text-align:right;font-size:11px;color:#94a3b8;text-transform:uppercase;font-weight:600;">Amount</th>
            </tr></thead>
            <tbody>${itemRows}</tbody>
            <tfoot><tr style="border-top:2px solid #e2e8f0;">
              <td colspan="2" style="padding:12px 12px;font-size:15px;font-weight:700;color:#0f172a;">Total</td>
              <td style="padding:12px 12px;text-align:right;font-size:18px;font-weight:800;color:#6366f1;font-family:monospace;">${currency}${total.toFixed(2)}</td>
            </tr></tfoot>
          </table>
        </td></tr>
        <tr><td style="padding:16px 32px 28px;text-align:center;font-size:13px;color:#64748b;">
          Thank you for dining with <strong>${safe(outletName)}</strong>!
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;

    const result = await sendMail({
      to: email,
      subject: `Your bill from ${outletName} — Order #${orderNum}`,
      html,
      text: shortMsg,
    });
    return { sent: true, channel: 'email', preview: result.previewUrl };
  }

  throw new Error(`Unknown eBill method: ${method}`);
}

/**
 * punchKOT — Creates an order AND generates KOT in a single DB transaction.
 * Used by POST /orders/punch-kot for maximum POS speed.
 * @returns {{ order: object, kots: object[] }}
 */
async function punchKOT(data, staffId, actor = null) {
  const prisma = getDbClient();

  // ── 1. Fetch outlet & validate ────────────────────────────────────────────
  const outlet = await prisma.outlet.findFirst({
    where: { id: data.outlet_id, is_deleted: false, is_active: true },
    include: { head_office: { select: { country_code: true, region: true, gst_inclusive: true, currency: true } } },
  });
  if (!outlet) throw new NotFoundError('Outlet not found or inactive');
  await eodService.assertBusinessDayOpen(prisma, data.outlet_id);

  // Use the shared resolver (forces AU = GST-inclusive). punchKOT previously had its own
  // inline copy with the gst_inclusive ?? bug, so the PUNCH KOT path billed AU orders
  // GST-on-top even after createOrder/resolveOutletTaxConfig were fixed.
  const outletTaxConfig = resolveOutletTaxConfig(outlet);
  const countryCode = outletTaxConfig.country_code;

  // ── 2. Fetch menu items & compute pricing (parallel with table check) ────
  const [menuItems, todayOrderCount, tableRow, requireTableSetting] = await Promise.all([
    prisma.menuItem.findMany({
      where: { id: { in: data.items.map(i => i.menu_item_id) }, outlet_id: data.outlet_id, is_deleted: false },
      include: { variants: { where: { is_deleted: false } }, addons: { where: { is_deleted: false }, include: { addon_group: true } } },
    }),
    prisma.order.count({ where: { outlet_id: data.outlet_id, created_at: { gte: (() => { const d = new Date(); d.setHours(0,0,0,0); return d; })() } } }),
    data.table_id ? prisma.table.findFirst({ where: { id: data.table_id, outlet_id: data.outlet_id, is_deleted: false } }) : Promise.resolve(null),
    (data.order_type || 'dine_in') === 'dine_in' && !data.table_id
      ? prisma.outletSetting.findFirst({ where: { outlet_id: data.outlet_id, setting_key: 'require_table_for_dine_in' }, select: { setting_value: true } })
      : Promise.resolve(null),
  ]);

  if (data.table_id && !tableRow) throw new NotFoundError('Table not found');
  // Fast-fail check (the authoritative atomic seize happens inside the tx below).
  // A table is "in use" if it's flagged occupied OR has any non-terminal order id
  // attached — both states must clear (i.e. payment + auto-free) before reuse.
  if (tableRow && (tableRow.status === 'occupied' || tableRow.current_order_id)) {
    throw new ConflictError('Table is already occupied. Use "Add items to existing order" or pick another table.');
  }
  // Table mandatory for dine-in when the outlet enables the setting.
  if (requireTableSetting?.setting_value === 'true') {
    throw new BadRequestError('Please select a table before placing a dine-in order.');
  }

  const menuItemMap = new Map(menuItems.map(mi => [mi.id, mi]));
  // Pre-tx order number (used for socket payloads). The authoritative, race-safe
  // daily_sequence is re-allocated atomically inside the transaction below; the
  // count()+1 here is only a provisional value if the tx allocation succeeds.
  let dailySequence = todayOrderCount + 1;
  let orderNumber = generateOrderNumber(outlet.code, dailySequence);

  // Build items + per-item tax via the shared pure pricing engine (identical
  // math to createOrder; replaces the previously copy-pasted inline loops).
  const taxCfg = { ...outletTaxConfig, customer_state: data.delivery_address_state || '' };
  const { orderItemsData, subtotal, tax } = buildOrderItems(data.items, menuItemMap, taxCfg);
  // Cart discount (coupon/manual-capped) — previously ignored here, which
  // silently overcharged guests who had a discount staged in the POS.
  const resolvedDiscount = await resolveNewOrderDiscount(prisma, data, subtotal, actor);
  const discountAmount = resolvedDiscount.amount;
  const {
    cgst: totalCgst, sgst: totalSgst, igst: totalIgst, totalTax, totalAmount, grandTotal, roundOff,
  } = totalsWithDiscount(orderItemsData, subtotal, discountAmount, taxCfg, countryCode, tax);

  // ── 4. Single transaction: create order + items + KOTs ──────────────────
  const stationGroups = {};
  orderItemsData.forEach(oi => {
    const station = oi.kitchen_station || 'KITCHEN';
    if (!stationGroups[station]) stationGroups[station] = [];
    stationGroups[station].push(oi);
  });

  let createdOrder, createdKots;

  await prisma.$transaction(async (tx) => {
    // Atomic per-outlet/day sequence (race-safe — runs inside the tx, replacing
    // the provisional count()+1 computed above). Falls back to count()+1 if the
    // counter table is not yet migrated.
    dailySequence = await nextDailySequence(tx, data.outlet_id);
    orderNumber = generateOrderNumber(outlet.code, dailySequence);

    // Create order
    createdOrder = await tx.order.create({
      data: {
        outlet_id: data.outlet_id,
        order_number: orderNumber,
        order_type: data.order_type || 'dine_in',
        status: 'confirmed', // skip 'created' — go straight to confirmed since KOT is being generated
        table_id: data.table_id || null,
        customer_id: data.customer_id || null,
        staff_id: staffId,
        subtotal,
        covers: Math.max(parseInt(data.covers, 10) || 0, 0),
        discount_amount: discountAmount,
        ...(discountAmount > 0 ? {
          discount_type: resolvedDiscount.type,
          discount_value: resolvedDiscount.value,
          discount_reason: resolvedDiscount.reason,
          coupon_code: resolvedDiscount.couponCode,
          discount_id: resolvedDiscount.discountId,
        } : {}),
        taxable_amount: round2(Math.max(subtotal - discountAmount, 0)),
        cgst: round2(totalCgst),
        sgst: round2(totalSgst),
        igst: round2(totalIgst),
        total_tax: round2(totalTax),
        total_amount: round2(totalAmount),
        round_off: round2(roundOff),
        grand_total: grandTotal,
        source: data.source || 'pos',
        notes: data.notes || null,
        daily_sequence: dailySequence,
      },
    });

    // Create order items + addons
    const createdItems = [];
    for (const oi of orderItemsData) {
      const createdItem = await tx.orderItem.create({
        data: {
          order_id: createdOrder.id,
          menu_item_id: oi.menu_item_id,
          variant_id: oi.variant_id,
          name: oi.name,
          variant_name: oi.variant_name,
          quantity: oi.quantity,
          unit_price: oi.unit_price,
          variant_price: oi.variant_price,
          addons_total: oi.addons_total,
          item_total: oi.item_total,
          gst_rate: oi.gst_rate,
          item_tax: oi.item_tax,
          kitchen_station: oi.kitchen_station,
          notes: oi.notes,
          is_kot_sent: true,
          status: 'sent',
        },
      });
      if (oi.addons.length > 0) {
        await tx.orderItemAddon.createMany({
          data: oi.addons.map(a => ({ ...a, order_item_id: createdItem.id })),
        });
      }
      createdItems.push({ ...oi, id: createdItem.id });
    }

    // Status history
    await tx.orderStatusHistory.create({
      data: { order_id: createdOrder.id, from_status: null, to_status: 'confirmed', changed_by: staffId },
    });

    await persistOrderDiscount(tx, createdOrder, resolvedDiscount, staffId);

    // Atomic table seize — only succeeds if the table is still free at commit
    // time. Mirrors createOrder so two concurrent punches can't quietly merge
    // into one occupied row (which previously let a stale "available" cache
    // re-select an in-use table and silently overwrite current_order_id).
    if (data.table_id) {
      const seized = await tx.table.updateMany({
        where: { id: data.table_id, current_order_id: null, status: { not: 'occupied' } },
        data: { status: 'occupied', current_order_id: createdOrder.id },
      });
      if (seized.count === 0) {
        throw new ConflictError('Table is already occupied. Use "Add items to existing order" or pick another table.');
      }
    }

    // Create KOTs
    createdKots = [];
    for (const [station, items] of Object.entries(stationGroups)) {
      const stationItems = createdItems.filter(ci => (ci.kitchen_station || 'KITCHEN') === station);
      const kotNumber = `KOT-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).substr(2, 3).toUpperCase()}`;
      const kot = await tx.kOT.create({
        data: {
          outlet_id: data.outlet_id,
          order_id: createdOrder.id,
          kot_number: kotNumber,
          station,
          items_count: stationItems.length,
          status: 'pending',
          printed_at: new Date(),
        },
      });
      for (const si of stationItems) {
        await tx.kOTItem.create({ data: { kot_id: kot.id, order_item_id: si.id, quantity: si.quantity } });
        await tx.orderItem.update({ where: { id: si.id }, data: { kot_id: kot.id } });
      }
      createdKots.push({ ...kot, items: stationItems });
    }
  }, {
    // A big ticket writes ~3 rows per item (order-item + KOT-item + kot_id update)
    // sequentially inside this one interactive transaction. Prisma's default 5s
    // ceiling aborts a large order (~30 items ≈ 90 DB round-trips over Render↔DB
    // latency) with a transaction-timeout (P2028) → generic 500 "Internal server
    // error" on PUNCH KOT. Give large tickets room to commit. (maxWait = time to
    // acquire a pool connection; timeout = max time the tx body may run.)
    maxWait: 8000,
    timeout: 20000,
  });

  // ── 5. Emit sockets async — don't block response ─────────────────────────
  setImmediate(() => {
    try {
      const io = getIO();
      if (!io) return;

      // Notify orders namespace (running orders tab)
      io.of('/orders').to(`outlet:${data.outlet_id}`).emit('new_order', {
        id: createdOrder.id,
        order_number: orderNumber,
        order_type: data.order_type || 'dine_in',
        status: 'confirmed',
        grand_total: grandTotal,
        outlet_id: data.outlet_id,
        table_id: data.table_id || null,
      });
      if (data.table_id) {
        io.of('/orders').to(`outlet:${data.outlet_id}`).emit('table_status_change', {
          table_id: data.table_id, status: 'occupied', order_id: createdOrder.id,
        });
      }

      // Notify kitchen namespace (KDS)
      for (const kot of createdKots) {
        const payload = {
          id: kot.id,
          kot_number: kot.kot_number,
          station: kot.station,
          status: 'pending',
          outlet_id: data.outlet_id,
          order_id: createdOrder.id,
          order_number: orderNumber,
          order_type: data.order_type || 'dine_in',
          table_id: data.table_id || null,
          items_count: kot.items.length,
          kot_items: kot.items.map(item => ({
            order_item: { name: item.name, variant_name: item.variant_name, quantity: item.quantity, notes: item.notes, addons: item.addons?.map(a => ({ name: a.name })) || [] },
          })),
        };
        io.of('/kitchen').to(`outlet:${data.outlet_id}`).emit('new_kot', payload);
        io.of('/kitchen').to(`station:${data.outlet_id}:${kot.station}`).emit('new_kot', payload);
      }
    } catch (e) {
      logger.warn('Socket emit failed after punchKOT', { error: e.message });
    }
  });

  logger.info('PunchKOT completed', { orderId: createdOrder.id, orderNumber, kots: createdKots.length });

  return {
    order: {
      id: createdOrder.id, order_number: orderNumber, grand_total: grandTotal, subtotal,
      taxable_amount: round2(Math.max(subtotal - discountAmount, 0)),
      discount_amount: discountAmount,
      cgst: round2(totalCgst), sgst: round2(totalSgst), igst: round2(totalIgst),
      total_tax: round2(totalTax), total_amount: round2(totalAmount), round_off: round2(roundOff),
      status: 'confirmed',
    },
    kots: createdKots.map(k => ({ id: k.id, kot_number: k.kot_number, station: k.station, items_count: k.items.length })),
  };
}

/**
 * Add (or replace) a gratuity/tip on an order's bill.
 *
 * There is no dedicated tip column on the Order model, so the gratuity is folded
 * into the amount the customer owes: it is added on top of the *clean* recomputed
 * grand total. To stay idempotent (re-tipping replaces rather than stacks) and to
 * keep tax/round_off authoritative, the base totals are always recomputed from the
 * surviving order items via the shared recompute helper before the tip is applied.
 *
 * @param {string} orderId - Order UUID
 * @param {number} tipAmount - Gratuity amount (>= 0). 0 clears a prior tip.
 * @param {function} recomputeBase - (tx, orderId, outlet, discount, loyalty) => totals
 *   The controller passes its recomputeOrderWithDiscount helper so the tax engine
 *   and region-aware rounding (computeGrandTotal) remain the single source of truth.
 * @returns {Promise<object>} The updated order row.
 */
async function addTip(orderId, tipAmount, recomputeBase, actor = null) {
  const prisma = getDbClient();

  const tip = round2(Math.max(Number(tipAmount) || 0, 0));

  return prisma.$transaction(async (tx) => {
    const order = await tx.order.findFirst({
      where: { id: orderId, is_deleted: false },
      include: {
        outlet: {
          include: { head_office: { select: { country_code: true, region: true, gst_inclusive: true, currency: true } } },
        },
      },
    });
    if (!order) throw new NotFoundError('Order not found');
    if (actor) await assertOwned(order, actor, { label: 'Order' });

    // A tip only makes sense on a live or just-settled bill — never on a
    // cancelled/voided order.
    const BLOCKED = ['cancelled', 'voided', 'refunded'];
    if (BLOCKED.includes(order.status)) {
      throw new BadRequestError(`Cannot add a tip to a ${order.status} order`);
    }
    await eodService.assertBusinessDayOpen(tx, order.outlet_id);
    await eodService.assertPaidOrderDayOpen(tx, order);

    // Recompute the clean (no-tip) base so tax, round_off and the base grand_total
    // are authoritative and re-applying a tip never stacks.
    const base = await recomputeBase(
      tx,
      orderId,
      order.outlet,
      Number(order.discount_amount) || 0,
      Number(order.loyalty_discount) || 0,
      0, // clean base: new tip replaces, never stacks
    );

    const totalAmount = round2(base.total_amount + tip);
    const grandTotal = round2(base.grand_total + tip);

    const updated = await tx.order.update({
      where: { id: orderId },
      data: {
        cgst: base.cgst,
        sgst: base.sgst,
        igst: base.igst,
        total_tax: base.total_tax,
        round_off: base.round_off,
        total_amount: totalAmount,
        grand_total: grandTotal,
        tip_amount: tip,
      },
    });

    return updated;
  });
}

module.exports = {
  createOrder, getOrderById, listOrders, addItemsToOrder,
  generateKOT, generateBill, processPayment, cancelOrder, voidOrder, updateOrderStatus,
  generateInvoiceNumber, refundOrder, transferTable, mergeOrder, syncOfflineOrders,
  sendEBill, punchKOT, addTip, authorizeManagerPin,
  // Exported for regression tests (discount-preserving totals recompute).
  recalcOrderTotals, resolveNewOrderDiscount, authorizerRoleFromPin,
};
