/**
 * @fileoverview Recipe-based inventory deduction — single shared path for
 * every sales channel (POS dine-in/takeaway/delivery, QR pay-at-table,
 * offline sync, aggregator, Razorpay webhook, due/credit).
 *
 * Exactly-once: each OrderItem gets one InventoryDeduction claim row
 * (order_item_id is UNIQUE). The claim is created inside the caller's
 * transaction before stock moves, so a duplicate sync / webhook replay /
 * double settle either finds the claim already present (skip) or loses the
 * unique-constraint race and its whole transaction rolls back. Items added
 * to an order after a first deduction (e.g. due sale, then more items, then
 * payment) still deduct — only the unclaimed items are processed.
 *
 * Legacy orders deducted before the claim table existed have consumption
 * StockTransactions but no claims; those are treated as fully deducted and
 * never re-deducted.
 *
 * Negative-stock policy (per outlet, OutletSetting key
 * `inventory_negative_stock_policy`):
 *   - 'allow' (DEFAULT): deduct even below zero, return a warning per item
 *     that goes negative and emit the usual low-stock alert. Default is
 *     allow because the food has usually already been served by payment
 *     time; blocking settlement would trap the cashier, while a negative
 *     balance is visible and correctable via stock adjustment/GRN.
 *   - 'block': if any ingredient would go below zero, throw before any
 *     stock moves, rolling back the caller's transaction (e.g. POS payment
 *     is refused). Channels where money was already collected externally
 *     (offline sync, aggregator, gateway webhook) pass
 *     forceAllowNegative so a replay/sync can never wedge on stock.
 *
 * @module modules/inventory/inventory-deduction.service
 */

const { stockQuantity } = require('../../utils/units');
const logger = require('../../config/logger');
const { BadRequestError } = require('../../utils/errors');

const NEGATIVE_STOCK_SETTING_KEY = 'inventory_negative_stock_policy';
const DEFAULT_NEGATIVE_STOCK_POLICY = 'allow';

/**
 * Resolve the outlet's negative-stock policy. Defaults to 'allow'
 * (allow-with-warning) when unset or unreadable.
 * @param {object} tx - Prisma client or transaction
 * @param {string} outletId
 * @returns {Promise<'allow'|'block'>}
 */
async function getNegativeStockPolicy(tx, outletId) {
  try {
    if (!tx.outletSetting || typeof tx.outletSetting.findFirst !== 'function') {
      return DEFAULT_NEGATIVE_STOCK_POLICY;
    }
    const row = await tx.outletSetting.findFirst({
      where: { outlet_id: outletId, setting_key: NEGATIVE_STOCK_SETTING_KEY, is_deleted: false },
      select: { setting_value: true },
    });
    const value = String(row?.setting_value || '').toLowerCase();
    return value === 'block' ? 'block' : 'allow';
  } catch (_) {
    return DEFAULT_NEGATIVE_STOCK_POLICY;
  }
}

function isUniqueViolation(err) {
  return err && (err.code === 'P2002' || /unique constraint/i.test(String(err.message || '')));
}

/**
 * Deduct recipe ingredients for an order inside the caller's transaction.
 * Idempotent per order item (see header). Safe to call on every channel's
 * paid/completed transition, including replays.
 *
 * @param {object} tx - Prisma transaction client
 * @param {string} orderId
 * @param {string} outletId
 * @param {object} [opts]
 * @param {string} [opts.channel='pos'] - pos|qr|offline|aggregator|webhook|due|status
 * @param {boolean} [opts.forceAllowNegative] - money already collected externally
 * @param {string} [opts.performedBy] - user id for the stock ledger
 * @returns {Promise<{deducted:number, already_deducted:boolean, alerts:object[], warnings:object[], policy:string}>}
 */
