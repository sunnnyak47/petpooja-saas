/** Receipts read every amount, and one restaurant's settings never reach another. */
const fs = require('fs');
const path = require('path');

const LIB = path.join(__dirname, '../../frontend/src/lib');
const load = (file, names, ...globals) => {
  const code = fs.readFileSync(path.join(LIB, file), 'utf8').replace(/^export /gm, '');
  // eslint-disable-next-line no-new-func
  return new Function('localStorage', `${code}; return { ${names} };`)(...globals);
};

describe('bill reading', () => {
  const { normalizeBill, billAdjustments } = load('billData.js', 'normalizeBill, billAdjustments');

  test('a cloud order keeps its discount, tip and GST', () => {
    const bill = normalizeBill({
      outlet: { name: 'Cafe', currency: 'AUD', address_line1: '1 Hay St', city: 'Perth' },
      subtotal: '24.90', discount_amount: '2.49', total_tax: '2.04', tip_amount: '2', grand_total: '24.41',
      order_items: [{ name: 'Burger', quantity: 1, item_total: '18.90' }, { name: 'Gone', is_deleted: true }],
    }, { name: 'Cafe', abn: undefined });
    expect(bill).toMatchObject({ isAU: true, igst: 2.04, grand_total: 24.41 });
    expect(bill.outlet.address).toBe('1 Hay St, Perth');
    expect(bill.order_items).toHaveLength(1);
    expect(billAdjustments(bill)).toEqual([['Discount', -2.49], ['Tip', 2]]);
  });

  test('an order from the device reads the same way', () => {
    const bill = normalizeBill({
      subtotal: 370, cgst_amount: 9.25, sgst_amount: 9.25, round_off: -0.5, total_amount: 388,
      items: [{ menu_item_name: 'Paneer Tikka', quantity: 2, line_total: 500 }],
    }, { country_code: 'IN' });
    expect(bill).toMatchObject({ isAU: false, cgst: 9.25, sgst: 9.25, igst: 0, grand_total: 388 });
    expect(bill.order_items[0]).toMatchObject({ name: 'Paneer Tikka', item_total: 500 });
    expect(billAdjustments(bill)).toEqual([['Round Off', -0.5]]);
  });
});

describe('outlet settings on the device', () => {
  const data = {};
  const storage = {
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => { data[k] = String(v); },
    removeItem: (k) => { delete data[k]; },
  };
  const { outletPrefs, saveOutletPrefs } = load('outletPrefs.js', 'outletPrefs, saveOutletPrefs', storage);

  test('the UPI ID of one outlet is never offered at another', () => {
    storage.setItem('msrm_settings', '{"upi_vpa":"old@upi"}');
    saveOutletPrefs('a', { upi_vpa: 'a@upi', accept_cash: true });
    storage.setItem('user', '{"outlet_id":"b"}');
    expect(outletPrefs().upi_vpa).toBeUndefined();
    expect(outletPrefs('a').upi_vpa).toBe('a@upi');
    expect(storage.getItem('msrm_settings')).toBeNull();
  });

  test('secrets and setup PINs are not written to the device', () => {
    saveOutletPrefs('a', { razorpay_key: 'rzp_id', razorpay_key_secret: 'x', manager_pin: '1', wizard_step_4: '{}' });
    expect(Object.keys(outletPrefs('a')).sort()).toEqual(['accept_cash', 'razorpay_key', 'upi_vpa']);
  });
});
