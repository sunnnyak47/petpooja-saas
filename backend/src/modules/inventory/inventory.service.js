/**
 * @fileoverview Inventory service — stock management, recipes, suppliers, POs.
 * @module modules/inventory/inventory.service
 */

const { stockQuantity, unitsMatch } = require('../../utils/units');
const { getDbClient } = require('../../config/database');
const { getIO } = require('../../socket/index');
const logger = require('../../config/logger');
const { NotFoundError, BadRequestError } = require('../../utils/errors');
const { parsePagination } = require('../../utils/helpers');
const { assertOwned } = require('../../utils/tenant-scope');

/**
 * Gets inventory item definitions (raw materials).
 * @param {string} outletId - Outlet UUID
 * @param {object} [query] - Filters (category, search, is_active)
 * @returns {Promise<{items: object[], total: number}>}
 */
async function listInventoryItems(outletId, query = {}) {
  const prisma = getDbClient();
  const { page, limit, offset } = parsePagination(query);
  const where = { outlet_id: outletId, is_deleted: false };
  if (query.category) where.category = query.category;
  if (query.search) where.name = { contains: query.search, mode: 'insensitive' };
  if (query.is_active !== undefined) where.is_active = query.is_active === 'true';

  const [items, total] = await Promise.all([
    prisma.inventoryItem.findMany({
      where, skip: offset, take: limit,
      orderBy: { name: 'asc' },
    }),
    prisma.inventoryItem.count({ where }),
  ]);

  return { items, total, page, limit };
}

/**
 * Creates a new inventory item definition.
 * @param {string} outletId - Outlet UUID
 * @param {object} data - Item data
 * @returns {Promise<object>}
 */
async function createInventoryItem(outletId, data) {
  const prisma = getDbClient();
  const opening = Number(data.opening_stock ?? data.current_stock ?? 0);
  if (!Number.isFinite(opening) || opening < 0) throw new BadRequestError('Opening stock cannot be negative');
  const item = await prisma.inventoryItem.create({
    data: {
      outlet_id: outletId,
      name: data.name,
      sku: data.sku || null,
      category: data.category,
      unit: data.unit,
      cost_per_unit: Number(data.cost_per_unit) || 0,
      min_threshold: Number(data.min_threshold) || 0,
      max_threshold: Number(data.max_threshold) || 0,
      auto_order_enabled: data.auto_order_enabled ?? false,
      reorder_qty: data.reorder_qty ? Number(data.reorder_qty) : null,
      preferred_supplier_id: data.preferred_supplier_id || null,
      is_active: data.is_active ?? true,
    },
  });
  if (opening > 0) {
    await prisma.inventoryStock.create({
      data: { outlet_id: outletId, inventory_item_id: item.id, current_stock: opening },
    });
    await prisma.stockTransaction.create({
      data: { outlet_id: outletId, inventory_item_id: item.id, transaction_type: 'adjustment', quantity: opening, reason: 'Opening stock' },
    });
  }
  return item;
}

/**
 * Updates an inventory item.
 * @param {string} id - Item UUID
 * @param {object} data - Updated data
 * @param {string} outletId - Outlet UUID (ownership check)
 * @returns {Promise<object>}
 */
async function updateInventoryItem(id, data, outletId) {
  const prisma = getDbClient();
  // Verify item belongs to the requesting outlet before updating
  const existing = await prisma.inventoryItem.findFirst({
    where: { id, outlet_id: outletId, is_deleted: false },
  });
  if (!existing) throw new NotFoundError('Inventory item not found');

  const updateData = {
    name: data.name,
    category: data.category,
    unit: data.unit,
    cost_per_unit: data.cost_per_unit !== undefined ? Number(data.cost_per_unit) : undefined,
    min_threshold: data.min_threshold !== undefined ? Number(data.min_threshold) : undefined,
    max_threshold: data.max_threshold !== undefined ? Number(data.max_threshold) : undefined,
    is_active: data.is_active,
    auto_order_enabled: data.auto_order_enabled,
    reorder_qty: data.reorder_qty !== undefined ? Number(data.reorder_qty) : undefined,
    preferred_supplier_id: data.preferred_supplier_id !== undefined ? (data.preferred_supplier_id || null) : undefined,
  };
  // Remove undefined keys
  Object.keys(updateData).forEach(k => updateData[k] === undefined && delete updateData[k]);
  return await prisma.inventoryItem.update({ where: { id }, data: updateData });
}

