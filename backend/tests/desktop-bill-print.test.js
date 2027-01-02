/** The printed bill must carry the legal details and the amounts actually charged. */
const { buildBillPrint } = require('../../desktop/src/printing/billPrint');

async function print(bill) {
  const out = [];
  const noop = () => {};
  await buildBillPrint({
    alignCenter: noop, alignLeft: noop, bold: noop, setTextSize: noop, cut: noop,
    drawLine: () => out.push('---'),
    println: (t) => out.push(t),
    tableCustom: (cells) => out.push(cells.map((c) => c.text).join(' | ')),
  }, bill);
  return out;
}

test('a cloud order from Australia prints ABN, tax invoice, discount, tip and GST', async () => {
  const out = await print({
    order_number: '0014', invoice_number: 'INV-6', order_type: 'dine_in', table: { table_number: '6' },
    outlet: { name: 'Cafe', abn: '51 824 753 556', currency: 'AUD', timezone: 'Australia/Perth' },
    paid_at: '2027-01-02T16:30:00Z', subtotal: '24.90', discount_amount: '2.49', total_tax: '2.04',
    cgst: '0', sgst: '0', igst: '0', tip_amount: '2.00', grand_total: '24.41', footer_text: 'See you soon',
    order_items: [{ name: 'Beef Burger', quantity: 1, item_total: '18.90' }, { name: 'Lemonade', quantity: 1, item_total: '6.00' }],
  });
  expect(out).toEqual(expect.arrayContaining([
    'ABN: 51 824 753 556', 'TAX INVOICE', 'Invoice : INV-6', 'Table   : 6', 'Beef Burger | 1x | A$18.90',
    'Discount | -A$2.49', 'Tip | A$2.00', 'TOTAL | A$24.41', 'GST included | A$2.04', 'See you soon']));
  expect(out.find((l) => l.startsWith('Date'))).toContain('3/1/27'); // the outlet's day, not UTC
  expect(out.join()).not.toMatch(/CGST|undefined|NaN/);
});

test('an order from the device in India prints GSTIN, CGST and SGST', async () => {
  const out = await print({
    order_number: 'D-1', order_type: 'takeaway', outlet: { name: 'Dhaba', gstin: '07AAAAA0000A1Z5', country_code: 'IN' },
    subtotal: 370, tax_amount: 18.5, cgst_amount: 9.25, sgst_amount: 9.25, round_off: -0.5, total_amount: 388,
    items: [{ menu_item_name: 'Paneer Tikka', quantity: 1, line_total: 250 }],
  });
  expect(out).toEqual(expect.arrayContaining([
    'GSTIN: 07AAAAA0000A1Z5', 'TAX INVOICE', 'Type    : Takeaway', 'Paneer Tikka | 1x | Rs250.00',
    'CGST | Rs9.25', 'SGST | Rs9.25', 'Round Off | -Rs0.50', 'TOTAL | Rs388.00']));
  expect(out.join()).not.toMatch(/undefined|NaN/);
});
