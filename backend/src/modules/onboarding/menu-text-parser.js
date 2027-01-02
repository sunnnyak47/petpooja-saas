/**
 * @fileoverview Deterministic menu-text parser: the offline/no-AI path of the
 * onboarding menu import. Only returns what the owner actually typed.
 * @module modules/onboarding/menu-text-parser
 */

// Trailing price: optional currency mark, 1,234.50 style number, optional /-
const PRICE = /(?:[\s.…:\-–—|]+|^)(?:₹|rs\.?|inr|a?\$|aud)?\s*(\d{1,3}(?:,\d{2,3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)\s*(?:\/-)?\s*$/i;
const NON_VEG = /\b(chicken|mutton|lamb|beef|pork|bacon|ham|fish|prawns?|shrimp|crab|salmon|tuna|squid|calamari|seafood|meat|keema|steak|sausages?|turkey|duck|barramundi|oysters?|pepperoni|salami|kebabs?)\b/i;
const EGG = /\b(eggs?|omelettes?|omelets?|anda)\b/i;

/**
 * Parses "Item 250" lines; lines without a price become the category.
 * @param {string} text
 * @returns {Array<{name:string,price:number,category:string,food_type:string,variants:Array,description:string}>}
 */
function parseMenuText(text) {
  const items = [];
  let category = 'Main Course';
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.replace(/^[\s•*\-–—]+/, '').trim();
    if (!line) continue;
    const match = line.match(PRICE);
    const name = match ? line.slice(0, match.index).trim() : '';
    if (name && /\p{L}/u.test(name)) {
      let foodType = 'veg';
      if (NON_VEG.test(name)) foodType = 'non_veg';
      else if (EGG.test(name)) foodType = 'egg';
      items.push({
        name: name.slice(0, 150), price: Number(match[1].replace(/,/g, '')), category,
        food_type: foodType, variants: [], description: '',
      });
    } else if (!match && /\p{L}/u.test(line) && line.length <= 60) {
      category = line.replace(/:$/, '').trim();
    }
  }
  return items;
}

module.exports = { parseMenuText };