/**
 * Soft deletes an inventory item.
 * @param {string} id - Item UUID
 * @param {string} outletId - Outlet UUID (ownership check)
 * @returns {Promise<object>}
 */
async function deleteInventoryItem(id, outletId) {
  const prisma = getDbClient();
  // Verify item belongs to the requesting outlet before deleting
  const existing = await prisma.inventoryItem.findFirst({
    where: { id, outlet_id: outletId, is_deleted: false },
  });
  if (!existing) throw new NotFoundError('Inventory item not found');

  return await prisma.inventoryItem.update({
    where: { id },
    data: { is_deleted: true },
  });
}

/**
 * Gets current stock levels for an outlet.
 * @param {string} outletId - Outlet UUID
 * @param {object} [query] - Filters (category, search, low_stock)
 * @returns {Promise<{items: object[], total: number}>}
 */
async function getStock(outletId, query = {}) {
  const prisma = getDbClient();
  try {
    const { page, limit, offset } = parsePagination(query);
    const itemWhere = { outlet_id: outletId, is_deleted: false, is_active: true };
    if (query.category) itemWhere.category = query.category;
    if (query.search) itemWhere.name = { contains: query.search, mode: 'insensitive' };

    // Fetch full matching set first: low_stock/status filtering and
    // quantity sorting must happen before pagination, otherwise low items
    // beyond page 1 vanish and total describes the unfiltered set.
    const items = await prisma.inventoryItem.findMany({
      where: itemWhere,
      include: {
        stock: { where: { outlet_id: outletId, is_deleted: false } },
      },
      orderBy: { name: 'asc' },
    });

    const enriched = items.map((item) => {
      const stockRecord = item.stock[0];
      const currentStock = stockRecord ? Number(stockRecord.current_stock) : 0;
      const minThreshold = Number(item.min_threshold);
      let stockStatus = 'OK';
      if (currentStock <= 0) stockStatus = 'OUT';
      else if (currentStock <= minThreshold) stockStatus = 'CRITICAL';
      else if (currentStock <= minThreshold * 1.5) stockStatus = 'LOW';

      return { ...item, current_stock: currentStock, stock_status: stockStatus };
    });

    let filtered = enriched;
    if (query.low_stock === 'true' || query.low_stock === true) {
      filtered = filtered.filter((i) => ['LOW', 'CRITICAL', 'OUT'].includes(i.stock_status));
    }
    if (query.status) filtered = filtered.filter((i) => i.stock_status === String(query.status).toUpperCase());
    const sort = String(query.sort || 'name');
    if (sort === 'quantity_asc') filtered.sort((a,b)=>a.current_stock-b.current_stock);
    else if (sort === 'quantity_desc') filtered.sort((a,b)=>b.current_stock-a.current_stock);
    else if (sort === 'value_desc') filtered.sort((a,b)=>b.current_stock*Number(b.cost_per_unit||0)-a.current_stock*Number(a.cost_per_unit||0));
    else if (sort === 'name_desc') filtered.sort((a,b)=>String(b.name).localeCompare(String(a.name)));
    return { items: filtered.slice(offset, offset + limit), total: filtered.length, page, limit };
  } catch (error) {
    logger.error('Get stock failed', { error: error.message });
    throw error;
  }
}

/**
 * Manually adjusts stock for an inventory item.
 * @param {string} outletId - Outlet UUID
 * @param {string} itemId - Inventory item UUID
 * @param {number} quantity - Adjustment quantity (positive=add, negative=deduct)
 * @param {string} reason - Reason for adjustment
 * @param {string} userId - User performing adjustment
 * @returns {Promise<object>} Updated stock record
 */
