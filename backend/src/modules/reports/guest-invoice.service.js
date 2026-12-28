/**
 * @fileoverview Per-guest split GST invoices (Batch 3B).
 *
 * A split bill (equal / custom amount / by item — see
 * modules/orders/order.split.service) previously produced only per-guest
 * tenders on ONE bill. This service issues one GST tax invoice per guest:
 * each guest's share of taxable value, CGST/SGST/IGST (the tax actually
 * charged on the order, split paise-exact by largest remainder), discount
 * and round-off, so the guest invoices reconcile EXACTLY to the original
 * bill totals. PDFs reuse the Add-Batch-1 invoice model + renderer
 * (gst-invoice.service) via a synthetic per-guest order.
 *
 * Numbering: `<base invoice number>-G<n>` (base = order.invoice_number ||
 * order_number), unique per outlet (DB unique). One active set per order:
 * re-issuing with the same split_key (or identical split) returns the
 * existing set; a different split after issuance is a 409 — issuing a
 * second set would double-count the supply in GST reporting. Void/re-issue
 * workflow is deliberately NOT built here (CA-review item).
 *
 * CA-review caveats: not e-invoices (no IRN/QR); equal/amount splits show
 * a single "share of bill" line (HSN from the order's dominant line,
 * default 9963) because items were not assigned per guest — by-item
 * splits list the guest's actual items.
 *
 * @module modules/reports/guest-invoice.service
 */

const crypto = require('crypto');
const { round2, toPaise, toMajor, normaliseGstin } = require('./gst-common');
const { buildInvoiceModel, assertOrderAccess } = require('./gst-invoice.service');
const { computeSplit, computeItemSplit } = require('../orders/order.split.service');
const { BadRequestError, NotFoundError, ConflictError } = require('../../utils/errors');

/**
 * Paise-exact proportional allocation (largest remainder). Sum of the
 * result always equals `total` exactly, including for negative totals
 * (round-off can be negative).
 * @param {number} total - amount to allocate (2dp)
 * @param {number[]} weights - non-negative weights, sum > 0
 * @returns {number[]} allocated amounts (2dp), same length as weights
 */
