/**
 * MSRM — Offline-First Hybrid API Layer
 *
 * This module is the single entry point for all POS data operations.
 * It decides at runtime whether to use the local SQLite database
 * (via Electron IPC) or the cloud REST API, based on the environment.
 *
 * Decision logic:
 *   - Desktop bridge present → local SQLite via IPC (sync engine uploads)
 *   - No bridge (browser)    → cloud when reachable; localStorage engine
 *     (lib/offlineStore.js) when offline / API unreachable, flushed to
 *     POST /orders/sync on reconnect. Cached menu/tables/customers/outlet
 *     make a cold offline start work after one online session.
 */

import api from '../lib/api'
import { hasDesktopBridge, isOfflineMode, isTransportError } from '../lib/connectivity'
import { offlineWrite } from '../lib/offlineMutate'
import * as store from '../lib/offlineStore'
import { PrintService } from '../lib/PrintService'

const IS_ELECTRON = typeof window !== 'undefined' && !!window.electron

// ─────────────────────────────────────
// HELPERS
// ─────────────────────────────────────
/**
 * Rows from a list endpoint. lib/api already unwraps the HTTP body, so the
 * payload is `res.data`; some endpoints nest it once more under a named key.
 * @param {object} res - API body { success, data, meta }
 * @param {string} [key] - named collection, e.g. 'items'
 * @returns {Array}
 */
const listOf = (res, key) => {
  const d = res?.data
  if (Array.isArray(d)) return d
  return d?.data || (key && d?.[key]) || []
}

/**
 * Invokes an Electron IPC channel from the renderer.
 * @param {string} channel
 * @param {...any} args
 * @returns {Promise<any>}
 */
const invoke = (channel, ...args) => {
  if (!IS_ELECTRON) throw new Error(`IPC invoke called outside Electron: ${channel}`)
  return window.electron.invoke(channel, ...args)
}

/**
 * True when an Axios error is a transport-level failure — the request never got
 * an HTTP response back (backend briefly unreachable, connection refused, DNS
 * failure, or the request timed out). A real HTTP error (4xx/5xx) always carries
 * `err.response`, so this returns false for those and the caller keeps showing
 * the server's specific message instead of falling back offline.
 * @param {any} err
 * @returns {boolean}
 */
export const isNetworkError = (err) => isTransportError(err)

/**
 * Generates a unique invoice number using outlet+date+sequence.
 * Format: FY2526-<OUTLET_SHORT>-<SEQUENCE>
 * @param {object} outlet
 * @returns {string}
 */
function generateInvoiceNumber(outlet) {
  const now = new Date()
  const fyYear = now.getMonth() >= 3
    ? `${now.getFullYear()}-${String(now.getFullYear() + 1).slice(2)}`
    : `${now.getFullYear() - 1}-${String(now.getFullYear()).slice(2)}`
  const seq = String(Date.now()).slice(-6)
  const shortName = (outlet?.name || 'POS').slice(0, 3).toUpperCase()
  return `${fyYear}-${shortName}-${seq}`
}