async function adjustStock(outletId, itemId, quantity, reason, userId) {
  const prisma = getDbClient();
  const item = await prisma.inventoryItem.findFirst({
    where: { id: itemId, outlet_id: outletId, is_deleted: false },
  });
  if (!item) throw new NotFoundError('Inventory item not found');

  const result = await prisma.$transaction(async (tx) => {
    const existingStock = await tx.inventoryStock.findFirst({
      where: { outlet_id: outletId, inventory_item_id: itemId, is_deleted: false },
    });
    const currentQty = existingStock ? Number(existingStock.current_stock) : 0;
    if (currentQty + Number(quantity) < 0) {
      throw new BadRequestError(`Adjustment would make stock negative (${currentQty} ${Number(quantity)>=0?'+':''}${Number(quantity)} = ${currentQty+Number(quantity)}). Adjust to zero or receive stock first.`);
    }
    const stock = await tx.inventoryStock.upsert({
      where: { outlet_id_inventory_item_id: { outlet_id: outletId, inventory_item_id: itemId } },
      create: { outlet_id: outletId, inventory_item_id: itemId, current_stock: quantity, last_updated_by: userId },
      update: { current_stock: { increment: quantity }, last_updated_by: userId },
    });

    await tx.stockTransaction.create({
      data: {
        outlet_id: outletId, inventory_item_id: itemId,
        transaction_type: 'adjustment', quantity, reason,
        performed_by: userId,
      },
    });

    return stock;
  });

  const newStock = Number(result.current_stock);
  if (newStock <= Number(item.min_threshold) && newStock > 0) {
    const io = getIO();
    if (io) {
      io.of('/orders').to(`outlet:${outletId}`).emit('low_stock_alert', {
        item_name: item.name, current_stock: newStock, min_threshold: Number(item.min_threshold),
      });
    }
  }

  logger.info('Stock adjusted', { itemId, quantity, reason, newStock });
  return result;
}

/**
 * Auto-deducts inventory based on recipe when an order is paid.
 * Delegates to the shared exactly-once deduction service — calling this
 * twice (or after POS/QR/offline already deducted) is a no-op.
 * @param {string} orderId - Order UUID
 * @param {object} [opts] - {channel, forceAllowNegative, performedBy}
 * @returns {Promise<{deducted: number, alerts: object[], warnings: object[]}>}
 */
async function deductByRecipe(orderId, opts = {}) {
  const prisma = getDbClient();
  const order = await prisma.order.findFirst({
    where: { id: orderId, is_deleted: false },
    select: { id: true, outlet_id: true },
  });
  if (!order) throw new NotFoundError('Order not found');
  const { ensureInventoryDeducted } = require('./inventory-deduction.service');
  const result = await ensureInventoryDeducted(prisma, orderId, order.outlet_id, {
    channel: opts.channel || 'pos',
    forceAllowNegative: opts.forceAllowNegative,
    performedBy: opts.performedBy,
  });
  if (result.alerts?.length > 0) {
    const io = getIO();
    if (io) {
      for (const alert of result.alerts) {
        io.of('/orders').to(`outlet:${order.outlet_id}`).emit('low_stock_alert', alert);
      }
    }
  }
  return result;
}

/**
 * Records wastage for an inventory item.
 * @param {string} outletId - Outlet UUID
 * @param {Array<{item_id: string, quantity: number, reason: string}>} items - Wasted items
 * @param {string} userId - User logging wastage
 * @returns {Promise<{logged: number}>}
 */
