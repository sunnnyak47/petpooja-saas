/**
 * @fileoverview Customer bill layout for thermal printers.
 *
 * The same layout prints a cloud order (Decimal amounts arrive as strings,
 * tax in total_tax/cgst/sgst/igst, lines in order_items) and an order from
 * the device database (tax_amount, cgst_amount, total_amount, items).
 */

/** First defined value as a number; amounts may be strings. */
const num = (...values) => Number(values.find((v) => v != null && v !== '') ?? 0) || 0

/**
 * Reads the amounts and labels of a bill, whichever source it came from.
 * @param {object} bill
 * @returns {object}
 */
function readBill(bill) {
  const outlet = bill.outlet || {}
  const isAU = outlet.country_code === 'AU' || outlet.region === 'AU'
    || outlet.currency === 'AUD' || bill.currency === 'AUD' || /australia/i.test(outlet.country || '')
  const cgst = num(bill.cgst, bill.cgst_amount)
  const sgst = num(bill.sgst, bill.sgst_amount)
  const igst = num(bill.igst, bill.igst_amount)
  const lines = (bill.order_items || bill.items || []).filter((i) => !i.is_deleted)
  return {
    isAU,
    sym: isAU ? 'A$' : 'Rs',
    outlet,
    items: lines.map((i) => ({
      name: [i.name || i.menu_item_name || 'Item', i.variant_name && `(${i.variant_name})`].filter(Boolean).join(' '),
      quantity: num(i.quantity) || 1,
      // The stored line total already includes add-ons.
      total: num(i.item_total, i.line_total, i.total_price, num(i.unit_price) * (num(i.quantity) || 1)),
    })),
    subtotal: num(bill.subtotal),
    discount: num(bill.discount_amount),
    loyalty: num(bill.loyalty_discount),
    serviceCharge: num(bill.service_charge, bill.service_charge_amount),
    tip: num(bill.tip_amount, bill.gratuity),
    roundOff: num(bill.round_off),
    cgst,
    sgst,
    igst,
    tax: num(bill.total_tax, bill.tax_amount, cgst + sgst + igst),
    total: num(bill.grand_total, bill.total_amount),
    table: bill.table?.table_number ?? bill.table_number,
    date: new Date(bill.paid_at || bill.billed_at || bill.created_at || Date.now()),
  }
}

/**
 * Prints the bill on a node-thermal-printer compatible printer.
 * @param {object} printer
 * @param {object} bill
 */
async function buildBillPrint(printer, bill) {
  const b = readBill(bill)
  const { outlet, sym, isAU } = b
  const row = (label, amount, sign = '') => printer.tableCustom([
    { text: label, align: 'LEFT', width: 0.6 },
    { text: `${sign}${sym}${Math.abs(amount).toFixed(2)}`, align: 'RIGHT', width: 0.4 },
  ])

  printer.alignCenter()
  printer.bold(true)
  printer.setTextSize(1, 1)
  printer.println(outlet.name || 'Restaurant')
  printer.setTextNormal?.()
  printer.bold(false)
  const address = outlet.address || [outlet.address_line1, outlet.address_line2].filter(Boolean).join(', ')
  if (address) printer.println(address)
  const place = [outlet.city, outlet.state, outlet.pincode].filter(Boolean).join(' ')
  if (place) printer.println(place)
  if (outlet.phone) printer.println(`Ph: ${outlet.phone}`)
  if (isAU && outlet.abn) printer.println(`ABN: ${outlet.abn}`)
  if (!isAU && outlet.gstin) printer.println(`GSTIN: ${outlet.gstin}`)
  // A tax invoice must name the seller's registration.
  const registered = isAU ? outlet.abn : outlet.gstin
  printer.bold(true)
  printer.println(registered ? 'TAX INVOICE' : 'BILL')
  printer.bold(false)
  printer.drawLine()

  printer.alignLeft()
  if (bill.invoice_number) printer.println(`Invoice : ${bill.invoice_number}`)
  if (bill.order_number) printer.println(`Order   : ${bill.order_number}`)
  const when = { dateStyle: 'short', timeStyle: 'short' }
  if (outlet.timezone) when.timeZone = outlet.timezone
  printer.println(`Date    : ${b.date.toLocaleString(isAU ? 'en-AU' : 'en-IN', when)}`)
  const type = { takeaway: 'Takeaway', delivery: 'Delivery' }[bill.order_type]
  if (b.table) printer.println(`Table   : ${b.table}`)
  else if (type) printer.println(`Type    : ${type}`)
  const customer = bill.customer?.full_name || bill.customer_name
  if (customer) printer.println(`Customer: ${customer}`)
  printer.drawLine()

  for (const item of b.items) {
    printer.tableCustom([
      { text: item.name, align: 'LEFT', width: 0.55 },
      { text: `${item.quantity}x`, align: 'CENTER', width: 0.1 },
      { text: `${sym}${item.total.toFixed(2)}`, align: 'RIGHT', width: 0.35 },
    ])
  }
  printer.drawLine()

  row(isAU ? 'Subtotal (inc. GST)' : 'Subtotal', b.subtotal)
  if (b.discount > 0) row('Discount', b.discount, '-')
  if (!isAU) {
    if (b.igst > 0) row('IGST', b.igst)
    else {
      row('CGST', b.cgst)
      row('SGST', b.sgst)
    }
  }
  if (b.serviceCharge > 0) row('Service Charge', b.serviceCharge)
  if (b.loyalty > 0) row('Loyalty', b.loyalty, '-')
  if (b.tip > 0) row('Tip', b.tip)
  if (b.roundOff !== 0) row('Round Off', b.roundOff, b.roundOff < 0 ? '-' : '')
  printer.bold(true)
  row('TOTAL', b.total)
  printer.bold(false)
  // Australian prices already contain GST, so it is shown under the total.
  if (isAU) row('GST included', b.tax)
  printer.drawLine()

  printer.alignCenter()
  const fssai = outlet.fssai_number || outlet.fssai
  if (!isAU && fssai) printer.println(`FSSAI: ${fssai}`)
  printer.println(bill.footer_text || 'Thank You! Visit Again')
  printer.cut()
}

module.exports = { buildBillPrint, readBill }