async function deductInventoryForOrder(tx, orderId, outletId, opts = {}) {
  const channel = opts.channel || 'pos';
  const empty = { deducted: 0, already_deducted: false, alerts: [], warnings: [], policy: DEFAULT_NEGATIVE_STOCK_POLICY };

  if (!tx.order?.findFirst) return empty;
  const order = await tx.order.findFirst({
    where: { id: orderId, is_deleted: false },
    include: {
      order_items: {
        where: { is_deleted: false },
        include: { addons: { where: { is_deleted: false } } },
      },
    },
  });
  if (!order || !order.order_items?.length) return empty;
  const effectiveOutletId = outletId || order.outlet_id;

  // Legacy guard: consumption rows with no claim rows = deducted by the old
  // code path. Never deduct those orders again.
  const claimsDelegate = tx.inventoryDeduction;
  const hasClaims = claimsDelegate && typeof claimsDelegate.findMany === 'function';
  let claimedItemIds = new Set();
  if (hasClaims) {
    const claims = await claimsDelegate.findMany({
      where: { order_id: orderId, status: 'deducted' },
      select: { order_item_id: true },
    });
    claimedItemIds = new Set(claims.map((c) => c.order_item_id));
  }
  if (claimedItemIds.size === 0 && tx.stockTransaction?.findFirst) {
    const legacy = await tx.stockTransaction.findFirst({
      where: {
        reference_type: 'order', reference_id: orderId,
        transaction_type: 'consumption', is_deleted: false,
      },
      select: { id: true },
    });
    if (legacy) return { ...empty, already_deducted: true };
  }

  const pendingItems = order.order_items.filter((i) => !claimedItemIds.has(i.id));
  if (!pendingItems.length) return { ...empty, already_deducted: true };

  // Aggregate ingredient needs across pending items first, so the 'block'
  // policy can refuse before anything moves and each ingredient gets one
  // stock-ledger row per deduction.
  const needs = new Map(); // inventory_item_id -> {qty, item}
  const itemsWithRecipe = [];
  const addRecipeNeeds = (recipe, multiplier) => {
    if (!recipe || !recipe.ingredients?.length || !(multiplier > 0)) return false;
    const yieldQty = Number(recipe.yield_quantity) > 0 ? Number(recipe.yield_quantity) : 1;
    let added = false;
    for (const ingredient of recipe.ingredients) {
      const qty = (stockQuantity(ingredient) / yieldQty) * multiplier;
      if (!(qty > 0)) continue;
      added = true;
      const existing = needs.get(ingredient.inventory_item_id);
      if (existing) existing.qty += qty;
      else needs.set(ingredient.inventory_item_id, { qty, item: ingredient.inventory_item });
    }
    return added;
  };
  const recipeInclude = { ingredients: { include: { inventory_item: true } } };

  for (const orderItem of pendingItems) {
    if (!tx.recipe?.findFirst) continue;
    const itemQty = Number(orderItem.quantity || 0);
    let hasRecipe = false;

    // Base recipe for the menu item.
    if (orderItem.menu_item_id) {
      const recipe = await tx.recipe.findFirst({
        where: { menu_item_id: orderItem.menu_item_id, is_deleted: false },
        include: recipeInclude,
      });
      hasRecipe = addRecipeNeeds(recipe, itemQty) || hasRecipe;
    }

    // Variant recipe (Batch 3A): delta components on top of the base
    // (e.g. Large = extra dough/cheese). Exactly-once via the same
    // per-order-item claim row as the base deduction.
    if (orderItem.variant_id) {
      const variantRecipe = await tx.recipe.findFirst({
        where: { variant_id: orderItem.variant_id, is_deleted: false },
        include: recipeInclude,
      });
      hasRecipe = addRecipeNeeds(variantRecipe, itemQty) || hasRecipe;
    }

    // Addon recipes (Batch 3A): per addon unit, scaled by addon quantity
    // and item quantity.
    for (const addon of orderItem.addons || []) {
      if (!addon.addon_id) continue;
      const addonRecipe = await tx.recipe.findFirst({
        where: { addon_id: addon.addon_id, is_deleted: false },
        include: recipeInclude,
      });
      hasRecipe = addRecipeNeeds(addonRecipe, itemQty * Number(addon.quantity || 1)) || hasRecipe;
    }

    if (hasRecipe) itemsWithRecipe.push(orderItem);
  }

  const policy = opts.forceAllowNegative
    ? 'allow'
    : await getNegativeStockPolicy(tx, effectiveOutletId);

  // Pre-read current stock for the block check + negative warnings.
  const currentByItem = new Map();
  if (tx.inventoryStock?.findFirst) {
    for (const inventoryItemId of needs.keys()) {
      const stock = await tx.inventoryStock.findFirst({
        where: { outlet_id: effectiveOutletId, inventory_item_id: inventoryItemId },
        select: { current_stock: true },
      });
      currentByItem.set(inventoryItemId, Number(stock?.current_stock ?? 0));
    }
  }

  if (policy === 'block') {
    for (const [inventoryItemId, need] of needs) {
      const available = currentByItem.get(inventoryItemId) ?? 0;
      if (available - need.qty < 0) {
        throw new BadRequestError(
          `Insufficient stock for ${need.item?.name || 'ingredient'}: ` +
          `need ${need.qty} ${need.item?.unit || ''}, available ${available}. ` +
          'Receive stock or set the outlet negative-stock policy to allow.'
        );
      }
    }
  }

  // Claim every pending item (even recipe-less ones) so replays are cheap
  // no-ops and later-added items are the only ones ever re-examined.
  if (hasClaims && typeof claimsDelegate.create === 'function') {
    for (const orderItem of pendingItems) {
      try {
        await claimsDelegate.create({
          data: {
            outlet_id: effectiveOutletId,
            order_id: orderId,
            order_item_id: orderItem.id,
            channel,
            status: 'deducted',
          },
        });
      } catch (err) {
        // Concurrent deduction won the claim race — abort this transaction
        // so stock can never move twice. Callers running their own tx may
        // catch and treat as already-deducted.
        if (isUniqueViolation(err)) {
          const conflict = new Error('Inventory already deducted for this order item');
          conflict.code = 'INVENTORY_ALREADY_DEDUCTED';
          throw conflict;
        }
        throw err;
      }
    }
  }

  if (!needs.size) return { ...empty, deducted: 0 };

  const alerts = [];
  const warnings = [];
  let deducted = 0;
  for (const [inventoryItemId, need] of needs) {
    const stock = await tx.inventoryStock.upsert({
      where: {
        outlet_id_inventory_item_id: {
          outlet_id: effectiveOutletId,
          inventory_item_id: inventoryItemId,
        },
      },
      create: {
        outlet_id: effectiveOutletId,
        inventory_item_id: inventoryItemId,
        current_stock: -need.qty,
      },
      update: { current_stock: { decrement: need.qty } },
    });

    await tx.stockTransaction.create({
      data: {
        outlet_id: effectiveOutletId,
        inventory_item_id: inventoryItemId,
        transaction_type: 'consumption',
        quantity: -need.qty,
        reference_type: 'order',
        reference_id: orderId,
        reason: `Recipe deduction (${channel})`,
        performed_by: opts.performedBy || null,
      },
    });
    deducted++;

    const newStock = Number(stock.current_stock);
    const minThreshold = Number(need.item?.min_threshold ?? 0);
    if (newStock < 0) {
      warnings.push({
        inventory_item_id: inventoryItemId,
        item_name: need.item?.name,
        current_stock: newStock,
        required: need.qty,
        unit: need.item?.unit,
        negative: true,
      });
    }
    if (newStock <= minThreshold) {
      alerts.push({
        item_name: need.item?.name,
        current_stock: newStock,
        min_threshold: minThreshold,
        unit: need.item?.unit,
      });
    }
  }

  if (warnings.length) {
    logger.warn('Inventory deducted below zero (allow-with-warning policy)', {
      orderId, channel, warnings: warnings.map((w) => w.item_name),
    });
  }
  return { deducted, already_deducted: false, alerts, warnings, policy };
}