async function recordWastage(outletId, items, userId) {
  const prisma = getDbClient();
  try {
    let logged = 0;
    await prisma.$transaction(async (tx) => {
      for (const item of items) {
        const owned = await tx.inventoryItem.findFirst({
          where: { id: item.item_id, outlet_id: outletId, is_deleted: false },
          select: { id: true, name: true },
        });
        if (!owned) throw new NotFoundError('Inventory item not found for this outlet');
        if (!(Number(item.quantity) > 0)) throw new BadRequestError('Wastage quantity must be positive');
        const stockRow = await tx.inventoryStock.findFirst({
          where: { outlet_id: outletId, inventory_item_id: item.item_id, is_deleted: false },
        });
        const onHand = stockRow ? Number(stockRow.current_stock) : 0;
        if (Number(item.quantity) > onHand) {
          throw new BadRequestError(`Wastage (${item.quantity}) exceeds stock on hand (${onHand}) for ${owned.name}`);
        }
        await tx.wastageLog.create({
          data: {
            outlet_id: outletId, inventory_item_id: item.item_id,
            quantity: item.quantity, reason: item.reason, logged_by: userId,
          },
        });
        await tx.inventoryStock.upsert({
          where: { outlet_id_inventory_item_id: { outlet_id: outletId, inventory_item_id: item.item_id } },
          create: { outlet_id: outletId, inventory_item_id: item.item_id, current_stock: -item.quantity, last_updated_by: userId },
          update: { current_stock: { decrement: item.quantity } },
        });
        await tx.stockTransaction.create({
          data: {
            outlet_id: outletId, inventory_item_id: item.item_id,
            transaction_type: 'wastage', quantity: -item.quantity, reason: item.reason,
            performed_by: userId,
          },
        });
        logged++;
      }
    });
    return { logged };
  } catch (error) {
    logger.error('Record wastage failed', { error: error.message });
    throw error;
  }
}

/**
 * Creates a recipe for a menu item with ingredients.
 * @param {string} menuItemId - Menu item UUID
 * @param {object} data - Recipe data with ingredients array
 * @returns {Promise<object>} Created recipe
 */
async function createRecipe(menuItemId, data, actor = null) {
  const prisma = getDbClient();
  try {
    const parent = await prisma.menuItem.findFirst({
      where: { id: menuItemId, is_deleted: false }, select: { outlet_id: true },
    });
    if (!parent) throw new NotFoundError('Menu item not found');
    if (actor) await assertOwned(parent, actor, { label: 'Menu item' });
    await assertIngredientsInOutlet(prisma, data.ingredients, parent.outlet_id);
    // Upsert like variant/addon recipes: re-saving replaces ingredients
    // instead of a unique-violation 409 with no edit path.
    return await upsertScopedRecipe(prisma, 'menu_item_id', menuItemId, data);
  } catch (error) {
    logger.error('Create recipe failed', { error: error.message });
    throw error;
  }
}

/**
 * Ingredients must be inventory items of the same outlet as the parent
 * menu item — otherwise a recipe could deduct (or reference) another
 * tenant's stock. Unknown/foreign ingredient id -> 404-style error.
 */
async function assertIngredientsInOutlet(prisma, ingredients, outletId) {
  const ids = [...new Set((ingredients || []).map((i) => i.inventory_item_id))];
  if (!ids.length) throw new BadRequestError('At least one ingredient is required');
  const found = await prisma.inventoryItem.findMany({
    where: { id: { in: ids }, outlet_id: outletId, is_deleted: false },
    select: { id: true, name: true, unit: true },
  });
  if (found.length !== ids.length) {
    throw new NotFoundError('One or more ingredients were not found in this outlet');
  }
  for (const ing of ingredients) {
    const item = found.find((f) => f.id === ing.inventory_item_id);
    if (item && !unitsMatch(ing.unit, item.unit)) {
      throw new BadRequestError(`${item.name} is stocked in ${item.unit}, so its recipe amount cannot be in ${ing.unit}`);
    }
  }
}

/**
 * Create-or-replace a variant/addon recipe (Batch 4A UI wiring): saving
 * from the UI replaces the ingredient list atomically instead of hitting
 * the unique variant_id/addon_id constraint. Exactly one recipe per
 * variant/addon is preserved.
 */
