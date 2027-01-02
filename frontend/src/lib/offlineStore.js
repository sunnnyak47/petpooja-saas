/**
 * offlineStore — localStorage POS engine for when there is NO desktop IPC
 * bridge (plain browser) or the bridge call itself fails.
 *
 * Mirrors the desktop SQLite engine's shapes and the backend offline-sync
 * contract (POST /orders/sync, syncOfflineOrdersSchema v2): every order is
 * stored whole with a client UUID (the backend idempotency key), its money
 * snapshot is paise-exact and internally reconciling
 * (subtotal - discount + tax + service_charge + round_off = total_amount,
 * or the tax-inclusive variant), and unsynced orders flush as one batch
 * when the API is reachable again. Nothing here fakes server success:
 * records carry synced:0 / __offline:true until the sync endpoint acks them.
 *
 * Money: integer paise everywhere. Per-line GST at the item's gst_rate
 * (AU coerced to flat 10% inclusive, matching backend tax.service), CGST =
 * round(tax/2), SGST = tax - CGST, IN grand total rounded to whole rupee
 * with round_off carrying the delta (matching computeGrandTotal).
 */

const PREFIX = 'msrm_offline_v1_';
const memory = new Map();

const storage = {
  get(key) {
    try {
      const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(PREFIX + key) : memory.get(key);
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  },
  set(key, value) {
    const raw = JSON.stringify(value);
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(PREFIX + key, raw);
      else memory.set(key, raw);
    } catch (err) {
      // Quota full: surface it — silently dropping a sale is the one
      // unforgivable offline failure.
      throw new Error(`Offline storage full — could not save locally (${err.message}). Free browser storage or reconnect to sync.`);
    }
  },
};

export const toPaise = (n) => Math.round((Number(n) || 0) * 100);
export const fromPaise = (p) => Math.round(p) / 100;

export function uuid() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

function deviceId() {
  let id = storage.get('device');
  if (!id) { id = Math.random().toString(36).slice(2, 6).toUpperCase(); storage.set('device', id); }
  return id;
}

function nextSeq(kind) {
  const seq = storage.get('seq') || {};
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const key = `${kind}:${today}`;
  seq[key] = (seq[key] || 0) + 1;
  storage.set('seq', seq);
  return { today, n: seq[key] };
}

// ── Cached reference data (menu / tables / customers / outlet) ─────────────
export const cacheMenu = (outletId, menu) => storage.set(`menu:${outletId}`, { ...menu, cached_at: new Date().toISOString() });
export const getCachedMenu = (outletId) => storage.get(`menu:${outletId}`);
export const cacheTables = (outletId, tables) => {
  // Never clobber local occupancy with a stale cloud snapshot while offline
  // orders are pending: merge status from local orders on read instead.
  storage.set(`tables:${outletId}`, { tables, cached_at: new Date().toISOString() });
};
/** Changes one cached table's status, so it holds until the cloud is back. */
export const setCachedTableStatus = (outletId, tableId, status) => {
  const entry = storage.get(`tables:${outletId}`);
  if (!entry) return;
  storage.set(`tables:${outletId}`, {
    ...entry, tables: entry.tables.map((t) => (t.id === tableId ? { ...t, status } : t)),
  });
};
export const cacheCustomers = (outletId, customers) => storage.set(`customers:${outletId}`, customers);
export const cacheOutlet = (outlet) => { if (outlet?.id) storage.set(`outlet:${outlet.id}`, outlet); };
export const getCachedOutlet = (outletId) => storage.get(`outlet:${outletId}`);

export function getCachedTables(outletId) {
  const cached = storage.get(`tables:${outletId}`)?.tables || [];
  const open = listOrders(outletId).filter((o) => o.table_id
    && ['created', 'confirmed', 'active', 'held', 'ready', 'billed'].includes(o.status));
  return cached.map((t) => {
    const order = open.find((o) => o.table_id === t.id);
    return order
      ? { ...t, status: 'occupied', current_order_id: order.id, orders: [{ id: order.id }] }
      : { ...t, current_order_id: t.current_order_id && open.some((o) => o.id === t.current_order_id) ? t.current_order_id : null,
          orders: t.orders?.filter((o) => open.some((x) => x.id === o.id)) || [] };
  });
}

