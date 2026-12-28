/**
 * @fileoverview Pure pricing/tax helpers for the order engine (NO database access).
 *
 * These functions were extracted verbatim from the three copy-pasted write paths
 * in order.service.js (createOrder, addItemsToOrder, punchKOT). They must produce
 * byte-identical numbers to the original inline code:
 *   - subtotal accumulates as a plain float sum of per-item totals
 *   - per-item tax is computed via {@link calculateItemTax} with
 *     base_price = unit_price + variant_price + addons_total (addons are PER-UNIT:
 *     the POS ModifierModal prices them per item and item_total multiplies the
 *     addon-inclusive unit by quantity — dividing by quantity here under-taxed
 *     every multi-quantity line with addons, Batch 6 operator-day ₹733 vs ₹735)
 *   - CGST/SGST/IGST/total-tax accumulate in integer paise then divide by 100
 *   - inclusive (AU) orders use subtotal as the total; exclusive add the tax
 *
 * @module modules/orders/pricing.service
 */

const { BadRequestError } = require('../../utils/errors');
const { calculateItemTax } = require('./tax.service');

/**
 * Region-aware grand-total rounding.
 * - IN: round to nearest whole rupee
 * - AU: round to nearest cent (2dp, i.e. no whole-number rounding)
 * Reproduces order.service.computeGrandTotal exactly.
 * @param {number} totalAmount - Total before final rounding
 * @param {string} countryCode - 'AU' or 'IN'
 * @returns {{ grandTotal: number, roundOff: number }}
 */
function computeGrandTotal(totalAmount, countryCode) {
  if (countryCode === 'AU') {
    // AU: keep to 2 decimal places (no whole-number rounding)
    const grandTotal = Math.round(totalAmount * 100) / 100;
    const roundOff = Math.round((grandTotal - totalAmount) * 100) / 100;
    return { grandTotal, roundOff };
  }
  // IN (default): round to nearest whole rupee
  const grandTotal = Math.round(totalAmount);
  const roundOff = Math.round((grandTotal - totalAmount) * 100) / 100;
  return { grandTotal, roundOff };
}


/**
 * Enforces modifier (addon-group) rules for one cart line and resolves the
 * chosen addons from DB rows — client-supplied names/prices are never read.
 *
 * Rules (Batch 2, workflow QA "modifier min/max/required not enforced"):
 *  - every requested addon must exist on this menu item and be active;
 *  - duplicate addon entries are rejected (use quantity);
 *  - per addon group attached to the item: distinct selections must be
 *    >= max(min_selection, is_required ? 1 : 0) and <= max_selection
 *    (when max_selection > 0). Groups with no active addons on the item
 *    cannot be satisfied and are skipped rather than blocking the sale.
 *
 * @param {object} menuItem - DB menu item with addons[] (each may carry addon_group)
 * @param {Array} requested - [{ addon_id, quantity }]
 * @returns {{orderAddons: Array, addonsTotal: number}}
 */
function resolveModifiers(menuItem, requested) {
  const reqs = Array.isArray(requested) ? requested : [];
  const seen = new Set();
  const orderAddons = [];
  let addonsTotal = 0;
  const selectionsByGroup = new Map();

  for (const addonReq of reqs) {
    if (seen.has(addonReq.addon_id)) {
      throw new BadRequestError(`Duplicate modifier for ${menuItem.name} — use quantity instead`);
    }
    seen.add(addonReq.addon_id);
    const addon = (menuItem.addons || []).find((a) => a.id === addonReq.addon_id);
    if (!addon) throw new BadRequestError(`Addon not found: ${addonReq.addon_id}`);
    if (addon.is_active === false) {
      throw new BadRequestError(`Modifier '${addon.name}' is not available for ${menuItem.name}`);
    }
    const qty = addonReq.quantity || 1;
    if (!Number.isInteger(qty) || qty < 1 || qty > 20) {
      throw new BadRequestError(`Invalid modifier quantity for '${addon.name}'`);
    }
    addonsTotal += Number(addon.price) * qty;
    orderAddons.push({
      addon_id: addon.id,
      name: addon.name,
      price: Number(addon.price),
      quantity: qty,
    });
    const groupId = addon.addon_group_id || addon.addon_group?.id;
    if (groupId) selectionsByGroup.set(groupId, (selectionsByGroup.get(groupId) || 0) + 1);
  }

  // Group rules from the groups actually attached to this item's addons.
  const groups = new Map();
  for (const addon of menuItem.addons || []) {
    const group = addon.addon_group;
    if (group && addon.is_active !== false && !groups.has(group.id)) groups.set(group.id, group);
  }
  for (const group of groups.values()) {
    if (group.is_active === false) continue;
    const selected = selectionsByGroup.get(group.id) || 0;
    const min = Math.max(Number(group.min_selection) || 0, group.is_required ? 1 : 0);
    const max = Number(group.max_selection) || 0;
    if (selected < min) {
      throw new BadRequestError(
        `Please choose at least ${min} option(s) from '${group.name}' for ${menuItem.name}`,
      );
    }
    if (max > 0 && selected > max) {
      throw new BadRequestError(
        `Choose at most ${max} option(s) from '${group.name}' for ${menuItem.name}`,
      );
    }
  }

  return { orderAddons, addonsTotal };
}