async function upsertScopedRecipe(prisma, scopeField, scopeId, data) {
  const ingredientRows = data.ingredients.map((ing) => ({
    inventory_item_id: ing.inventory_item_id,
    quantity: ing.quantity,
    unit: ing.unit,
  }));
  const run = async (tx) => {
    const existing = await tx.recipe.findFirst({
      where: { [scopeField]: scopeId, is_deleted: false },
      select: { id: true },
    });
    if (existing) {
      await tx.recipeIngredient.deleteMany({ where: { recipe_id: existing.id } });
      return tx.recipe.update({
        where: { id: existing.id },
        data: {
          name: data.name,
          yield_quantity: data.yield_quantity || 1,
          yield_unit: data.yield_unit || 'pcs',
          instructions: data.instructions,
          ingredients: { create: ingredientRows },
        },
        include: { ingredients: { include: { inventory_item: true } } },
      });
    }
    return tx.recipe.create({
      data: {
        [scopeField]: scopeId,
        name: data.name,
        yield_quantity: data.yield_quantity || 1,
        yield_unit: data.yield_unit || 'pcs',
        instructions: data.instructions,
        ingredients: { create: ingredientRows },
      },
      include: { ingredients: { include: { inventory_item: true } } },
    });
  };
  return typeof prisma.$transaction === 'function' ? prisma.$transaction(run) : run(prisma);
}

/**
 * Creates/replaces a variant delta recipe (Batch 3A): extra ingredients
 * deducted on top of the base recipe when that variant is ordered.
 * NOTE delta semantics: quantities are the EXTRA amount for this variant,
 * not the variant's total recipe (Sunny to confirm before data entry).
 */
async function createVariantRecipe(variantId, data, actor = null) {
  const prisma = getDbClient();
  const variant = await prisma.itemVariant.findFirst({
    where: { id: variantId, is_deleted: false },
    include: { menu_item: { select: { outlet_id: true } } },
  });
  if (actor) await assertOwned(variant, actor, { label: 'Variant' });
  if (!variant) throw new NotFoundError('Variant not found');
  await assertIngredientsInOutlet(prisma, data.ingredients, variant.menu_item.outlet_id);
  return upsertScopedRecipe(prisma, 'variant_id', variantId, data);
}

/**
 * Creates/replaces an addon recipe (Batch 3A): ingredients deducted per
 * addon unit ordered.
 */
async function createAddonRecipe(addonId, data, actor = null) {
  const prisma = getDbClient();
  const addon = await prisma.itemAddon.findFirst({
    where: { id: addonId, is_deleted: false },
    include: { menu_item: { select: { outlet_id: true } } },
  });
  if (actor) await assertOwned(addon, actor, { label: 'Addon' });
  if (!addon) throw new NotFoundError('Addon not found');
  await assertIngredientsInOutlet(prisma, data.ingredients, addon.menu_item.outlet_id);
  return upsertScopedRecipe(prisma, 'addon_id', addonId, data);
}

/**
 * Gets recipe cost for a menu item.
 * @param {string} menuItemId - Menu item UUID
 * @returns {Promise<{recipe_cost: number, ingredients: object[]}>}
 */
async function getRecipeCost(menuItemId, actor = null) {
  const prisma = getDbClient();
  try {
    const recipe = await prisma.recipe.findFirst({
      where: { menu_item_id: menuItemId, is_deleted: false },
      include: {
        ingredients: { include: { inventory_item: true } },
        menu_item: { select: { outlet_id: true } },
      },
    });
    if (!recipe) throw new NotFoundError('Recipe not found for this item');
    await assertOwned(recipe, actor, { label: 'Recipe' });

    let totalCost = 0;
    const ingredientCosts = recipe.ingredients.map((ing) => {
      const cost = stockQuantity(ing) * Number(ing.inventory_item.cost_per_unit);
      totalCost += cost;
      return { name: ing.inventory_item.name, quantity: Number(ing.quantity), unit: ing.unit, unit_cost: Number(ing.inventory_item.cost_per_unit), line_cost: cost };
    });

    return { recipe_cost: Math.round(totalCost * 100) / 100, ingredients: ingredientCosts };
  } catch (error) {
    if (error instanceof NotFoundError) throw error;
    throw error;
  }
}

