/**
 * @fileoverview Kitchen units: a recipe may say 200 g of an item stocked in kg.
 * @module utils/units
 */

/** unit -> [kind, size in that kind's smallest unit] */
const UNITS = {
  kg: ['weight', 1000], g: ['weight', 1], gm: ['weight', 1],
  l: ['volume', 1000], ltr: ['volume', 1000], ml: ['volume', 1],
  pcs: ['count', 1], dozen: ['count', 12],
};

const describe = (unit) => UNITS[String(unit || '').toLowerCase()];
/** Packs (box, bunch, tray...) have no fixed size and are counted like pieces. */
const kindOf = (unit) => (unit ? (describe(unit)?.[0] || 'count') : null);

/**
 * Whether a recipe unit can be taken from stock kept in another unit.
 * @param {string} recipeUnit
 * @param {string} stockUnit
 * @returns {boolean}
 */
function unitsMatch(recipeUnit, stockUnit) {
  const [a, b] = [kindOf(recipeUnit), kindOf(stockUnit)];
  return !a || !b || a === b;
}

/**
 * Recipe ingredient quantity expressed in the unit its stock is kept in.
 * @param {{quantity: any, unit?: string, inventory_item?: {unit?: string}}} ingredient
 * @returns {number}
 */
function stockQuantity(ingredient) {
  const quantity = Number(ingredient.quantity);
  const from = describe(ingredient.unit);
  const to = describe(ingredient.inventory_item?.unit);
  if (!from || !to || from[0] !== to[0]) return quantity;
  return (quantity * from[1]) / to[1];
}

module.exports = { stockQuantity, unitsMatch };