/**
 * Deduct in a fresh transaction (webhook / replay healing paths where the
 * caller has no open transaction). A claim race is reported as
 * already-deducted instead of throwing.
 */
async function ensureInventoryDeducted(prisma, orderId, outletId, opts = {}) {
  try {
    return await prisma.$transaction(
      (tx) => deductInventoryForOrder(tx, orderId, outletId, opts),
      { maxWait: 8000, timeout: 20000 }
    );
  } catch (err) {
    if (err.code === 'INVENTORY_ALREADY_DEDUCTED') {
      return { deducted: 0, already_deducted: true, alerts: [], warnings: [], policy: DEFAULT_NEGATIVE_STOCK_POLICY };
    }
    throw err;
  }
}

/**
 * Reverse a previous deduction (cancel / void / full refund / aggregator
 * reject). Exactly-once: the claim rows flip deducted→reversed with a
 * conditional updateMany, so only the winner restocks; legacy orders
 * without claims flip their consumption rows is_deleted false→true the
 * same way. Partial refunds do not restock (the food was consumed and the
 * refunded items are not identified) — callers invoke this only for
 * full-order reversals.
 *
 * @param {object} prisma - Prisma client (opens its own transaction)
 * @param {string} orderId
 * @param {object} [opts]
 * @param {string} [opts.reason]
 * @param {string} [opts.performedBy]
 * @returns {Promise<{restocked:number}>}
 */