/**
 * Gets items with low stock status.
 */
async function getLowStock(outletId) {
  const result = await getStock(outletId, { low_stock: 'true' });
  return result.items || [];
}

/**
 * Gets historical wastage logs.
 */
async function getWastageLogs(outletId, query = {}) {
  const prisma = getDbClient();
  const { offset, limit } = parsePagination(query);
  const where = { outlet_id: outletId, is_deleted: false };
  if (query.item_id) where.inventory_item_id = query.item_id;
  if (query.search) where.reason = { contains: query.search, mode: 'insensitive' };
  return await prisma.wastageLog.findMany({
    where,
    include: { inventory_item: true },
    orderBy: { created_at: 'desc' },
    skip: offset, take: limit
  });
}

/**
 * Gets consumption summary.
 */
async function getConsumptionReport(outletId, from, to) {
  const prisma = getDbClient();
  const { getDateRange, safeTz, dayKeyInTz } = require('../reports/report-helpers');
  let tz = safeTz(null);
  try {
    const outlet = await prisma.outlet.findUnique({ where: { id: outletId }, select: { timezone: true } });
    tz = safeTz(outlet?.timezone);
  } catch (_) {}
  const toKey = to || dayKeyInTz(new Date(), tz);
  const fromKey = from || dayKeyInTz(new Date(Date.now() - 6*86400000), tz);
  const range = getDateRange(fromKey, toKey, tz);

  const txns = await prisma.stockTransaction.groupBy({
    by: ['inventory_item_id'],
    where: {
      outlet_id: outletId,
      transaction_type: 'consumption',
      is_deleted: false,
      created_at: { gte: range.start, lt: range.end }
    },
    _sum: { quantity: true }
  });

  const items = await prisma.inventoryItem.findMany({
    where: { id: { in: txns.map(t => t.inventory_item_id) } },
    select: { id: true, name: true, unit: true }
  });

  return txns.map(t => ({
    name: items.find(i => i.id === t.inventory_item_id)?.name || 'Unknown',
    quantity: Math.abs(Number(t._sum.quantity || 0)),
    unit: items.find(i => i.id === t.inventory_item_id)?.unit
  })).sort((a,b)=>b.quantity - a.quantity).slice(0, 50);
}

/**
 * Allocate the next auto-PO sequence number for an outlet atomically.
 *
 * Reuses the OutletDailyCounter table — the same atomic increment pattern used
 * by order/invoice numbering (see nextDailySequence in order.service.js). A
 * per-outlet row keyed on a stable 'po-auto' day-slot is upserted with an
 * atomic `seq` increment, so concurrent auto-order runs each get a distinct
 * number instead of colliding on count()+1. Falls back to count()+1 if the
 * counter table is unavailable (pre-migration safety); the P2002 retry in the
 * caller still guards against the rare collision there.
 *
 * @param {object} prisma - Prisma client
 * @param {string} outletId - Outlet UUID
 * @returns {Promise<number>} Next PO sequence (>= 1)
 */
async function nextAutoPoSequence(prisma, outletId) {
  try {
    const counter = await prisma.outletDailyCounter.upsert({
      where: { outlet_id_day: { outlet_id: outletId, day: 'po-auto' } },
      create: { outlet_id: outletId, day: 'po-auto', seq: 1 },
      update: { seq: { increment: 1 } },
    });
    return counter.seq;
  } catch (err) {
    logger.warn('OutletDailyCounter unavailable for auto-PO — falling back to count()+1', { error: err.message });
    const count = await prisma.purchaseOrder.count({ where: { outlet_id: outletId } });
    return count + 1;
  }
}