/**
 * Build the order-item rows from a request payload and accumulate the subtotal
 * and per-item tax. Pure: no DB, no mutation of inputs other than the rows it
 * itself creates.
 *
 * Reproduces createOrder:198-280 (pricing loop + tax loop) exactly. Each returned
 * item row carries `item_tax` and `taxable_amount` (as the original code set on
 * the in-memory objects), plus `addons` (the resolved addon rows).
 *
 * @param {Array} items - Request items (menu_item_id, quantity, variant_id?, addons?, notes?)
 * @param {Map} menuItemMap - Map of menu_item_id -> menu item (with variants & addons)
 * @param {object} taxConfig - { country_code, gst_inclusive, state, default_gst_rate, customer_state? }
 * @returns {{
 *   orderItemsData: Array,
 *   subtotal: number,
 *   tax: { cgstPaise: number, sgstPaise: number, igstPaise: number, totalTaxPaise: number }
 * }}
 */
function buildOrderItems(items, menuItemMap, taxConfig) {
  let subtotal = 0;
  const orderItemsData = [];

  // ── Pricing loop (createOrder:198-249) ────────────────────────────────────
  for (const item of items) {
    const menuItem = menuItemMap.get(item.menu_item_id);
    if (!menuItem) throw new BadRequestError(`Menu item not found: ${item.menu_item_id}`);
    if (!menuItem.is_available) throw new BadRequestError(`Item '${menuItem.name}' is currently unavailable`);

    let unitPrice = Number(menuItem.base_price);
    let variantPrice = 0;
    let variantName = null;

    if (item.variant_id) {
      const variant = menuItem.variants.find((v) => v.id === item.variant_id);
      if (!variant) throw new BadRequestError(`Variant not found for ${menuItem.name}`);
      if (variant.is_active === false) throw new BadRequestError(`Variant '${variant.name}' is not available for ${menuItem.name}`);
      variantPrice = Number(variant.price_addition);
      variantName = variant.name;
    }

    // Modifier rules + DB prices (client price/name fields are ignored).
    const { orderAddons, addonsTotal } = resolveModifiers(menuItem, item.addons);

    // variantPrice may be negative (smaller size below base). Floor the effective
    // per-unit price at 0 so a variant can never produce a negative charge.
    const effectiveUnit = Math.max(0, unitPrice + variantPrice + addonsTotal);
    const itemTotal = effectiveUnit * item.quantity;
    subtotal += itemTotal;

    orderItemsData.push({
      menu_item_id: item.menu_item_id,
      variant_id: item.variant_id || null,
      name: menuItem.name,
      variant_name: variantName,
      quantity: item.quantity,
      unit_price: unitPrice,
      variant_price: variantPrice,
      addons_total: addonsTotal,
      item_total: itemTotal,
      // AU GST is a uniform 10% — coerce Indian per-item slabs (e.g. seeded
      // gst_rate=5) so an Australian order never carries a 5% rate.
      gst_rate: taxConfig.country_code === 'AU'
        ? (taxConfig.default_gst_rate || 10)
        : (Number(menuItem.gst_rate) || taxConfig.default_gst_rate || 0),
      kitchen_station: menuItem.kitchen_station || menuItem.category?.station || 'KITCHEN',
      notes: item.notes || null,
      addons: orderAddons,
    });
  }

  // ── Tax loop (createOrder:260-271) ────────────────────────────────────────
  let cgstPaise = 0;
  let sgstPaise = 0;
  let igstPaise = 0;
  let totalTaxPaise = 0;

  for (const oi of orderItemsData) {
    const tax = calculateItemTax(
      { base_price: oi.unit_price + oi.variant_price + oi.addons_total, quantity: oi.quantity, gst_rate: oi.gst_rate, is_inclusive: taxConfig.gst_inclusive },
      taxConfig
    );
    oi.item_tax = tax.total_tax;
    oi.taxable_amount = tax.taxable_amount;
    cgstPaise += Math.round(tax.cgst * 100);
    sgstPaise += Math.round(tax.sgst * 100);
    igstPaise += Math.round(tax.igst * 100);
    totalTaxPaise += Math.round(tax.total_tax * 100);
  }

  return {
    orderItemsData,
    subtotal,
    tax: { cgstPaise, sgstPaise, igstPaise, totalTaxPaise },
  };
}

/**
 * Compute final order monetary totals from a subtotal and the accumulated tax
 * paise produced by {@link buildOrderItems}. Reproduces createOrder:273-280.
 *
 * @param {number} subtotal - Float subtotal from buildOrderItems
 * @param {object} taxConfig - { gst_inclusive }
 * @param {string} countryCode - 'AU' or 'IN'
 * @param {{ cgstPaise:number, sgstPaise:number, igstPaise:number, totalTaxPaise:number }} taxPaise
 * @returns {{ cgst:number, sgst:number, igst:number, totalTax:number, totalAmount:number, grandTotal:number, roundOff:number }}
 */
function computeOrderTotals(subtotal, taxConfig, countryCode, taxPaise) {
  const cgst = taxPaise.cgstPaise / 100;
  const sgst = taxPaise.sgstPaise / 100;
  const igst = taxPaise.igstPaise / 100;
  const totalTax = taxPaise.totalTaxPaise / 100;

  // For inclusive pricing (AU), total is just the subtotal (tax is already inside)
  const totalAmount = taxConfig.gst_inclusive ? subtotal : subtotal + totalTax;
  const { grandTotal, roundOff } = computeGrandTotal(totalAmount, countryCode);

  return { cgst, sgst, igst, totalTax, totalAmount, grandTotal, roundOff };
}

module.exports = { buildOrderItems, computeOrderTotals, computeGrandTotal, resolveModifiers };
