/**
 * @fileoverview One reading of a bill for every receipt (preview, browser
 * print, USB thermal). Cloud orders and orders from the device name their
 * amounts differently, and a receipt must never drop a discount, a tip or GST.
 */

/** First defined value as a number; amounts may be strings. */
const num = (...values) => Number(values.find((v) => v != null && v !== '') ?? 0) || 0;

/**
 * @param {object} order - cloud or device order
 * @param {object} [outlet] - outlet details that win over the order's own
 * @returns {object} the order with the field names receipts read
 */
export function normalizeBill(order, outlet) {
  const given = Object.fromEntries(Object.entries(outlet || {}).filter(([, v]) => v != null && v !== ''));
  const shop = { ...(order?.outlet || {}), ...given };
  const isAU = shop.region === 'AU' || shop.country_code === 'AU' || (shop.currency || order?.currency) === 'AUD';
  const cgst = num(order?.cgst, order?.cgst_amount);
  const sgst = num(order?.sgst, order?.sgst_amount);
  const tax = num(order?.total_tax, order?.tax_amount, cgst + sgst + num(order?.igst));
  return {
    ...order,
    isAU,
    outlet: {
      ...shop,
      address: shop.address || [shop.address_line1, shop.address_line2, shop.city, shop.state, shop.pincode].filter(Boolean).join(', '),
      fssai_number: shop.fssai_number || shop.fssai || '',
    },
    order_items: (order?.order_items || order?.items || []).filter((i) => !i.is_deleted).map((i) => ({
      ...i,
      name: i.name || i.menu_item_name || i.menu_item?.name || 'Item',
      quantity: num(i.quantity) || 1,
      item_total: num(i.item_total, i.line_total, (num(i.unit_price) + num(i.addon_total)) * (num(i.quantity) || 1)),
      addons: Array.isArray(i.addons) ? i.addons : [],
    })),
    subtotal: num(order?.subtotal),
    discount: num(order?.discount_amount, order?.discount),
    loyalty: num(order?.loyalty_discount),
    serviceCharge: num(order?.service_charge, order?.service_charge_amount),
    tip: num(order?.tip_amount, order?.gratuity),
    roundOff: num(order?.round_off, order?.rounding_amount),
    cgst: isAU ? 0 : cgst,
    sgst: isAU ? 0 : sgst,
    // Australian GST is one amount, whichever column it was saved in.
    igst: isAU ? tax : num(order?.igst, order?.igst_amount),
    grand_total: num(order?.grand_total, order?.total_amount),
  };
}

/**
 * Lines between the items and the total, in print order.
 * @param {object} bill - result of normalizeBill
 * @returns {Array<[string, number]>} label and signed amount
 */
export function billAdjustments(bill) {
  return [
    ['Discount', -bill.discount],
    ['Service Charge', bill.serviceCharge],
    ['Loyalty', -bill.loyalty],
    ['Tip', bill.tip],
    ['Round Off', bill.roundOff],
  ].filter(([, amount]) => amount !== 0);
}