/**
 * Check all items with auto_order_enabled=true, create POs for those below threshold.
 * Called: after order completion, and on manual trigger from UI.
 * @param {string} outletId
 * @returns {Promise<{checked: number, orders_created: number, pos: object[]}>}
 */
async function checkAndAutoOrder(outletId) {
  const prisma = getDbClient();
  const items = await prisma.inventoryItem.findMany({
    where: { outlet_id: outletId, auto_order_enabled: true, is_deleted: false, is_active: true },
    include: {
      stock: { where: { outlet_id: outletId } },
      preferred_supplier: true,
    },
  });

  const posCreated = [];

  for (const item of items) {
    const currentStock = Number(item.stock?.[0]?.current_stock ?? 0);
    const threshold    = Number(item.min_threshold);
    const reorderQty   = Number(item.reorder_qty ?? threshold * 2);

    if (currentStock <= threshold && item.preferred_supplier_id) {
      // Check if a draft PO for this item+supplier already exists today
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      const existing = await prisma.purchaseOrder.findFirst({
        where: {
          outlet_id: outletId,
          supplier_id: item.preferred_supplier_id,
          status: 'draft',
          created_at: { gte: today },
          po_items: { some: { inventory_item_id: item.id } },
        },
      });
      if (existing) continue; // already ordered today

      // Allocate the PO number via an atomic per-outlet daily sequence
      // (same OutletDailyCounter pattern as invoice/order numbering) so
      // concurrent auto-order runs never collide on the unique po_number.
      // Retry on P2002 in case two runs race the same allocated number.
      let po = null;
      const lineCost = reorderQty * Number(item.cost_per_unit);
      for (let attempt = 0; attempt < 5 && !po; attempt++) {
        const seq = await nextAutoPoSequence(prisma, outletId);
        const poNumber = `PO-AUTO-${String(seq).padStart(5, '0')}`;
        try {
          po = await prisma.purchaseOrder.create({
            data: {
              outlet_id: outletId,
              supplier_id: item.preferred_supplier_id,
              po_number: poNumber,
              status: 'draft',
              total_amount: lineCost,
              grand_total: lineCost,
              notes: `Auto-generated: ${item.name} stock (${currentStock} ${item.unit}) fell below threshold (${threshold} ${item.unit})`,
              po_items: {
                create: [{
                  inventory_item_id: item.id,
                  item_name: item.name,
                  unit: item.unit,
                  ordered_quantity: reorderQty,
                  unit_cost: Number(item.cost_per_unit),
                  total_cost: lineCost,
                }],
              },
            },
            include: { supplier: true, po_items: true },
          });
        } catch (err) {
          // Unique constraint collision on po_number — re-allocate and retry.
          if (err?.code === 'P2002' && attempt < 4) continue;
          throw err;
        }
      }
      if (!po) continue;
      const poNumber = po.po_number;

      posCreated.push(po);
      logger.info(`Auto-order PO created: ${poNumber} for ${item.name}`);

      // Emit real-time alert
      try {
        getIO().to(`outlet_${outletId}`).emit('auto_order_created', {
          item_name: item.name,
          current_stock: currentStock,
          threshold,
          po_number: poNumber,
          supplier: item.preferred_supplier?.name,
        });
      } catch {}
    }
  }

  return { checked: items.length, orders_created: posCreated.length, pos: posCreated };
}

/**
 * Restock raw materials when an order is cancelled/voided/refunded
 * (reverse the recipe deduction exactly once — see
 * inventory-deduction.service.reverseInventoryForOrder).
 * @param {string} orderId
 * @param {object} [opts] - {reason, performedBy}
 * @returns {Promise<{restocked: number}>}
 */
async function restockFromCancelledOrder(orderId, opts = {}) {
  const prisma = getDbClient();
  const { reverseInventoryForOrder } = require('./inventory-deduction.service');
  return reverseInventoryForOrder(prisma, orderId, {
    reason: opts.reason || 'Order cancelled — restocked',
    performedBy: opts.performedBy,
  });
}