// ── Money ───────────────────────────────────────────────────────────────────
/**
 * Paise-exact bill computation.
 * @param {Array} items [{unit_price, quantity, addons:[{price,quantity}], gst_rate}]
 * @param {object} opts {discount_type, discount_value, discount_amount,
 *   service_charge, gratuity, isAU, gst_inclusive}
 */
export function computeBill(items, opts = {}) {
  const isAU = !!opts.isAU;
  const inclusive = isAU || !!opts.gst_inclusive;
  const lines = (items || []).map((i) => {
    const addonPaise = (i.addons || []).reduce((s, a) => s + toPaise(a.price) * (a.quantity || 1), 0);
    const unitPaise = toPaise(i.unit_price ?? i.base_price) + toPaise(i.variant_price || 0);
    const qty = Math.max(1, parseInt(i.quantity, 10) || 1);
    return { qty, unitPaise, addonPaise, linePaise: (unitPaise + addonPaise) * qty,
             rate: isAU ? 10 : (Number.isFinite(Number(i.gst_rate)) ? Number(i.gst_rate) : 5) };
  });
  const subtotalPaise = lines.reduce((s, l) => s + l.linePaise, 0);

  let discountPaise = opts.discount_amount != null
    ? toPaise(opts.discount_amount)
    : opts.discount_type === 'percentage'
      ? Math.round(subtotalPaise * Math.min(Number(opts.discount_value) || 0, 100) / 100)
      : toPaise(opts.discount_value || 0);
  discountPaise = Math.min(Math.max(discountPaise, 0), subtotalPaise);

  // Allocate the discount across lines (largest remainder) so per-line tax
  // bases sum EXACTLY to subtotal - discount.
  const basePaise = subtotalPaise - discountPaise;
  const alloc = lines.map((l) => {
    const exact = subtotalPaise > 0 ? (l.linePaise * basePaise) / subtotalPaise : 0;
    return { floor: Math.floor(exact), frac: exact - Math.floor(exact) };
  });
  let remainder = basePaise - alloc.reduce((s, a) => s + a.floor, 0);
  [...alloc].sort((a, b) => b.frac - a.frac).forEach((a) => { if (remainder > 0) { a.floor += 1; remainder -= 1; } });

  let taxPaise = 0; let cgstPaise = 0; let sgstPaise = 0;
  lines.forEach((l, idx) => {
    const base = alloc[idx].floor;
    const tax = inclusive
      ? Math.round(base * l.rate / (100 + l.rate))
      : Math.round(base * l.rate / 100);
    taxPaise += tax;
    if (!isAU) { const half = Math.round(tax / 2); cgstPaise += half; sgstPaise += tax - half; }
  });

  const servicePaise = toPaise(opts.service_charge || 0) + toPaise(opts.gratuity || 0);
  const rawTotalPaise = inclusive ? basePaise + servicePaise : basePaise + taxPaise + servicePaise;
  const totalPaise = isAU ? rawTotalPaise : Math.round(rawTotalPaise / 100) * 100;
  return {
    subtotal: fromPaise(subtotalPaise),
    discount_amount: fromPaise(discountPaise),
    tax_amount: fromPaise(taxPaise),
    cgst_amount: fromPaise(cgstPaise),
    sgst_amount: fromPaise(sgstPaise),
    service_charge: fromPaise(servicePaise),
    round_off: fromPaise(totalPaise - rawTotalPaise),
    total_amount: fromPaise(totalPaise),
    grand_total: fromPaise(totalPaise),
  };
}

/** Split a total into n paise-exact parts (remainder on the last part). */
export function splitPaise(total, n) {
  const totalP = toPaise(total);
  const base = Math.floor(totalP / n);
  return Array.from({ length: n }, (_, i) => fromPaise(i === n - 1 ? totalP - base * (n - 1) : base));
}