function allocatePaise(total, weights) {
  const totalPaise = toPaise(total);
  const weightSum = weights.reduce((a, b) => a + b, 0);
  if (!(weightSum > 0)) throw new BadRequestError('Split weights must sum to more than zero');
  const exact = weights.map((w) => (totalPaise * w) / weightSum);
  const floored = exact.map((v) => Math.floor(v));
  let remainder = totalPaise - floored.reduce((a, b) => a + b, 0);
  const order = exact
    .map((v, i) => ({ i, frac: v - Math.floor(v) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (const { i } of order) {
    if (remainder <= 0) break;
    floored[i] += 1;
    remainder -= 1;
  }
  return floored.map(toMajor);
}

/** Stable fingerprint of a split request, used as the default split_key. */
function splitFingerprint(orderId, spec) {
  const canonical = JSON.stringify({
    orderId,
    mode: spec.mode || 'equal',
    count: spec.count || null,
    amounts: spec.amounts || null,
    groups: spec.groups || null,
    guests: (spec.guests || []).map((g) => ({
      name: g?.name || null, gstin: normaliseGstin(g?.gstin),
    })),
  });
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 32);
}

/**
 * Pure builder: order (+items) + split spec -> per-guest invoice rows
 * (not yet persisted) + reconciliation against the original bill.
 *
 * Portions are computed against the FULL grand total (not balance due):
 * guest invoices must cover the whole supply even if part was tendered
 * before the split. Amount-mode portions must therefore sum to the grand
 * total, same rule as computeSplit.
 *
 * @param {object} order - Order row with order_items[]
 * @param {object} spec - {mode, count?, amounts?, groups?, guests?:
 *   [{name?, gstin?, phone?, state?}]}
 * @returns {{guests: object[], reconciliation: object, mode: string}}
 */
function buildGuestInvoices(order, spec = {}) {
  const mode = spec.mode || 'equal';
  const grandTotal = round2(order.grand_total);
  if (!(grandTotal > 0)) throw new BadRequestError('Order total must be positive to split into guest invoices');
  const items = (order.order_items || []).filter((i) => !i.is_deleted);

  let portions;
  if (mode === 'items') {
    portions = computeItemSplit(items, grandTotal, spec.groups).portions;
  } else {
    portions = computeSplit(grandTotal, spec).portions;
  }

  const guestMeta = Array.isArray(spec.guests) ? spec.guests : [];
  if (guestMeta.length && guestMeta.length !== portions.length) {
    throw new BadRequestError(
      `guests has ${guestMeta.length} entries but the split has ${portions.length} portions`
    );
  }

  // Weights: by-item splits weight by claimed item subtotal (so a guest who
  // ordered the expensive dish carries its tax); equal/amount by portion.
  const weights = portions.map((p) => (mode === 'items' ? p.items_subtotal : p.amount));
  if (weights.some((w) => !(w >= 0)) || weights.reduce((a, b) => a + b, 0) <= 0) {
    throw new BadRequestError('Split portions must have a positive total weight');
  }

  const subtotal = round2(order.subtotal);
  const discount = round2((Number(order.discount_amount) || 0) + (Number(order.loyalty_discount) || 0));
  const taxable = round2(order.taxable_amount) || round2(Math.max(subtotal - discount, 0));
  const totalTax = round2(order.total_tax);
  // Stored tax split is authoritative (same rule as buildInvoiceModel);
  // derive only when nothing was stored.
  let cgst = round2(order.cgst); let sgst = round2(order.sgst); let igst = round2(order.igst);
  if (round2(cgst + sgst + igst) === 0 && totalTax > 0) {
    // No stored split: assume intra-state (restaurant walk-in default);
    // buildInvoiceModel applies the same fallback via supply type.
    cgst = toMajor(Math.round(toPaise(totalTax) / 2));
    sgst = round2(totalTax - cgst);
    igst = 0;
  }

  const alloc = {
    subtotal: allocatePaise(subtotal, weights),
    discount: allocatePaise(discount, weights),
    taxable: allocatePaise(taxable, weights),
    cgst: allocatePaise(cgst, weights),
    sgst: allocatePaise(sgst, weights),
    igst: allocatePaise(igst, weights),
  };

  const baseNumber = order.invoice_number || order.order_number;
  const byItemId = new Map(items.map((i) => [i.id, i]));
  // Dominant HSN for share lines (largest line), restaurant SAC default.
  const dominant = [...items].sort((a, b) => Number(b.item_total) - Number(a.item_total))[0];
  const shareHsn = dominant?.hsn_code || dominant?.menu_item?.hsn_code || '9963';
  const shareRate = Number(dominant?.gst_rate) || 0;

  const guests = portions.map((portion, idx) => {
    const meta = guestMeta[idx] || {};
    const guestTax = round2(alloc.cgst[idx] + alloc.sgst[idx] + alloc.igst[idx]);
    // Round-off absorbs any paise drift so each guest invoice foots AND
    // the set reconciles to the original round_off.
    const roundOff = round2(portion.amount - alloc.taxable[idx] - guestTax);

    let guestItems;
    if (mode === 'items') {
      guestItems = portion.items.map((claim) => {
        const item = byItemId.get(claim.order_item_id);
        const qty = Number(claim.quantity);
        const share = qty / Number(item.quantity);
        return {
          order_item_id: item.id,
          name: item.variant_name ? `${item.name} (${item.variant_name})` : item.name,
          hsn_code: item.hsn_code || item.menu_item?.hsn_code || null,
          quantity: qty,
          unit_price: round2((Number(item.unit_price) || 0) + (Number(item.variant_price) || 0)),
          item_total: round2(Number(item.item_total) * share),
          gst_rate: Number(item.gst_rate) || 0,
          item_tax: round2(Number(item.item_tax) * share),
        };
      });
      // Per-item tax shares may drift a paisa from the guest tax total;
      // put the drift on the largest line so lines foot to the header.
      const drift = round2(guestTax - guestItems.reduce((s, i) => s + i.item_tax, 0));
      if (drift !== 0 && guestItems.length) {
        const largest = guestItems.reduce((a, b) => (b.item_total > a.item_total ? b : a));
        largest.item_tax = round2(largest.item_tax + drift);
      }
    } else {
      guestItems = [{
        order_item_id: null,
        name: `Share of bill — ${portion.label} of ${portions.length} (Order ${order.order_number})`,
        hsn_code: shareHsn,
        quantity: 1,
        unit_price: alloc.subtotal[idx],
        item_total: alloc.subtotal[idx],
        gst_rate: shareRate,
        item_tax: guestTax,
      }];
    }

    return {
      guest_index: idx + 1,
      guest_label: portion.label || `Guest ${idx + 1}`,
      buyer_name: meta.name || portion.label || `Guest ${idx + 1}`,
      buyer_gstin: normaliseGstin(meta.gstin),
      buyer_phone: meta.phone || null,
      buyer_state: meta.state || null,
      invoice_number: `${baseNumber}-G${idx + 1}`,
      mode,
      subtotal: alloc.subtotal[idx],
      discount_amount: alloc.discount[idx],
      taxable_amount: alloc.taxable[idx],
      cgst: alloc.cgst[idx],
      sgst: alloc.sgst[idx],
      igst: alloc.igst[idx],
      total_tax: guestTax,
      round_off: roundOff,
      grand_total: round2(portion.amount),
      items: guestItems,
    };
  });

  const sum = (key) => round2(guests.reduce((s, g) => s + g[key], 0));
  const reconciliation = {
    original: {
      subtotal, discount, taxable, cgst, sgst, igst,
      total_tax: round2(cgst + sgst + igst), grand_total: grandTotal,
      round_off: round2(order.round_off),
    },
    guests_total: {
      subtotal: sum('subtotal'), discount: sum('discount_amount'),
      taxable: sum('taxable_amount'), cgst: sum('cgst'), sgst: sum('sgst'),
      igst: sum('igst'), total_tax: sum('total_tax'),
      grand_total: sum('grand_total'), round_off: sum('round_off'),
    },
  };
  reconciliation.reconciles = ['subtotal', 'discount', 'taxable', 'cgst', 'sgst', 'igst', 'grand_total']
    .every((k) => reconciliation.original[k] === reconciliation.guests_total[k]);

  return { mode, guests, reconciliation };
}

/** Synthetic per-guest order so the Batch-1 invoice model/renderer is reused. */
function guestInvoiceModel(order, outlet, guest) {
  const synthetic = {
    ...order,
    invoice_number: guest.invoice_number,
    customer_name: guest.buyer_name,
    customer_phone: guest.buyer_phone,
    buyer_gstin: guest.buyer_gstin,
    buyer_state: guest.buyer_state,
    subtotal: guest.subtotal,
    discount_amount: guest.discount_amount,
    loyalty_discount: 0,
    taxable_amount: guest.taxable_amount,
    cgst: guest.cgst,
    sgst: guest.sgst,
    igst: guest.igst,
    total_tax: guest.total_tax,
    round_off: guest.round_off,
    grand_total: guest.grand_total,
    order_items: (guest.items || []).map((i) => ({
      name: i.name, quantity: i.quantity, unit_price: i.unit_price,
      variant_price: 0, item_total: i.item_total, gst_rate: i.gst_rate,
      hsn_code: i.hsn_code, item_tax: i.item_tax, is_deleted: false,
    })),
  };
  const model = buildInvoiceModel(synthetic, outlet, null);
  model.notes.push(
    `Split invoice ${guest.guest_index} for ${guest.guest_label} of order ${order.order_number}. `
    + 'Guest invoices for this order reconcile to the original bill total.'
  );
  return model;
}

/** Loads order + outlet + items and tenant-checks the caller. */
async function loadOrderForGuestInvoices(prisma, orderId, user) {
  const order = await prisma.order.findFirst({
    where: { id: orderId, is_deleted: false },
    include: {
      outlet: true,
      order_items: {
        where: { is_deleted: false },
        include: { menu_item: { select: { hsn_code: true } } },
        orderBy: { created_at: 'asc' },
      },
    },
  });
  if (!order) throw new NotFoundError('Order not found');
  assertOrderAccess(user, order);
  return order;
}

/**
 * Issues (or returns the already-issued) per-guest invoice set for an order.
 * @returns {Promise<{invoices:object[], reconciliation:object, already_issued:boolean}>}
 */
async function issueGuestInvoices(prisma, orderId, spec, user) {
  const order = await loadOrderForGuestInvoices(prisma, orderId, user);
  if (['cancelled', 'voided'].includes(order.status)) {
    throw new BadRequestError(`Cannot issue guest invoices for a ${order.status} order`);
  }
  const splitKey = spec.split_key
    ? String(spec.split_key).slice(0, 100)
    : splitFingerprint(orderId, spec);

  const existing = await prisma.guestInvoice.findMany({
    where: { order_id: orderId, outlet_id: order.outlet_id, is_deleted: false },
    orderBy: { guest_index: 'asc' },
  });
  if (existing.length) {
    if (existing[0].split_key === splitKey) {
      const { reconciliation } = buildGuestInvoices(order, spec);
      return { invoices: existing, reconciliation, already_issued: true };
    }
    throw new ConflictError(
      'Guest invoices were already issued for this order with a different split. '
      + 'Voiding/re-issuing is not supported yet — contact your CA before re-issuing.'
    );
  }

  const { guests, reconciliation } = buildGuestInvoices(order, spec);
  const created = [];
  for (const guest of guests) {
    created.push(await prisma.guestInvoice.create({
      data: {
        outlet_id: order.outlet_id,
        order_id: orderId,
        guest_index: guest.guest_index,
        guest_label: guest.guest_label,
        buyer_name: guest.buyer_name,
        buyer_gstin: guest.buyer_gstin,
        buyer_phone: guest.buyer_phone,
        buyer_state: guest.buyer_state,
        invoice_number: guest.invoice_number,
        mode: guest.mode,
        split_key: splitKey,
        subtotal: guest.subtotal,
        discount_amount: guest.discount_amount,
        taxable_amount: guest.taxable_amount,
        cgst: guest.cgst,
        sgst: guest.sgst,
        igst: guest.igst,
        total_tax: guest.total_tax,
        round_off: guest.round_off,
        grand_total: guest.grand_total,
        items: guest.items,
        created_by: user?.id || null,
      },
    }));
  }
  return { invoices: created, reconciliation, already_issued: false };
}

/** Lists the issued guest-invoice set for an order (tenant-checked). */
async function listGuestInvoices(prisma, orderId, user) {
  const order = await loadOrderForGuestInvoices(prisma, orderId, user);
  const invoices = await prisma.guestInvoice.findMany({
    where: { order_id: orderId, outlet_id: order.outlet_id, is_deleted: false },
    orderBy: { guest_index: 'asc' },
  });
  return { order, invoices };
}

/** Invoice model for one guest (by 1-based guest_index), tenant-checked. */
async function getGuestInvoiceModel(prisma, orderId, guestIndex, user) {
  const { order, invoices } = await listGuestInvoices(prisma, orderId, user);
  const guest = invoices.find((i) => i.guest_index === Number(guestIndex));
  if (!guest) throw new NotFoundError('Guest invoice not found — issue split invoices first');
  // Prisma Decimal/Json come back as objects; normalise numerics for the model.
  const normalised = {
    ...guest,
    subtotal: Number(guest.subtotal), discount_amount: Number(guest.discount_amount),
    taxable_amount: Number(guest.taxable_amount), cgst: Number(guest.cgst),
    sgst: Number(guest.sgst), igst: Number(guest.igst),
    total_tax: Number(guest.total_tax), round_off: Number(guest.round_off),
    grand_total: Number(guest.grand_total),
    items: Array.isArray(guest.items) ? guest.items : [],
  };
  return guestInvoiceModel(order, order.outlet, normalised);
}

module.exports = {
  allocatePaise,
  splitFingerprint,
  buildGuestInvoices,
  guestInvoiceModel,
  issueGuestInvoices,
  listGuestInvoices,
  getGuestInvoiceModel,
};