async function reverseInventoryForOrder(prisma, orderId, opts = {}) {
  const reason = opts.reason || 'Order reversed — restocked';
  return prisma.$transaction(async (tx) => {
    const consumption = await tx.stockTransaction.findMany({
      where: {
        reference_id: orderId, reference_type: 'order',
        transaction_type: 'consumption', is_deleted: false,
      },
      include: { inventory_item: { select: { unit: true } } },
    });

    // Claim flip first: if claims exist and none are still 'deducted',
    // another reversal already won.
    if (tx.inventoryDeduction?.updateMany) {
      const flipped = await tx.inventoryDeduction.updateMany({
        where: { order_id: orderId, status: 'deducted' },
        data: { status: 'reversed', reversed_at: new Date(), reversal_reason: reason },
      });
      if (flipped.count === 0 && consumption.length === 0) return { restocked: 0 };
      if (flipped.count === 0) {
        // Claims already reversed but consumption rows remain visible —
        // a previous reversal restocked them; do not restock twice.
        const anyClaim = tx.inventoryDeduction.findFirst
          ? await tx.inventoryDeduction.findFirst({ where: { order_id: orderId }, select: { id: true } })
          : null;
        if (anyClaim) return { restocked: 0 };
        // No claims at all: legacy order, fall through to row-flip guard.
      }
    }

    if (!consumption.length) return { restocked: 0 };

    // Legacy exactly-once guard: only the transaction that flips the
    // consumption rows to is_deleted restocks them.
    const rowFlip = await tx.stockTransaction.updateMany({
      where: {
        reference_id: orderId, reference_type: 'order',
        transaction_type: 'consumption', is_deleted: false,
      },
      data: { is_deleted: true },
    });
    if (rowFlip.count === 0) return { restocked: 0 };

    for (const row of consumption) {
      const qty = Math.abs(Number(row.quantity));
      await tx.inventoryStock.upsert({
        where: {
          outlet_id_inventory_item_id: {
            outlet_id: row.outlet_id,
            inventory_item_id: row.inventory_item_id,
          },
        },
        create: { outlet_id: row.outlet_id, inventory_item_id: row.inventory_item_id, current_stock: qty },
        update: { current_stock: { increment: qty } },
      });
      await tx.stockTransaction.create({
        data: {
          outlet_id: row.outlet_id,
          inventory_item_id: row.inventory_item_id,
          transaction_type: 'restock',
          quantity: qty,
          reference_type: 'order_cancel',
          reference_id: orderId,
          reason: `${reason} (${qty} ${row.inventory_item?.unit || ''})`.trim(),
          performed_by: opts.performedBy || null,
        },
      });
    }
    logger.info('Inventory deduction reversed', { orderId, restocked: consumption.length });
    return { restocked: consumption.length };
  }, { maxWait: 8000, timeout: 20000 });
}

module.exports = {
  deductInventoryForOrder,
  ensureInventoryDeducted,
  reverseInventoryForOrder,
  getNegativeStockPolicy,
  NEGATIVE_STOCK_SETTING_KEY,
  DEFAULT_NEGATIVE_STOCK_POLICY,
};
