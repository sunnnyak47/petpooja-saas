/** 200 g in a recipe takes 0.2 kg from stock, not 200 kg. */
const { stockQuantity, unitsMatch } = require('../src/utils/units');
const { canMake } = require('../src/modules/integrations/auto86.service');

const ing = (quantity, unit, stock) => ({ inventory_item_id: 'i', quantity, unit, inventory_item: { unit: stock } });

test.each([
  ['200', 'g', 'kg', 0.2], [1.5, 'kg', 'g', 1500], [250, 'ml', 'ltr', 0.25],
  [6, 'pcs', 'dozen', 0.5], [2, 'pcs', 'bunch', 2], [3, 'kg', 'kg', 3], [5, undefined, 'kg', 5],
])('%s %s of an item kept in %s is %s', (q, unit, stock, expected) => {
  expect(stockQuantity(ing(q, unit, stock))).toBeCloseTo(expected, 6);
});

test('weight, volume and pieces cannot be mixed', () => {
  expect(unitsMatch('g', 'kg')).toBe(true);
  expect(unitsMatch('pcs', 'box')).toBe(true);
  expect(unitsMatch('g', 'pcs')).toBe(false);
  expect(unitsMatch('ml', 'kg')).toBe(false);
});

test('a dish is not marked sold out while enough stock remains', () => {
  const dish = { recipe: { ingredients: [ing(200, 'g', 'kg')] } };
  expect(canMake(dish, { i: 1 })).toBe(true);
  expect(canMake(dish, { i: 0.1 })).toBe(false);
});