// ── Orders ──────────────────────────────────────────────────────────────────
const ordersKey = (outletId) => `orders:${outletId}`;
export function listOrders(outletId, filters = {}) {
  let rows = storage.get(ordersKey(outletId)) || [];
  if (filters.status) {
    const wanted = String(filters.status).split(',');
    rows = rows.filter((o) => wanted.includes(o.status));
  }
  return rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
}
function saveOrders(outletId, rows) { storage.set(ordersKey(outletId), rows); }
function findOrder(orderId) {
  // Orders are keyed per outlet; search the known outlet first, then scan.
  const user = (() => { try { return JSON.parse(localStorage.getItem('user') || 'null'); } catch { return null; } })();
  const outletIds = [user?.outlet_id, ...(storage.get('outletIds') || [])].filter(Boolean);
  for (const oid of [...new Set(outletIds)]) {
    const rows = storage.get(ordersKey(oid)) || [];
    const idx = rows.findIndex((o) => o.id === orderId);
    if (idx >= 0) return { outletId: oid, rows, idx, order: rows[idx] };
  }
  return null;
}
function rememberOutlet(outletId) {
  if (!outletId) return;
  const ids = storage.get('outletIds') || [];
  if (!ids.includes(outletId)) storage.set('outletIds', [...ids, outletId]);
}
function mutateOrder(orderId, fn) {
  const found = findOrder(orderId);
  if (!found) throw new Error('Order not found in offline storage — it may belong to the cloud. Reconnect and retry.');
  const order = fn({ ...found.order });
  order.updated_at = new Date().toISOString();
  order.synced = 0;
  found.rows[found.idx] = order;
  saveOrders(found.outletId, found.rows);
  return order;
}
function recompute(order) {
  const outlet = getCachedOutlet(order.outlet_id);
  const isAU = outlet?.country_code === 'AU' || outlet?.region === 'AU' || outlet?.currency === 'AUD';
  const bill = computeBill(order.items, {
    discount_amount: order.discount_amount, service_charge: order.service_charge_base || 0,
    gratuity: order.gratuity || 0, isAU, gst_inclusive: outlet?.gst_inclusive,
  });
  return { ...order, ...bill };
}