// NOTE: Supplier CRUD lives exclusively in modules/inventory/procurement.service.js
// (the canonical owner, mounted at /api/suppliers). The duplicate listSuppliers/
// createSupplier that previously lived here were removed to eliminate two divergent
// live endpoints.

/**
 * Lists recent stock transactions for a single inventory item.
 * @param {string} outletId - Outlet UUID (scope)
 * @param {string} itemId - Inventory item UUID
 * @param {number} [limit=15] - Max rows to return (capped at 50)
 * @returns {Promise<object[]>} Transactions, newest first
 */
async function listItemTransactions(outletId, itemId, limit = 15) {
  const prisma = getDbClient();
  const take = Math.min(Math.max(parseInt(limit, 10) || 15, 1), 50);
  return await prisma.stockTransaction.findMany({
    where: { outlet_id: outletId, inventory_item_id: itemId, is_deleted: false },
    orderBy: { created_at: 'desc' },
    take,
  });
}


/** Bulk import inventory items from rows/CSV. Existing name = update metadata. */
async function importInventoryItems(outletId, rows) {
  const prisma = getDbClient();
  if (!Array.isArray(rows) || !rows.length) throw new BadRequestError('Provide rows[] or csv with at least one item');
  if (rows.length > 1000) throw new BadRequestError('Import is limited to 1000 rows at a time');
  let created = 0, updated = 0;
  const errors = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] || {};
    try {
      const name = String(r.name || r.item_name || '').trim();
      if (!name) throw new Error('name is required');
      const data = {
        name, sku: r.sku || null, category: r.category || null,
        unit: r.unit || 'kg',
        cost_per_unit: Number(r.cost_per_unit ?? r.rate ?? r.cost ?? 0) || 0,
        min_threshold: Number(r.min_threshold ?? r.min_stock ?? 0) || 0,
        max_threshold: Number(r.max_threshold ?? 0) || 0,
        opening_stock: Number(r.opening_stock ?? r.current_stock ?? r.stock ?? 0) || 0,
      };
      if (data.cost_per_unit < 0 || data.opening_stock < 0) throw new Error('cost/stock cannot be negative');
      const existing = await prisma.inventoryItem.findFirst({
        where: { outlet_id: outletId, is_deleted: false, name: { equals: name, mode: 'insensitive' } },
      });
      if (existing) {
        await updateInventoryItem(existing.id, data, outletId);
        updated++;
      } else {
        await createInventoryItem(outletId, data);
        created++;
      }
    } catch (e) { errors.push({ row: i + 1, error: e.message }); }
  }
  return { created, updated, skipped: errors.length, errors, total: rows.length };
}

/** Duplicate an inventory item definition (no stock copied). */
async function duplicateInventoryItem(outletId, itemId) {
  const prisma = getDbClient();
  const src = await prisma.inventoryItem.findFirst({ where: { id: itemId, outlet_id: outletId, is_deleted: false } });
  if (!src) throw new NotFoundError('Inventory item not found');
  return createInventoryItem(outletId, {
    name: `${src.name} (copy)`, sku: null, category: src.category, unit: src.unit,
    cost_per_unit: Number(src.cost_per_unit), min_threshold: Number(src.min_threshold),
    max_threshold: Number(src.max_threshold), auto_order_enabled: src.auto_order_enabled,
    reorder_qty: src.reorder_qty ? Number(src.reorder_qty) : null,
    preferred_supplier_id: src.preferred_supplier_id,
  });
}

module.exports = {
  importInventoryItems, duplicateInventoryItem,
  getStock, adjustStock, deductByRecipe, recordWastage, createRecipe, createVariantRecipe, createAddonRecipe, getRecipeCost,
  listInventoryItems, createInventoryItem, updateInventoryItem, deleteInventoryItem,
  getLowStock, getWastageLogs, getConsumptionReport,
  checkAndAutoOrder, restockFromCancelledOrder,
  listItemTransactions,
};