// ─────────────────────────────────────
// HTML RECEIPT GENERATOR
// Used as fallback when thermal printer is not configured
// ─────────────────────────────────────
function generateReceiptHTML(bill) {
  const items = bill.items || bill.order_items || []
  const outlet = bill.outlet || {}
  const isAU = outlet.country_code === 'AU' || outlet.region === 'AU' || outlet.currency === 'AUD'
  const locale = isAU ? 'en-AU' : 'en-IN'
  const fmt = (n) => isAU
    ? `A$${parseFloat(n || 0).toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : `₹${parseFloat(n || 0).toFixed(2)}`
  const itemRows = items.map(i => {
    // Use the stored line total so addons are included and rows sum to subtotal.
    const amt = i.line_total ?? ((Number(i.unit_price || i.base_price || 0) + Number(i.addon_total || 0)) * i.quantity)
    return `
    <tr>
      <td style="padding:3px 0;font-size:12px">${i.menu_item_name || i.name}</td>
      <td style="text-align:center;font-size:12px">${i.quantity}</td>
      <td style="text-align:right;font-size:12px">${fmt(amt)}</td>
    </tr>`
  }).join('')

  return `<!DOCTYPE html><html><head><meta charset="utf-8">
  <title>Bill ${bill.invoice_number || ''}</title>
  <style>
    body { font-family: 'Courier New', monospace; max-width: 300px; margin: 0 auto; padding: 16px; font-size: 13px; }
    h2 { text-align: center; margin: 0 0 4px; font-size: 16px; }
    .center { text-align: center; }
    .line { border-top: 1px dashed #000; margin: 8px 0; }
    table { width: 100%; border-collapse: collapse; }
    .total { font-weight: bold; font-size: 14px; }
    .footer { text-align: center; margin-top: 12px; font-size: 11px; }
    @media print { body { margin: 0; } }
  </style>
  </head><body>
  <h2>${outlet.name || 'Restaurant'}</h2>
  ${outlet.address ? `<p class="center" style="margin:2px 0;font-size:11px">${outlet.address}${outlet.city ? ', ' + outlet.city : ''}</p>` : ''}
  ${outlet.phone ? `<p class="center" style="margin:2px 0;font-size:11px">Ph: ${outlet.phone}</p>` : ''}
  ${isAU
    ? (outlet.abn ? `<p class="center" style="margin:2px 0;font-size:11px">ABN: ${outlet.abn}</p>` : '')
    : `${outlet.gstin ? `<p class="center" style="margin:2px 0;font-size:11px">GSTIN: ${outlet.gstin}</p>` : ''}${outlet.fssai_number ? `<p class="center" style="margin:2px 0;font-size:11px">FSSAI: ${outlet.fssai_number}</p>` : ''}`
  }
  <div class="line"></div>
  <table><tr>
    <td style="font-size:11px">Invoice: <b>${bill.invoice_number || 'N/A'}</b></td>
    <td style="text-align:right;font-size:11px">${new Date().toLocaleDateString(locale)}</td>
  </tr></table>
  ${bill.table_number ? `<p style="margin:2px 0;font-size:11px">Table: ${bill.table_number}</p>` : ''}
  <div class="line"></div>
  <table>
    <thead><tr>
      <th style="text-align:left;font-size:11px">Item</th>
      <th style="text-align:center;font-size:11px">Qty</th>
      <th style="text-align:right;font-size:11px">Amount</th>
    </tr></thead>
    <tbody>${itemRows}</tbody>
  </table>
  <div class="line"></div>
  <table>
    <tr><td style="font-size:12px">Subtotal</td><td style="text-align:right;font-size:12px">${fmt(bill.subtotal)}</td></tr>
    ${isAU
      ? (bill.tax_amount ? `<tr><td style="font-size:12px">GST (10%)</td><td style="text-align:right;font-size:12px">${fmt(bill.tax_amount)}</td></tr>` : '')
      : `${bill.cgst_amount || bill.cgst ? `<tr><td style="font-size:12px">CGST</td><td style="text-align:right;font-size:12px">${fmt(bill.cgst_amount || bill.cgst)}</td></tr>` : ''}${bill.sgst_amount || bill.sgst ? `<tr><td style="font-size:12px">SGST</td><td style="text-align:right;font-size:12px">${fmt(bill.sgst_amount || bill.sgst)}</td></tr>` : ''}`
    }
    ${bill.service_charge ? `<tr><td style="font-size:12px">Service Charge</td><td style="text-align:right;font-size:12px">${fmt(bill.service_charge)}</td></tr>` : ''}
    ${bill.discount_amount ? `<tr><td style="font-size:12px">Discount</td><td style="text-align:right;font-size:12px">-${fmt(bill.discount_amount)}</td></tr>` : ''}
    <tr class="total"><td>TOTAL</td><td style="text-align:right">${fmt(bill.grand_total || bill.total_amount)}</td></tr>
  </table>
  <div class="line"></div>
  ${!isAU && outlet.fssai ? `<p class="footer">FSSAI: ${outlet.fssai}</p>` : ''}
  <p class="footer">Thank you! Visit Again 🙏</p>
  <script>window.onload=()=>window.print()</script>
  </body></html>`
}

/**
 * Generates a KOT HTML for browser print fallback.
 */
function generateKOTHTML(kot) {
  const items = kot.items || []
  const itemRows = items.map(i => `
    <tr>
      <td style="font-size:14px;padding:4px 0;font-weight:bold">${i.quantity}x  ${i.menu_item_name || i.name}</td>
    </tr>
    ${i.variant_name ? `<tr><td style="font-size:12px;padding-left:16px;color:#555">↳ ${i.variant_name}</td></tr>` : ''}
    ${i.notes ? `<tr><td style="font-size:12px;padding-left:16px;color:#555">Note: ${i.notes}</td></tr>` : ''}`
  ).join('')

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>KOT ${kot.kot_number}</title>
  <style>
    body { font-family: 'Courier New', monospace; max-width: 280px; margin: 0 auto; padding: 16px; }
    h2 { text-align: center; font-size: 16px; margin: 0 0 4px; }
    .line { border-top: 2px dashed #000; margin: 8px 0; }
    table { width: 100%; }
    @media print { body { margin: 0; } }
  </style></head><body>
  <h2>KITCHEN ORDER TICKET</h2>
  <div class="line"></div>
  <p style="margin:2px 0">Table : <b>${kot.table_number || 'Takeaway'}</b></p>
  <p style="margin:2px 0">KOT # : <b>${kot.kot_number}</b></p>
  <p style="margin:2px 0">Time  : ${new Date().toLocaleTimeString('en-IN')}</p>
  <div class="line"></div>
  <table><tbody>${itemRows}</tbody></table>
  <div class="line"></div>
  <script>window.onload=()=>window.print()</script>
  </body></html>`
}

// ─────────────────────────────────────
// LOCAL ENGINE DISPATCH
// Bridge (SQLite) when present; localStorage engine otherwise. A bridge
// channel that does not exist falls back to the local engine; a real DB
// error surfaces (split-brain writes would be worse than an honest error).
// ─────────────────────────────────────
const bridgeMissing = (err) => /no handler|not a function|outside electron/i.test(err?.message || '');

async function local(bridgeFn, storeFn) {
  if (hasDesktopBridge()) {
    try { return await bridgeFn(); }
    catch (err) { if (!bridgeMissing(err)) throw err; }
  }
  return storeFn();
}

function cachedOutlet(outletId) {
  const fromStore = store.getCachedOutlet(outletId);
  if (fromStore) return fromStore;
  try {
    const u = JSON.parse(localStorage.getItem('user') || 'null');
    const outlet = u?.outlet || (u?.outlet_id ? {
      id: u.outlet_id, name: u.outlet_name, gstin: u.gstin,
      country_code: u.country_code, region: u.region, currency: u.currency,
    } : null);
    if (outlet) store.cacheOutlet(outlet);
    return outlet;
  } catch { return null; }
}

async function printBillLocal(billData) {
  if (hasDesktopBridge() && window.electron.printBill) {
    const r = await window.electron.printBill(billData).catch((e) => ({ success: false, error: e.message }));
    if (r?.success) return { ok: true, via: 'thermal' };
    try {
      await window.electron.printReceiptHTML(generateReceiptHTML(billData), `Bill ${billData.invoice_number || ''}`);
      return { ok: true, via: 'desktop-dialog' };
    } catch (e) { return { ok: false, via: 'thermal', error: r?.error || e.message }; }
  }
  try {
    await PrintService.printBill(billData, billData.outlet || {});
    return { ok: true, via: 'browser' };
  } catch (e) { return { ok: false, via: 'browser', error: e.message }; }
}

async function printKOTLocal(kotData) {
  if (hasDesktopBridge() && window.electron.printKOT) {
    const r = await window.electron.printKOT(kotData).catch((e) => ({ success: false, error: e.message }));
    if (r?.success) return { ok: true, via: 'thermal' };
    try {
      await window.electron.printReceiptHTML(generateKOTHTML(kotData), `KOT ${kotData.kot_number || ''}`);
      return { ok: true, via: 'desktop-dialog' };
    } catch (e) { return { ok: false, via: 'thermal', error: r?.error || e.message }; }
  }
  try {
    await PrintService.printKOT(
      { order_number: kotData.kot_number, table: { table_number: kotData.table_number ?? 'Takeaway' } },
      kotData.items || [], null, {},
    );
    return { ok: true, via: 'browser' };
  } catch (e) { return { ok: false, via: 'browser', error: e.message }; }
}

// ─────────────────────────────────────
// HYBRID API
// ─────────────────────────────────────
export const hybridAPI = {
  isOffline: () => isOfflineMode(),
  hasBridge: () => hasDesktopBridge(),

  async getMenu(outletId) {
    if (hasDesktopBridge()) {
      const menu = await local(() => invoke('db-get-menu', outletId), () => store.getCachedMenu(outletId));
      if (menu?.items?.length) { store.cacheMenu(outletId, menu); return menu; }
      if (!isOfflineMode()) await this.syncMenuFromCloud(outletId).catch(() => {});
      const retry = await local(() => invoke('db-get-menu', outletId), () => store.getCachedMenu(outletId));
      if (retry) return retry;
      throw new Error('Menu is not cached on this device yet — connect to the internet once so it can download.');
    }
    if (!isOfflineMode()) {
      try {
        const [catRes, itemRes] = await Promise.all([
          api.get('/menu/categories', { params: { outlet_id: outletId } }),
          api.get('/menu/items', { params: { outlet_id: outletId, limit: 5000 } }),
        ]);
        const menu = { categories: listOf(catRes, 'categories'), items: listOf(itemRes, 'items') };
        store.cacheMenu(outletId, menu);
        return menu;
      } catch (err) { if (!isNetworkError(err)) throw err; }
    }
    const cached = store.getCachedMenu(outletId);
    if (cached) return cached;
    throw new Error('Offline and no cached menu on this device — connect once to download the menu.');
  },

  async getTables(outletId) {
    if (hasDesktopBridge()) {
      const tables = await invoke('db-get-tables', outletId).catch((e) => { if (bridgeMissing(e)) return null; throw e; });
      if (tables?.length) return tables;
      if (!isOfflineMode()) await this.syncTablesFromCloud(outletId).catch(() => {});
      const retry = await invoke('db-get-tables', outletId).catch(() => null);
      if (retry?.length) return retry;
      return store.getCachedTables(outletId);
    }
    if (!isOfflineMode()) {
      try {
        const res = await api.get('/orders/tables', { params: { outlet_id: outletId } });
        const tables = listOf(res, 'tables');
        store.cacheTables(outletId, tables);
        return tables;
      } catch (err) { if (!isNetworkError(err)) throw err; }
    }
    return store.getCachedTables(outletId);
  },

  /**
   * Tables with their live status and open orders, for the Tables screen.
   * Online this is the cloud list. Without the cloud, zones and positions come
   * from the last cloud list, and status and orders from this device.
   * @param {string} outletId
   * @returns {Promise<object[]>}
   */
  async getLiveTables(outletId) {
    if (!isOfflineMode()) {
      try {
        const res = await api.get('/kitchen/tables', { params: { outlet_id: outletId } });
        const tables = listOf(res, 'tables');
        store.cacheTables(outletId, tables);
        return tables;
      } catch (err) { if (!isNetworkError(err)) throw err; }
    }
    const cached = store.getCachedTables(outletId) || [];
    const device = hasDesktopBridge()
      ? await invoke('db-get-tables', outletId)
      : cached;
    const known = new Map(cached.map((t) => [t.id, t]));
    return (device || []).map((t) => ({
      ...known.get(t.id), ...t,
      seating_capacity: t.seating_capacity ?? t.capacity ?? known.get(t.id)?.seating_capacity,
    }));
  },

  /**
   * Changes a table's status. Without internet it takes effect on this device
   * at once and is queued for the cloud. Freeing is queued as "mark-free",
   * which the server ignores if the table has been seated again by then.
   */
  async setTableStatus(outletId, tableId, status) {
    const statusUrl = `/kitchen/tables/${tableId}/status`;
    const queued = status === 'available'
      ? { method: 'POST', url: `/kitchen/tables/${tableId}/mark-free`, body: {} }
      : { method: 'PATCH', url: statusUrl, body: { status } };
    const result = await offlineWrite({ ...queued, apiCall: () => api.patch(statusUrl, { status }) });
    if (result?.__offline) {
      if (hasDesktopBridge()) await invoke('db-update-table-status', tableId, status);
      else store.setCachedTableStatus(outletId, tableId, status);
    }
    return result;
  },

  async createOrder(data) {
    const payload = { ...data, customer_name: data.customer_name || data.customer?.full_name || null,
                      customer_phone: data.customer_phone || data.customer?.phone || null };
    return local(async () => {
      const id = await invoke('db-create-order', payload);
      if (payload.table_id) await invoke('db-update-table-status', payload.table_id, 'occupied');
      const created = await invoke('db-get-order', id).catch(() => null);
      return created || { id, ...payload, __offline: true };
    }, () => store.createOrder(payload));
  },

  /**
   * One order with its items. Online, the cloud copy wins because another
   * terminal may have changed the order; the device's copy is used when it
   * holds changes that are not uploaded yet, or when the cloud can't answer.
   */
  async getOrder(orderId) {
    const webCopy = store.getOrder(orderId);
    const found = isOfflineMode() || hasDesktopBridge()
      ? await local(() => invoke('db-get-order', orderId), () => webCopy)
      : null;
    if (found && (isOfflineMode() || Number(found.synced) === 0)) return found;
    if (isOfflineMode()) throw new Error('Order not found on this device (offline).');
    try {
      const res = await api.get(`/orders/${orderId}`);
      const order = res.data?.data ?? res.data;
      if (order) store.seedOrder(order);
      return order;
    } catch (err) {
      const fallback = found || webCopy;
      if (isNetworkError(err) && fallback) return fallback;
      throw err;
    }
  },

  async getOrderByTable(tableId, outletId) {
    if (isOfflineMode() || hasDesktopBridge()) {
      return local(() => invoke('db-get-order-by-table', tableId, outletId),
                   () => store.getOrderByTable(tableId, outletId));
    }
    const res = await api.get('/orders', { params: { table_id: tableId, outlet_id: outletId, status: 'active' } });
    return listOf(res, 'orders')[0] || null;
  },

  async addOrderItem(itemData) {
    return local(() => invoke('db-add-order-item', itemData), () => store.addOrderItem(itemData));
  },

  async generateKOT(orderId) {
    const result = await local(async () => {
      const pendingItems = await invoke('db-get-pending-items', orderId);
      if (!pendingItems?.length) return { success: false, error: 'No pending items to send to kitchen.' };
      const order = await invoke('db-get-order', orderId);
      const kotData = {
        order_id: orderId, outlet_id: order.outlet_id, kot_number: `KOT-${Date.now()}`,
        table_number: order.table_number, source: order.source || 'pos',
        items_count: pendingItems.length, printed_at: new Date().toISOString(),
      };
      const kotId = await invoke('db-create-kot', kotData, pendingItems.map((i) => ({
        order_item_id: i.id, menu_item_name: i.menu_item_name, quantity: i.quantity,
        notes: i.notes || null, addons: i.variant_name || null,
      })));
      return { success: true, kot_id: kotId, kot_number: kotData.kot_number,
               items_count: pendingItems.length, kot: { ...kotData, items: pendingItems } };
    }, () => store.createKOT(orderId));
    if (result?.success && result.kot) {
      result.print = await printKOTLocal(result.kot);
    }
    return result;
  },

  async generateBill(orderId) {
    const bill = await local(async () => {
      const order = await invoke('db-get-order', orderId);
      if (!order) throw new Error('Order not found on this device (offline).');
      const outlet = await invoke('db-get-outlet', order.outlet_id).catch(() => cachedOutlet(order.outlet_id));
      let invoiceNumber = order.invoice_number;
      if (!invoiceNumber) {
        try { invoiceNumber = await invoke('db-next-invoice-number', order.outlet_id); }
        catch { invoiceNumber = generateInvoiceNumber(outlet); }
        await invoke('db-update-order-status', orderId, 'billed', {
          invoice_number: invoiceNumber, billed_at: new Date().toISOString(),
        });
      }
      const fresh = await invoke('db-get-order', orderId).catch(() => order);
      return { success: true, ...fresh, invoice_number: invoiceNumber, outlet, __offline: true };
    }, () => ({ success: true, ...store.generateBill(orderId) }));
    bill.print = await printBillLocal(bill);
    return bill;
  },

  /**
   * Record payment locally. Validates tender vs balance in the local engine
   * (browser) — bridge path keeps desktop behaviour. Part payments keep the
   * order open and return balance_due; splits must sum to the amount.
   */
  async processPayment(orderId, paymentData) {
    const method = String(paymentData.method || 'cash').toLowerCase();
    if (method === 'due') {
      throw new Error('Due/credit cannot be recorded offline — it needs the server ledger. Take cash/UPI or reconnect.');
    }
    const splits = paymentData.splits || [];
    if (splits.length) {
      const splitP = splits.reduce((s, x) => s + store.toPaise(x.amount), 0);
      if (paymentData.amount != null && splitP !== store.toPaise(paymentData.amount)) {
        throw new Error('Split amounts do not add up to the payment amount.');
      }
    }
    return local(async () => {
      const isTerminal = ['card', 'upi', 'eftpos', 'card_pine_labs', 'upi_razorpay'].includes(method);
      const result = await invoke('db-record-payment', orderId, {
        method,
        amount: paymentData.amount,
        splits,
        tip: paymentData.tip ?? paymentData.tip_amount ?? null,
        note: paymentData.payment_note || paymentData.note
          || (isTerminal ? 'offline_captured_on_terminal' : null),
      });
      if (method === 'cash') window.electron.openCashDrawer?.().catch(() => {});
      return { ...result, __offline: true };
    }, () => store.processPayment(orderId, { ...paymentData, method }));
  },

  async getKitchenKOTs(outletId) {
    return local(async () => {
      const r = await invoke('db-get-kitchen-kots', outletId);
      return Array.isArray(r) ? r : [];
    }, () => store.listKOTs(outletId).filter((k) => !['completed', 'served', 'cancelled'].includes(k.status)));
  },

  async transferTable(orderId, newTableId, tableNumber) {
    return local(() => invoke('db-transfer-table', orderId, newTableId),
                 () => store.transferTable(orderId, newTableId, tableNumber));
  },
  async mergeOrders(sourceOrderId, targetOrderId) {
    return local(() => invoke('db-merge-orders', sourceOrderId, targetOrderId),
                 () => store.mergeOrders(sourceOrderId, targetOrderId));
  },
  async splitOrder(orderId, payload) {
    const itemIds = payload?.items || payload?.item_ids || [];
    return local(() => invoke('db-split-order', orderId, payload),
                 () => store.splitOrder(orderId, itemIds));
  },
  async voidOrder(orderId, reason) {
    return local(() => invoke('db-void-order', orderId, reason),
                 () => store.voidOrder(orderId, reason));
  },
  async voidItem(orderId, itemId) {
    return local(() => invoke('db-void-item', orderId, itemId),
                 () => store.voidItem(orderId, itemId));
  },
  async applyDiscount(orderId, d) {
    return local(() => invoke('db-apply-discount', orderId, d),
                 () => store.applyDiscount(orderId, d));
  },
  async compOrder(orderId) {
    return local(() => invoke('db-comp-order', orderId),
                 () => store.applyDiscount(orderId, { type: 'percentage', value: 100, reason: 'Complimentary' }));
  },
  async updateNotes(orderId, notes) {
    return local(() => invoke('db-update-notes', orderId, notes),
                 () => store.updateOrderStatus(orderId, store.getOrder(orderId)?.status || 'created', { notes }));
  },
  async updateCovers(orderId, n) {
    return local(() => invoke('db-update-covers', orderId, n),
                 () => store.updateOrderStatus(orderId, store.getOrder(orderId)?.status || 'created', { covers: n }));
  },
  async addGratuity(orderId, amount) {
    return local(() => invoke('db-add-gratuity', orderId, amount),
                 () => store.addGratuity(orderId, amount));
  },
  async updateKotStatus(kotId, status) {
    return local(() => invoke('db-update-kot-status', kotId, status),
                 () => store.updateKotStatus(kotId, status));
  },
  async updateKotItemStatus(kotId, itemId, status) {
    return local(() => invoke('db-update-kot-item-status', kotId, itemId, status),
                 () => store.updateKotStatus(kotId, status));
  },

  async getOrders(outletId, filters = {}) {
    if (isOfflineMode() || hasDesktopBridge()) {
      return local(() => invoke('db-get-orders', outletId, filters),
                   () => store.listOrders(outletId, filters));
    }
    try {
      const res = await api.get('/orders', { params: { outlet_id: outletId, ...filters } });
      const rows = listOf(res, 'orders');
      rows.forEach((o) => store.seedOrder(o));
      const localPending = store.unsyncedOrders(outletId);
      const seen = new Set(rows.map((o) => o.id));
      return [...localPending.filter((o) => !seen.has(o.id)), ...rows];
    } catch (err) {
      if (isNetworkError(err)) return store.listOrders(outletId, filters);
      throw err;
    }
  },

  async searchCustomers(outletId, query) {
    if (isOfflineMode() || hasDesktopBridge()) {
      const rows = await local(() => invoke('db-search-customers', outletId, query),
                               () => store.searchCustomers(outletId, query));
      return Array.isArray(rows) ? rows : [];
    }
    try {
      const res = await api.get('/customers', { params: { outlet_id: outletId, search: query } });
      const rows = listOf(res, 'customers');
      if (rows.length) store.cacheCustomers(outletId, rows);
      return rows;
    } catch (err) {
      if (isNetworkError(err)) return store.searchCustomers(outletId, query);
      throw err;
    }
  },

  async createCustomer(data) {
    if (isOfflineMode() || hasDesktopBridge()) {
      return local(() => invoke('db-create-customer', data), () => store.createCustomer(data));
    }
    try {
      const res = await api.post('/customers', data);
      return res.data?.data ?? res.data;
    } catch (err) {
      if (isNetworkError(err)) return store.createCustomer(data);
      throw err;
    }
  },

  async eodSummary(outletId, date) {
    return local(() => invoke('db-eod-summary', outletId, date),
                 () => store.eodSummary(outletId, date));
  },

  async getUnsyncedCount() {
    let bridgeCount = 0;
    if (hasDesktopBridge()) {
      bridgeCount = await invoke('db-unsynced-count').catch(() => 0);
      const outbox = await window.electron.outboxPendingCount?.().catch(() => 0);
      bridgeCount += Number(outbox) || 0;
    }
    return (Number(bridgeCount) || 0) + store.unsyncedCount();
  },

  /** Flush local queue (browser) and/or kick the desktop sync engine. */
  async flushQueue() {
    const results = await store.flushQueue(api);
    if (hasDesktopBridge()) {
      let oid = null;
      try { oid = JSON.parse(localStorage.getItem('user') || 'null')?.outlet_id || null; } catch { /* ignore */ }
      await window.electron.syncNow?.(oid).catch(() => {});
    }
    return results;
  },

  async syncMenuFromCloud(outletId) {
    const [catRes, itemRes] = await Promise.all([
      api.get('/menu/categories', { params: { outlet_id: outletId } }),
      api.get('/menu/items', { params: { outlet_id: outletId, limit: 5000 } }),
    ]);
    const menu = { categories: listOf(catRes, 'categories'), items: listOf(itemRes, 'items') };
    store.cacheMenu(outletId, menu);
    cachedOutlet(outletId);
    if (hasDesktopBridge()) await invoke('db-save-menu-sync', menu.categories, menu.items).catch(() => {});
    return menu;
  },

  async syncTablesFromCloud(outletId) {
    const res = await api.get('/orders/tables', { params: { outlet_id: outletId } });
    const tables = listOf(res, 'tables');
    store.cacheTables(outletId, tables);
    if (hasDesktopBridge()) await invoke('db-save-tables-sync', tables).catch(() => {});
    return tables;
  },
}

export default hybridAPI
