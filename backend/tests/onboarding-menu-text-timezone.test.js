const { parseMenuText } = require('../src/modules/onboarding/menu-text-parser');
const { australianTimezone, isValidTimezone } = require('../src/utils/timezone');
const { enforceOutlet } = require('../src/utils/regionCurrency');

describe('menu text parser', () => {
  test('imports exactly what was typed, with categories and prices', () => {
    const items = parseMenuText('Mains\nBeef Burger - $18.90\nFish & Chips ..... 22\n\nDrinks:\nLemonade A$6\n7 Up 4.50');
    expect(items.map((i) => [i.category, i.name, i.price, i.food_type])).toEqual([
      ['Mains', 'Beef Burger', 18.9, 'non_veg'], ['Mains', 'Fish & Chips', 22, 'non_veg'],
      ['Drinks', 'Lemonade', 6, 'veg'], ['Drinks', '7 Up', 4.5, 'veg'],
    ]);
  });
  test('handles Indian formats and item names containing digits', () => {
    const items = parseMenuText('Starters\n• Chicken 65 Rs. 320/-\nParty Platter ₹1,250\nEgg Curry 180');
    expect(items.map((i) => [i.name, i.price, i.food_type])).toEqual([
      ['Chicken 65', 320, 'non_veg'], ['Party Platter', 1250, 'veg'], ['Egg Curry', 180, 'egg'],
    ]);
  });
  test('returns nothing rather than inventing dishes', () => {
    expect(parseMenuText('hello there\n\n123')).toEqual([]);
  });
});

describe('australian outlet timezone', () => {
  test.each([
    [{ city: 'Perth' }, 'Australia/Perth'], [{ state: 'qld' }, 'Australia/Brisbane'],
    [{ pincode: '0800' }, 'Australia/Darwin'], [{ pincode: '2880' }, 'Australia/Adelaide'],
    [{ pincode: '7000', city: 'Perth' }, 'Australia/Hobart'], [{ city: 'Nowhere' }, null],
  ])('%j -> %s', (loc, tz) => expect(australianTimezone(loc)).toBe(tz));

  test('outlet creation prefers location over the chain default, keeps explicit choices', () => {
    const make = (d) => enforceOutlet({ country: 'Australia', ...d }, { isCreate: true }).timezone;
    expect(make({ city: 'Perth', timezone: 'Australia/Sydney' })).toBe('Australia/Perth');
    expect(make({ city: 'Perth', timezone: 'Australia/Adelaide' })).toBe('Australia/Adelaide');
    expect(make({})).toBe('Australia/Sydney');
    expect(enforceOutlet({ country: 'India', city: 'Perth' }, { isCreate: true }).timezone).toBe('Asia/Kolkata');
  });
  test('validates zone names', () => {
    expect(isValidTimezone('Australia/Perth')).toBe(true);
    expect(isValidTimezone('Mars/Base')).toBe(false);
  });
});