export function createOrder(data) {
  rememberOutlet(data.outlet_id);
  const { today, n } = nextSeq('order');
  const items = (data.items || []).map((i) => ({
    id: i.id || uuid(),
    menu_item_id: i.menu_item_id || null,
    menu_item_name: i.menu_item_name || i.name || 'Item',
    name: i.menu_item_name || i.name || 'Item',
    variant_id: i.variant_id || null,
    variant_name: i.variant_name || null,
    quantity: Math.max(1, parseInt(i.quantity, 10) || 1),
    unit_price: Number(i.unit_price ?? i.base_price) || 0,
    gst_rate: i.gst_rate,
    addons: i.addons || [],
    addon_total: fromPaise((i.addons || []).reduce((s, a) => s + toPaise(a.price) * (a.quantity || 1), 0)),
    notes: i.notes || null,
    kot_status: 'pending',
  }));
  items.forEach((i) => { i.line_total = fromPaise((toPaise(i.unit_price) + toPaise(i.addon_total)) * i.quantity); i.total_price = i.line_total; i.item_total = i.line_total; });
  const outlet = getCachedOutlet(data.outlet_id);
  const isAU = outlet?.country_code === 'AU' || outlet?.region === 'AU' || outlet?.currency === 'AUD';
  const bill = computeBill(items, {
    discount_type: data.discount_type, discount_value: data.discount_value,
    discount_amount: data.discount_amount, isAU, gst_inclusive: outlet?.gst_inclusive,
  });
  const order = {
    id: data.id || uuid(),
    outlet_id: data.outlet_id,
    order_number: `OFF-${deviceId()}-${today}-${String(n).padStart(3, '0')}`,
    order_type: data.order_type || 'dine_in',
    table_id: data.table_id || null,
    table_number: data.table_number ?? null,
    source: 'pos',
    status: data.status || 'created',
    customer_id: data.customer_id || null,
    customer_name: data.customer_name || null,
    customer_phone: data.customer_phone || null,
    covers: data.covers || 1,
    notes: data.notes || null,
    discount_type: data.discount_type || null,
    discount_value: data.discount_value ?? null,
    discount_reason: data.discount_reason || null,
    ...bill,
    items, order_items: items,
    payments: [],
    synced: 0, __offline: true,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  const rows = storage.get(ordersKey(data.outlet_id)) || [];
  rows.push(order);
  saveOrders(data.outlet_id, rows);
  return order;
}

export function getOrder(orderId) {
  const found = findOrder(orderId);
  return found ? { ...found.order, order_items: found.order.items } : null;
}
export function getOrderByTable(tableId, outletId) {
  return listOrders(outletId).find((o) => o.table_id === tableId
    && ['created', 'confirmed', 'active', 'held', 'ready', 'billed'].includes(o.status)) || null;
}

export function addOrderItem(itemData) {
  return mutateOrder(itemData.order_id, (order) => {
    const item = {
      id: uuid(), menu_item_id: itemData.menu_item_id || null,
      menu_item_name: itemData.menu_item_name || itemData.name || 'Item',
      name: itemData.menu_item_name || itemData.name || 'Item',
      variant_id: itemData.variant_id || null, variant_name: itemData.variant_name || null,
      quantity: Math.max(1, parseInt(itemData.quantity, 10) || 1),
      unit_price: Number(itemData.unit_price) || 0, gst_rate: itemData.gst_rate,
      addons: itemData.addons || [],
      addon_total: fromPaise((itemData.addons || []).reduce((s, a) => s + toPaise(a.price) * (a.quantity || 1), 0)),
      notes: itemData.notes || null, kot_status: 'pending',
    };
    item.line_total = fromPaise((toPaise(item.unit_price) + toPaise(item.addon_total)) * item.quantity);
    item.total_price = item.line_total;
    item.item_total = item.line_total;
    order.items = [...order.items, item];
    order.order_items = order.items;
    return recompute(order);
  });
}

export function updateOrderStatus(orderId, status, extra = {}) {
  return mutateOrder(orderId, (order) => ({ ...order, ...extra, status }));
}
export function applyDiscount(orderId, { type, value, reason }) {
  return mutateOrder(orderId, (order) => recompute({
    ...order, discount_type: type, discount_value: value, discount_reason: reason || null,
    ...(type === 'percentage'
      ? { discount_amount: fromPaise(Math.round(toPaise(order.subtotal) * Math.min(Number(value) || 0, 100) / 100)) }
      : { discount_amount: fromPaise(Math.min(toPaise(value || 0), toPaise(order.subtotal))) }),
  }));
}
export function voidOrder(orderId, reason) {
  return mutateOrder(orderId, (order) => ({
    ...order, status: 'cancelled', cancel_reason: reason || null, cancelled_at: new Date().toISOString(),
  }));
}
export function voidItem(orderId, itemId) {
  return mutateOrder(orderId, (order) => {
    order.items = order.items.filter((i) => i.id !== itemId);
    order.order_items = order.items;
    return recompute(order);
  });
}
export function transferTable(orderId, newTableId, tableNumber) {
  return mutateOrder(orderId, (order) => ({ ...order, table_id: newTableId, table_number: tableNumber ?? order.table_number }));
}
export function mergeOrders(sourceId, targetId) {
  const source = getOrder(sourceId);
  if (!source) throw new Error('Source order not found offline.');
  mutateOrder(targetId, (target) => {
    target.items = [...target.items, ...source.items];
    target.order_items = target.items;
    return recompute(target);
  });
  return mutateOrder(sourceId, (order) => recompute({
    ...order, items: [], order_items: [], status: 'merged', discount_amount: 0,
  }));
}
export function splitOrder(orderId, itemIds) {
  const source = getOrder(orderId);
  if (!source) throw new Error('Order not found offline.');
  const moving = source.items.filter((i) => itemIds.includes(i.id));
  if (!moving.length) throw new Error('No items selected to split.');
  const created = createOrder({
    outlet_id: source.outlet_id, order_type: source.order_type, table_id: null,
    table_number: source.table_number, customer_id: source.customer_id,
    customer_name: source.customer_name, customer_phone: source.customer_phone,
    covers: source.covers, notes: `Split from ${source.order_number}`, items: moving,
  });
  mutateOrder(orderId, (order) => {
    order.items = order.items.filter((i) => !itemIds.includes(i.id));
    order.order_items = order.items;
    return recompute(order);
  });
  return created;
}

// ── KOT ─────────────────────────────────────────────────────────────────────
export function createKOT(orderId) {
  const order = getOrder(orderId);
  if (!order) throw new Error('Order not found in offline storage.');
  const pending = order.items.filter((i) => i.kot_status !== 'sent');
  if (!pending.length) return { success: false, error: 'No pending items to send to kitchen.' };
  const { n } = nextSeq('kot');
  const kot = {
    id: uuid(), order_id: orderId, outlet_id: order.outlet_id,
    kot_number: `KOT-${deviceId()}-${n}`,
    table_number: order.table_number, order_type: order.order_type,
    status: 'pending', items_count: pending.length,
    items: pending.map((i) => ({ id: uuid(), order_item_id: i.id, menu_item_name: i.menu_item_name, name: i.menu_item_name, quantity: i.quantity, notes: i.notes, status: 'pending' })),
    created_at: new Date().toISOString(), printed_at: new Date().toISOString(),
  };
  const kots = storage.get('kots') || [];
  kots.push(kot);
  storage.set('kots', kots);
  mutateOrder(orderId, (o) => {
    o.items = o.items.map((i) => ({ ...i, kot_status: 'sent' }));
    o.order_items = o.items;
    if (o.status === 'created') o.status = 'confirmed';
    return o;
  });
  return { success: true, kot_id: kot.id, kot_number: kot.kot_number, items_count: pending.length, kot };
}
export const listKOTs = (outletId) => (storage.get('kots') || []).filter((k) => k.outlet_id === outletId);
export function updateKotStatus(kotId, status) {
  const kots = storage.get('kots') || [];
  const kot = kots.find((k) => k.id === kotId);
  if (!kot) throw new Error('KOT not found offline.');
  kot.status = status;
  storage.set('kots', kots);
  const found = findOrder(kot.order_id);
  if (found) mutateOrder(kot.order_id, (o) => o); // re-flag for sync (kot snapshot)
  return kot;
}

// ── Billing / payment ───────────────────────────────────────────────────────
function nextInvoiceNumber() {
  const { today, n } = nextSeq('invoice');
  return `OFF-${deviceId()}-${today}-${String(n).padStart(4, '0')}`;
}
export function generateBill(orderId) {
  const order = getOrder(orderId);
  if (!order) throw new Error('Order not found in offline storage.');
  if (!order.items.length) throw new Error('Cannot bill an order with no items.');
  const invoice = order.invoice_number || nextInvoiceNumber();
  const billed = mutateOrder(orderId, (o) => ({
    ...recompute(o), status: 'billed', invoice_number: invoice,
    billed_at: o.billed_at || new Date().toISOString(),
  }));
  return { ...billed, outlet: getCachedOutlet(order.outlet_id), __offline: true };
}

/**
 * Record a payment (full, split or part). Validates paise-exactly against
 * the order total — never marks paid on a short/over tender.
 */
export function processPayment(orderId, payment = {}) {
  const order = getOrder(orderId);
  if (!order) throw new Error('Order not found in offline storage.');
  if (order.status === 'paid' || order.status === 'completed') throw new Error('Order is already paid.');
  if (order.status === 'cancelled' || order.status === 'merged') throw new Error(`Cannot take payment for a ${order.status} order.`);
  const totalP = toPaise(order.grand_total ?? order.total_amount);
  const alreadyP = (order.payments || []).reduce((s, p) => s + toPaise(p.amount), 0);
  const dueP = totalP - alreadyP;
  const splits = (payment.splits || []).filter((s) => toPaise(s.amount) > 0);
  const amountP = splits.length
    ? splits.reduce((s, x) => s + toPaise(x.amount), 0)
    : toPaise(payment.amount ?? fromPaise(dueP));
  if (amountP <= 0) throw new Error('Enter a payment amount greater than zero.');
  if (amountP > dueP) throw new Error(`Payment ${fromPaise(amountP)} exceeds balance due ${fromPaise(dueP)}.`);
  const method = String(payment.method || (splits.length ? 'split' : 'cash')).toLowerCase();
  if (method === 'due') throw new Error('Due/credit cannot be recorded offline — it needs the server ledger. Take cash/UPI or reconnect.');
  const record = {
    id: uuid(), method, amount: fromPaise(amountP),
    splits: splits.map((s) => ({ method: String(s.method).toLowerCase(), amount: fromPaise(toPaise(s.amount)) })),
    note: payment.payment_note || payment.note || null,
    recorded_at: new Date().toISOString(), __offline: true,
  };
  const closed = amountP === dueP;
  const updated = mutateOrder(orderId, (o) => ({
    ...o,
    payments: [...(o.payments || []), record],
    payment_method: closed ? method : o.payment_method,
    // Backend sync contract has no splits field; carry the tender breakdown
    // in payment_note so reconciliation sees exactly what was taken.
    payment_note: [o.payment_note, record.note,
      record.splits.length ? `offline_splits:${JSON.stringify(record.splits)}` : null,
      !closed ? `offline_part_payment:${record.amount}` : null,
    ].filter(Boolean).join(' | ') || null,
    status: closed ? 'paid' : o.status,
    invoice_number: o.invoice_number || (closed ? nextInvoiceNumber() : null),
    paid_at: closed ? new Date().toISOString() : o.paid_at,
    balance_due: fromPaise(dueP - amountP),
  }));
  return { success: true, closed, balance_due: fromPaise(dueP - amountP), order: updated, __offline: true };
}

// ── Customers ───────────────────────────────────────────────────────────────
export function searchCustomers(outletId, query) {
  const q = String(query || '').trim().toLowerCase();
  const cached = storage.get(`customers:${outletId}`) || [];
  const local = storage.get(`customers-local:${outletId}`) || [];
  return [...local, ...cached].filter((c) => !q
    || String(c.full_name || c.name || '').toLowerCase().includes(q)
    || String(c.phone || '').includes(q));
}
export function createCustomer(data) {
  const phone = String(data.phone || '').replace(/\D/g, '');
  if (!data.full_name?.trim() || phone.length < 10) throw new Error('Customer name and a valid phone are required.');
  const existing = searchCustomers(data.outlet_id, phone).find((c) => String(c.phone || '').replace(/\D/g, '').endsWith(phone.slice(-10)));
  if (existing) return existing;
  const customer = {
    id: uuid(), outlet_id: data.outlet_id, full_name: data.full_name.trim(),
    name: data.full_name.trim(), phone, email: data.email || null,
    synced: 0, __offline: true, created_at: new Date().toISOString(),
  };
  const local = storage.get(`customers-local:${data.outlet_id}`) || [];
  local.push(customer);
  storage.set(`customers-local:${data.outlet_id}`, local);
  return customer;
}

// ── EOD ─────────────────────────────────────────────────────────────────────
const localDay = (d) => { const x = new Date(d); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`; };
export function eodSummary(outletId, date) {
  const day = date || localDay(new Date());
  const rows = listOrders(outletId).filter((o) => localDay(o.created_at) === day);
  const paid = rows.filter((o) => ['paid', 'completed'].includes(o.status));
  const sum = (list, f) => fromPaise(list.reduce((s, o) => s + toPaise(f(o)), 0));
  const byMethod = {};
  paid.forEach((o) => (o.payments?.length ? o.payments : [{ method: o.payment_method || 'cash', amount: o.grand_total }])
    .forEach((p) => {
      if (p.splits?.length) p.splits.forEach((s) => { byMethod[s.method] = fromPaise(toPaise(byMethod[s.method] || 0) + toPaise(s.amount)); });
      else byMethod[p.method] = fromPaise(toPaise(byMethod[p.method] || 0) + toPaise(p.amount));
    }));
  return {
    date: day, __offline: true,
    total_orders: rows.length,
    paid_orders: paid.length,
    cancelled_orders: rows.filter((o) => o.status === 'cancelled').length,
    open_orders: rows.filter((o) => ['created', 'confirmed', 'active', 'held', 'ready', 'billed'].includes(o.status)).length,
    gross_sales: sum(paid, (o) => o.subtotal),
    discount_total: sum(paid, (o) => o.discount_amount),
    tax_total: sum(paid, (o) => o.tax_amount),
    cgst_total: sum(paid, (o) => o.cgst_amount),
    sgst_total: sum(paid, (o) => o.sgst_amount),
    net_sales: sum(paid, (o) => o.grand_total),
    payment_breakdown: byMethod,
    unsynced_count: rows.filter((o) => !o.synced).length,
  };
}

// ── Sync queue ──────────────────────────────────────────────────────────────
export function unsyncedOrders(outletId) {
  const ids = outletId ? [outletId] : (storage.get('outletIds') || []);
  return ids.flatMap((oid) => (storage.get(ordersKey(oid)) || []).filter((o) => !o.synced));
}
export const unsyncedCount = (outletId) => unsyncedOrders(outletId).length
  + (storage.get('outbox') || []).length;

/** Tenders taken on this device, each with the id that stops double booking. */
function offlineTenders(order) {
  const legs = (order.payments || []).filter((p) => p.__offline).flatMap((p) => (
    p.splits?.length
      ? p.splits.map((s, i) => ({ id: `${p.id}:${i}`, method: s.method, amount: s.amount }))
      : [{ id: p.id, method: p.method, amount: p.amount }]));
  return legs.length ? legs : undefined;
}

/** Shape one local order into the backend /orders/sync v2 payload. */
export function toSyncPayload(order) {
  const localCustomers = storage.get(`customers-local:${order.outlet_id}`) || [];
  const cust = localCustomers.find((c) => c.id === order.customer_id);
  return {
    id: order.id,
    outlet_id: order.outlet_id,
    order_number: order.order_number,
    order_type: order.order_type || 'dine_in',
    table_id: order.table_id || undefined,
    table_number: order.table_number ?? undefined,
    source: 'pos',
    status: order.status,
    // Unsynced local customer id would FK-fail; name/phone lets backend find-or-create.
    customer_id: cust ? undefined : (order.customer_id || undefined),
    customer_name: order.customer_name || cust?.full_name || undefined,
    customer_phone: order.customer_phone || cust?.phone || undefined,
    covers: order.covers || undefined,
    notes: order.notes || undefined,
    subtotal: order.subtotal,
    tax_amount: order.tax_amount,
    cgst_amount: order.cgst_amount,
    sgst_amount: order.sgst_amount,
    discount_type: ['percentage', 'flat'].includes(order.discount_type) ? order.discount_type : undefined,
    discount_value: order.discount_value ?? undefined,
    discount_reason: order.discount_reason || undefined,
    discount_amount: order.discount_amount,
    service_charge: order.service_charge || undefined,
    round_off: order.round_off ?? undefined,
    total_amount: order.total_amount,
    payment_method: order.payment_method || undefined,
    payment_note: order.payment_note || undefined,
    payment_splits: offlineTenders(order),
    invoice_number: order.invoice_number || undefined,
    cancel_reason: order.cancel_reason || undefined,
    cancelled_at: order.cancelled_at || undefined,
    created_at: order.created_at,
    billed_at: order.billed_at || undefined,
    paid_at: order.paid_at || undefined,
    kots: listKOTs(order.outlet_id).filter((k) => k.order_id === order.id)
      .map((k) => ({ kot_number: k.kot_number, station: k.station || undefined, status: k.status, items_count: k.items_count })),
    items: (order.items || []).map((i) => ({
      id: i.id,
      menu_item_id: i.menu_item_id || undefined,
      item_name: i.menu_item_name,
      variant_id: i.variant_id || undefined,
      variant_name: i.variant_name || undefined,
      quantity: i.quantity,
      // Sync contract: total_price = qty*unit_price + addon_total (addon_total is line-level).
      unit_price: i.unit_price,
      addon_total: fromPaise(toPaise(i.addon_total || 0) * i.quantity),
      total_price: i.line_total,
      notes: i.notes || undefined,
    })),
  };
}

/**
 * Flush unsynced orders + generic outbox writes. `api` is injected to avoid
 * a circular import. Returns honest per-order results; failures stay queued
 * with sync_error recorded.
 */
export async function flushQueue(api) {
  const pending = unsyncedOrders();
  const results = [];
  if (pending.length) {
    const res = await api.post('/orders/sync', { orders: pending.map(toSyncPayload) }, { timeout: 30000, skipColdRetry: true });
    const rows = res?.data?.results || res?.data?.data?.results || res?.results || [];
    const byId = new Map(rows.map((r) => [r.id, r]));
    pending.forEach((order) => {
      const r = byId.get(order.id);
      const found = findOrder(order.id);
      if (!found) return;
      if (r && (r.status === 'synced' || r.status === 'exists')) {
        found.rows[found.idx] = { ...found.rows[found.idx], synced: 1, sync_error: null, cloud_order_number: r.order_number || null };
        results.push({ id: order.id, status: r.status });
      } else {
        found.rows[found.idx] = { ...found.rows[found.idx], sync_error: r?.error || 'No ack from server — will retry' };
        results.push({ id: order.id, status: 'failed', error: r?.error });
      }
      saveOrders(found.outletId, found.rows);
    });
  }
  // Generic offline writes (menu/table/customer edits queued by offlineWrite)
  const outbox = storage.get('outbox') || [];
  const remaining = [];
  for (const rec of outbox) {
    try {
      await api({ method: rec.method, url: rec.url, data: rec.body, timeout: 30000, skipColdRetry: true });
      results.push({ id: rec.uuid, status: 'synced' });
    } catch (err) {
      remaining.push({ ...rec, error: err.message, attempts: (rec.attempts || 0) + 1 });
      results.push({ id: rec.uuid, status: 'failed', error: err.message });
    }
  }
  storage.set('outbox', remaining);
  return results;
}

export function enqueueOutbox(rec) {
  const outbox = storage.get('outbox') || [];
  outbox.push({ uuid: rec.uuid || uuid(), ...rec, queued_at: new Date().toISOString() });
  storage.set('outbox', outbox);
  return outbox.length;
}

/**
 * Seed a cloud order into local storage (synced:1) so a later offline
 * mutation (add round / bill / pay) has a local copy to work on. Never
 * overwrites a locally-modified unsynced version.
 */
export function seedOrder(order) {
  if (!order?.id || !order?.outlet_id) return order;
  rememberOutlet(order.outlet_id);
  const rows = storage.get(ordersKey(order.outlet_id)) || [];
  const idx = rows.findIndex((o) => o.id === order.id);
  if (idx >= 0 && !rows[idx].synced) return rows[idx];
  const items = (order.order_items || order.items || []).map((i) => ({
    id: i.id || uuid(), menu_item_id: i.menu_item_id || null,
    menu_item_name: i.menu_item_name || i.name || 'Item', name: i.menu_item_name || i.name || 'Item',
    variant_id: i.variant_id || null, variant_name: i.variant_name || null,
    quantity: i.quantity || 1,
    unit_price: Number(i.unit_price ?? i.base_price) || 0,
    gst_rate: i.gst_rate, addons: Array.isArray(i.addons) ? i.addons : [],
    addon_total: Number(i.addons_total ?? i.addon_total) || 0,
    line_total: Number(i.line_total ?? i.item_total ?? i.total_price) || 0,
    total_price: Number(i.line_total ?? i.item_total ?? i.total_price) || 0,
    item_total: Number(i.line_total ?? i.item_total ?? i.total_price) || 0,
    notes: i.notes || null, kot_status: i.is_kot_sent ? 'sent' : 'pending',
  }));
  const seeded = {
    ...order, items, order_items: items,
    total_amount: Number(order.total_amount ?? order.grand_total) || 0,
    grand_total: Number(order.grand_total ?? order.total_amount) || 0,
    payments: order.payments || [], synced: 1,
  };
  if (idx >= 0) rows[idx] = seeded; else rows.push(seeded);
  saveOrders(order.outlet_id, rows);
  return seeded;
}

export function addGratuity(orderId, amount) {
  return mutateOrder(orderId, (order) => recompute({ ...order, gratuity: Number(amount) || 0 }));
}
