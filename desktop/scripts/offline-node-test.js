/**
 * Node-level OFFLINE test for the desktop shell (no Electron binary needed).
 *
 * Mocks `electron` (app.getPath -> throwaway dir, BrowserWindow -> none) and
 * `better-sqlite3` (backed by Node's built-in node:sqlite with the same
 * prepare/run/get/all/transaction surface, including better-sqlite3's
 * "missing named parameter" throw). Then exercises the REAL production
 * modules: localDB + syncEngine, including a true restart (child process
 * reopening the same DB file) and mock-fetch sync cycles.
 *
 * Run from desktop/:  npm run test:offline:node
 * Exit 0 = all passed, 1 = a check failed.
 */
const Module = require('module');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

class BetterSqliteShim {
  constructor(file) { this.db = new DatabaseSync(file); }
  pragma(sql) {
    try { return this.db.prepare(`PRAGMA ${sql}`).all(); }
    catch (_) { this.db.exec(`PRAGMA ${sql}`); return []; }
  }
  exec(sql) { return this.db.exec(sql); }
  prepare(sql) {
    const stmt = this.db.prepare(sql);
    const named = [...new Set(
      [...sql.matchAll(/@([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]),
    )];
    const wrap = (fn) => (...args) => {
      if (named.length && args[0] && typeof args[0] === 'object') {
        for (const name of named) {
          if (!(name in args[0])) throw new Error(`Missing named parameter "${name}"`);
          if (args[0][name] === undefined) throw new Error(`Bind parameter "${name}" is undefined`);
        }
      }
      const result = fn(...args);
      const plain = (o) => (o && typeof o === 'object' && !Array.isArray(o) ? { ...o } : o);
      return Array.isArray(result) ? result.map(plain) : plain(result);
    };
    return {
      run: wrap(stmt.run.bind(stmt)),
      get: wrap(stmt.get.bind(stmt)),
      all: wrap(stmt.all.bind(stmt)),
    };
  }
  transaction(fn) {
    return (...args) => {
      // Nested transactions (recompute inside updateStatus etc.) use savepoints.
      const nested = this.db.isTransaction;
      this.db.exec(nested ? 'SAVEPOINT shim_sp' : 'BEGIN');
      try {
        const result = fn(...args);
        this.db.exec(nested ? 'RELEASE shim_sp' : 'COMMIT');
        return result;
      } catch (e) {
        try {
          this.db.exec(nested ? 'ROLLBACK TO shim_sp' : 'ROLLBACK');
          if (nested) this.db.exec('RELEASE shim_sp');
        } catch (_) { /* already rolled back */ }
        throw e;
      }
    };
  }
  close() { this.db.close(); }
}

const userData = process.env.MSRM_OFFLINE_TEST_DIR
  || fs.mkdtempSync(path.join(os.tmpdir(), 'msrm-offline-node-'));
fs.mkdirSync(userData, { recursive: true });

const originalLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'electron') {
    return {
      app: { getPath: () => userData },
      BrowserWindow: { getAllWindows: () => [] },
    };
  }
  if (request === 'better-sqlite3') return BetterSqliteShim;
  return originalLoad.call(this, request, ...rest);
};

const db = require(path.join(__dirname, '..', 'src', 'database', 'localDB'));
const sync = require(path.join(__dirname, '..', 'src', 'sync', 'syncEngine'));
const {
  OutletDB, MenuDB, TableDB, OrderDB, KotDB, CustomerDB,
  OutboxDB, SettingsDB, computeTotals, resolveTaxConfig,
  nextOfflineInvoiceNumber, closeDB, localDateKey,
} = db;

const OUT = '11111111-1111-4111-8111-111111111111';
const TABLE = '22222222-2222-4222-8222-222222222222';
let fails = 0;
let total = 0;
function check(name, fn) {
  total += 1;
  try {
    const ok = fn();
    console.log(`  ${ok ? '✅' : '❌'} ${name}`);
    if (!ok) fails += 1;
  } catch (e) {
    console.log(`  ❌ ${name} — ${e.message}`);
    fails += 1;
  }
}
async function checkAsync(name, fn) {
  total += 1;
  try {
    const ok = await fn();
    console.log(`  ${ok ? '✅' : '❌'} ${name}`);
    if (!ok) fails += 1;
  } catch (e) {
    console.log(`  ❌ ${name} — ${e.message}`);
    fails += 1;
  }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ── Restart-verify phase (child process, same DB file) ──────────────────────
if (process.env.MSRM_OFFLINE_TEST_PHASE === 'verify') {
  console.log('── restart verify (new process, same DB) ──');
  check('cached login/session settings survive restart', () => SettingsDB.get('token') === 'test-token'
    && SettingsDB.get('outlet_id') === OUT);
  check('menu + variants/addons survive restart', () => {
    const items = MenuDB.getItems(OUT);
    const thali = items.find((i) => i.id === 'm1');
    return thali && thali.variants.length === 1 && thali.addons.length === 1
      && thali.addons[0].addon_group.name === 'Extras';
  });
  check('offline order + KOT + customer survive restart', () => {
    const orders = OrderDB.getAll(OUT, {});
    const paid = orders.find((o) => o.status === 'paid' && o.gratuity === 50);
    return paid && paid.payment_splits
      && KotDB.getForOrder(paid.id).length === 1
      && CustomerDB.search(OUT, 'Jane').length === 1;
  });
  check('table occupancy survives restart', () => {
    const t = TableDB.getAll(OUT).find((row) => row.id === TABLE);
    return t && t.status === 'occupied';
  });
  check('invoice sequence does not reuse numbers after restart', () => {
    const before = SettingsDB.get('invoice_before_restart');
    const next = nextOfflineInvoiceNumber(OutletDB.get(OUT));
    return before && next !== before;
  });
  check('EOD after restart still reconciles split legs', () => {
    const eod = OrderDB.eodSummary(OUT, localDateKey());
    const cash = eod.by_payment_method.find((m) => m.method === 'cash');
    const upi = eod.by_payment_method.find((m) => m.method === 'upi');
    return cash && upi && cash.amount === 180 && upi.amount === 290
      && eod.collected === 470; // split bill 130+130, part-paid bill 50+160
  });
  closeDB();
  process.exit(fails ? 1 : 0);
}

// ── Main phase ───────────────────────────────────────────────────────────────
async function main() {
  console.log('── money (paise-exact) ──');
  check('IN 5%: 33.33x3 subtotal/tax/round-off exact', () => {
    const t = computeTotals(99.99, 0, resolveTaxConfig({ gst_rate: 5 }));
    return t.subtotal === 99.99 && t.tax === 5 && t.cgst === 2.5
      && t.sgst === 2.5 && t.total === 105 && t.round_off === 0.01;
  });
  check('AU inclusive 10%: tax carved out, total unchanged', () => {
    const t = computeTotals(110, 0, resolveTaxConfig({ country_code: 'AU' }));
    return t.tax === 10 && t.total === 110 && t.cgst === 0;
  });
  check('service charge included in total (backend reconciliation)', () => {
    const t = computeTotals(360, 0, resolveTaxConfig({ gst_rate: 5 }), 30);
    return t.total === 408
      && Math.round((360 - 0 + t.tax + 30 + t.round_off) * 100) === 40800;
  });
  check('discount clamped to subtotal', () => {
    const t = computeTotals(100, 150, resolveTaxConfig({ gst_rate: 5 }));
    return t.discount === 100 && t.total === 0;
  });

  console.log('── caches (menu/tables/customers/outlet) ──');
  OutletDB.save({ id: OUT, name: 'Test Cafe', code: 'TST', country_code: 'IN', gst_rate: 5 });
  SettingsDB.set('token', 'test-token');
  SettingsDB.set('outlet_id', OUT);
  check('sparse cloud menu rows cache without throwing', () => {
    MenuDB.saveMenuFromSync(
      [{ id: 'c1', outlet_id: OUT, name: 'Mains' }],
      [{
        id: 'm1', outlet_id: OUT, category_id: 'c1', name: 'Thali', price: 100,
        variants: [{ id: 'v1', name: 'Large', price_addition: 50 }],
        addons: [{ id: 'a1', name: 'Extra roti', price: 20, addon_group: { id: 'g1', name: 'Extras' } }],
      }],
    );
    const item = MenuDB.getItems(OUT)[0];
    return item.variants[0].name === 'Large'
      && item.addons[0].addon_group.name === 'Extras';
  });
  check('cloud-deleted menu item is pruned from cache', () => {
    MenuDB.saveMenuFromSync(
      [{ id: 'c1', outlet_id: OUT, name: 'Mains' }],
      [{ id: 'm2', outlet_id: OUT, category_id: 'c1', name: 'Dosa', price: 80 }],
    );
    const ids = MenuDB.getItems(OUT).map((i) => i.id);
    // restore m1 for later checks
    MenuDB.saveMenuFromSync(
      [{ id: 'c1', outlet_id: OUT, name: 'Mains' }],
      [{
        id: 'm1', outlet_id: OUT, category_id: 'c1', name: 'Thali', price: 100,
        variants: [{ id: 'v1', name: 'Large', price_addition: 50 }],
        addons: [{ id: 'a1', name: 'Extra roti', price: 20, addon_group: { id: 'g1', name: 'Extras' } }],
      }],
    );
    return eq(ids, ['m2']);
  });
  check('cloud customers without outlet_id cache via fallback', () => {
    CustomerDB.saveFromSync(
      [{ id: 'cloud-cust-1', full_name: 'Cloud Cust', phone: '9000000001' }], OUT,
    );
    return CustomerDB.search(OUT, 'Cloud').length === 1;
  });
  TableDB.saveFromSync([
    { id: TABLE, outlet_id: OUT, table_number: 5, capacity: 4 },
    { id: 't-gone', outlet_id: OUT, table_number: 6, capacity: 2 },
  ]);
  check('cloud-deleted table pruned', () => {
    TableDB.saveFromSync([{ id: TABLE, outlet_id: OUT, table_number: 5, capacity: 4 }]);
    return TableDB.getAll(OUT).length === 1;
  });

  console.log('── offline order / KOT / bill / payment ──');
  const orderId = OrderDB.create({
    outlet_id: OUT, table_id: TABLE, table_number: 5, order_type: 'dine_in',
    items: [{
      menu_item_id: 'm1', menu_item_name: 'Thali', unit_price: 100, quantity: 3,
      addons: [{ price: 20, quantity: 1 }],
    }],
  });
  check('order totals: subtotal 360 tax 18 total 378', () => {
    const o = OrderDB.getById(orderId);
    return o.subtotal === 360 && o.tax_amount === 18 && o.total_amount === 378;
  });
  check('create seizes table atomically', () => TableDB.getAll(OUT)[0].status === 'occupied');
  check('duplicate create with same client id is idempotent', () => {
    const again = OrderDB.create({ id: orderId, outlet_id: OUT, items: [] });
    return again === orderId && OrderDB.getById(orderId).items.length === 1;
  });
  check('sync payload addon_total reconciles qty*unit+addon=line', () => {
    const payload = sync.toSyncPayload(OrderDB.getById(orderId));
    const it = payload.items[0];
    return it.addon_total === 60 && it.total_price === 360
      && 3 * it.unit_price + it.addon_total === it.total_price;
  });
  const kotId = KotDB.create(
    {
      order_id: orderId, outlet_id: OUT, kot_number: 'KOT-1', table_number: 5,
      source: 'pos', items_count: 1,
    },
    [{ order_item_id: OrderDB.getById(orderId).items[0].id, menu_item_name: 'Thali', quantity: 3 }],
  );
  check('KOT create marks items sent in same transaction', () => OrderDB.getPendingItems(orderId).length === 0
    && KotDB.getActiveForOutlet(OUT).length === 1);
  check('duplicate KOT id does not duplicate kitchen ticket', () => KotDB.create(
    { id: kotId, order_id: orderId, outlet_id: OUT, kot_number: 'KOT-1' }, [],
  ) === kotId && KotDB.getForOrder(orderId).length === 1);

  // Paid split order for EOD/restart: 200 + 5% tax = 210, +50 tip = 260.
  const paidId = OrderDB.create({
    outlet_id: OUT, order_type: 'takeaway',
    items: [{ menu_item_name: 'Y', unit_price: 200, quantity: 1 }],
  });
  OrderDB.addGratuity(paidId, 50);
  KotDB.create(
    { order_id: paidId, outlet_id: OUT, kot_number: 'KOT-2', source: 'pos', items_count: 1 },
    [{ menu_item_name: 'Y', quantity: 1 }],
  );
  check('split legs that do not sum to total are rejected', () => {
    try {
      OrderDB.updateStatus(paidId, 'paid', {
        payment_method: 'split',
        payment_splits: JSON.stringify([{ method: 'cash', amount: 100 }]),
      });
      return false;
    } catch (e) {
      return /do not sum/.test(e.message)
        && OrderDB.getById(paidId).status !== 'paid';
    }
  });
  OrderDB.updateStatus(paidId, 'paid', {
    payment_method: 'split',
    payment_splits: JSON.stringify([
      { method: 'cash', amount: 130 }, { method: 'upi', amount: 130 },
    ]),
    invoice_number: nextOfflineInvoiceNumber(OutletDB.get(OUT)),
    billed_at: new Date().toISOString(),
  });
  SettingsDB.set('invoice_before_restart', OrderDB.getById(paidId).invoice_number);
  check('split payment + tip persisted', () => {
    const o = OrderDB.getById(paidId);
    return o.status === 'paid' && o.gratuity === 50
      && JSON.parse(o.payment_splits).length === 2;
  });
  check('payload folds tip into service_charge so backend validator reconciles', () => {
    const p = sync.toSyncPayload(OrderDB.getById(paidId));
    const expected = p.subtotal - p.discount_amount + p.tax_amount
      + (p.service_charge || 0) + p.round_off;
    return Math.abs(expected - p.total_amount) < 0.005 && p.tip_amount === 50
      && p.payment_splits.length === 2;
  });
  // Part payments: 200 + 5% tax = 210.
  const partId = OrderDB.create({
    outlet_id: OUT, order_type: 'takeaway',
    items: [{ menu_item_name: 'P', unit_price: 200, quantity: 1 }],
  });
  check('part payment keeps the order open and returns the balance', () => {
    const r = OrderDB.recordPayment(partId, { method: 'cash', amount: 50 });
    const o = OrderDB.getById(partId);
    return r.closed === false && r.balance_due === 160 && o.status !== 'paid' && o.synced === 0;
  });
  check('paying more than the balance is refused', () => {
    try { OrderDB.recordPayment(partId, { method: 'cash', amount: 210 }); return false; }
    catch (e) { return /exceeds balance/.test(e.message) && OrderDB.getById(partId).status !== 'paid'; }
  });
  check('mirroring the cloud does not lose a tender it has not booked', () => {
    OrderDB.markSynced(partId);
    OrderDB.saveFromSync([{ id: partId, outlet_id: OUT, status: 'confirmed', subtotal: 200, total_tax: 10, grand_total: 210, payments: [] }]);
    return JSON.parse(OrderDB.getById(partId).payment_splits).length === 1;
  });
  check('tenders booked in the cloud count towards the balance but are not re-sent', () => {
    OrderDB.saveFromSync([{ id: partId, outlet_id: OUT, status: 'confirmed', subtotal: 200, total_tax: 10, grand_total: 210, payments: [{ id: 'c1', method: 'cash', amount: '50.00', status: 'success' }] }]);
    const r = OrderDB.recordPayment(partId, { method: 'upi', amount: 160 });
    const sent = sync.toSyncPayload(OrderDB.getById(partId)).payment_splits;
    return r.closed && OrderDB.getById(partId).status === 'paid'
      && sent.length === 1 && sent[0].amount === 160 && !!sent[0].id;
  });
  check('a paid order cannot be paid again', () => {
    try { OrderDB.recordPayment(partId, { amount: 1 }); return false; } catch (e) { return /already paid/.test(e.message); }
  });
  check('comp order syncs as percentage/100 (not Joi-rejected comp)', () => {
    const compId = OrderDB.create({
      outlet_id: OUT, order_type: 'takeaway',
      items: [{ menu_item_name: 'X', unit_price: 50, quantity: 1 }],
    });
    OrderDB.compOrder(compId);
    const p = sync.toSyncPayload(OrderDB.getById(compId));
    return p.discount_type === 'percentage' && p.discount_value === 100
      && p.total_amount === 0;
  });
  check('cancel_reason alias stored + sent in payload', () => {
    const cancelId = OrderDB.create({
      outlet_id: OUT, order_type: 'takeaway',
      items: [{ menu_item_name: 'Z', unit_price: 10, quantity: 1 }],
    });
    OrderDB.updateStatus(cancelId, 'cancelled', { cancel_reason: 'guest left' });
    const p = sync.toSyncPayload(OrderDB.getById(cancelId));
    return p.cancel_reason === 'guest left' && !!p.cancelled_at;
  });
  check('KOT ready after order synced re-flags order for upload', () => {
    OrderDB.markSynced(orderId, 'CLOUD-1');
    KotDB.updateKotStatus(kotId, 'ready');
    return OrderDB.getById(orderId).synced === 0;
  });
  check('duplicate customer phone dedupes; remap collision merges', () => {
    const a = CustomerDB.createLocal({ outlet_id: OUT, name: 'Jane Offline', phone: '0400000000' });
    const b = CustomerDB.createLocal({ outlet_id: OUT, name: 'Jane Offline', phone: '0400000000' });
    CustomerDB.remapId(a.id, 'cloud-jane');
    return a.id === b.id && CustomerDB.search(OUT, 'Jane').length === 1;
  });
  check('outbox enqueue dedupes by uuid', () => {
    const first = OutboxDB.enqueue({ uuid: 'dup-uuid', method: 'POST', url: '/menu/categories', body: { name: 'A' } });
    const second = OutboxDB.enqueue({ uuid: 'dup-uuid', method: 'POST', url: '/menu/categories', body: { name: 'A' } });
    return first === second
      && OutboxDB.pending().filter((r) => r.uuid === 'dup-uuid').length === 1;
  });
  check('held order keeps table occupied in floor view', () => {
    const heldId = OrderDB.create({
      outlet_id: OUT, table_id: TABLE, table_number: 5, status: 'held',
      items: [{ menu_item_name: 'H', unit_price: 10, quantity: 1 }],
    });
    const t = TableDB.getAll(OUT).find((row) => row.id === TABLE);
    OrderDB.voidOrder(heldId, 'test cleanup');
    return t.status === 'occupied' && TableDB.getAll(OUT).length === 1;
  });

  console.log('── sync engine (mock fetch) ──');
  sync.isOnline = true;
  const jsonRes = (status, body) => ({
    ok: status >= 200 && status < 300, status, json: async () => body,
  });

  await checkAsync('missing per-order result is transient, not clean success', async () => {
    const id = OrderDB.create({
      outlet_id: OUT, items: [{ menu_item_name: 'M', unit_price: 10, quantity: 1 }],
    });
    const r = sync.applyOrderResults([], new Map([[id, OrderDB.getById(id)]]), []);
    return r.synced === 0 && r.transient === 1
      && OrderDB.getById(id).sync_error === 'sync_no_result'
      && OrderDB.getById(id).sync_attempts === 0;
  });
  await checkAsync('permanent vs transient failed classification', async () => {
    const mk = () => OrderDB.create({
      outlet_id: OUT, items: [{ menu_item_name: 'M', unit_price: 10, quantity: 1 }],
    });
    const a = mk(); const b = mk();
    const byId = new Map([[a, OrderDB.getById(a)], [b, OrderDB.getById(b)]]);
    const r = sync.applyOrderResults([
      { id: a, status: 'failed', error: 'discount_amount exceeds subtotal' },
      { id: b, status: 'failed', error: 'connection terminated unexpectedly' },
    ], byId, []);
    return r.failed === 1 && r.transient === 1
      && OrderDB.getById(a).sync_attempts === 1
      && OrderDB.getById(b).sync_attempts === 0;
  });
  await checkAsync('order mutated during upload is not marked synced', async () => {
    const id = OrderDB.create({
      outlet_id: OUT, items: [{ menu_item_name: 'Race', unit_price: 10, quantity: 1 }],
    });
    const snapshot = OrderDB.getById(id);
    OrderDB.updateNotes(id, 'edited during upload');
    const r = sync.applyOrderResults(
      [{ id, status: 'synced', order_number: 'CLOUD-9' }],
      new Map([[id, snapshot]]), [],
    );
    return r.synced === 0 && r.transient === 1
      && OrderDB.getById(id).synced === 0;
  });
  await checkAsync('outbox FIFO stops at transient failure', async () => {
    OutboxDB.enqueue({ uuid: 'fifo-1', method: 'POST', url: '/menu/categories', body: {} });
    OutboxDB.enqueue({ uuid: 'fifo-2', method: 'POST', url: '/menu/items', body: {} });
    const seen = [];
    global.fetch = async (url) => {
      seen.push(url);
      return url.includes('dup-uuid') || seen.length === 1
        ? jsonRes(500, {}) : jsonRes(200, {});
    };
    // First pending row 500s -> drain must stop, later rows untouched.
    const before = OutboxDB.pendingCount();
    const r = await sync.drainOutbox();
    return r.ok === false && seen.length === 1
      && OutboxDB.pendingCount() === before;
  });
  await checkAsync('concurrent syncAll drains outbox once', async () => {
    const replayedKeys = [];
    global.fetch = async (url, opts = {}) => {
      const key = opts.headers && opts.headers['Idempotency-Key'];
      if (key) replayedKeys.push(key);
      await new Promise((resolve) => setTimeout(resolve, 10));
      return jsonRes(200, { data: { results: [] } });
    };
    sync.consecutiveFailures = 0;
    await Promise.all([sync.syncAll(OUT), sync.syncAll(OUT), sync.syncAll(OUT)]);
    sync.clearRetryTimer();
    // Each queued write replayed exactly once despite 3 concurrent triggers.
    return replayedKeys.length > 0
      && new Set(replayedKeys).size === replayedKeys.length;
  });
  await checkAsync('download refuses wrong-outlet auth/me cache', async () => {
    global.fetch = async (url) => {
      if (url.includes('/auth/me')) {
        return jsonRes(200, {
          data: {
            outlets: [
              { id: 'other-outlet', name: 'Other', country_code: 'AU' },
              { id: 'third-outlet', name: 'Third', country_code: 'AU' },
            ],
          },
        });
      }
      return jsonRes(200, { data: [] });
    };
    const ok = await sync.downloadFromCloud(OUT);
    const outlet = OutletDB.get(OUT);
    return ok === false && outlet.country_code === 'IN';
  });
  sync.isOnline = false;
  sync.clearRetryTimer();

  check('offline order items carry the price bills and split screens read', () => {
    const all = OrderDB.getAll(OUT).map((o) => OrderDB.getById(o.id)).filter((o) => o.order_items.length);
    return all.length > 0 && all.every((o) => o.order_items
      .every((i) => i.name && i.item_total != null && i.item_total === i.line_total));
  });

  check('offline order list carries the table, items and kitchen tickets', () => {
    const rows = OrderDB.getAll(OUT);
    return rows.some((o) => o._count.kots > 0 && o.order_items.length > 0)
      && rows.every((o) => (o.table_id ? o.table?.table_number === o.table_number : o.table === null));
  });

  check('offline invoice numbers keep counting on the next day', () => {
    const first = nextOfflineInvoiceNumber(OutletDB.get(OUT));
    const RealDate = Date;
    global.Date = class extends RealDate {
      constructor(...a) { super(...(a.length ? a : [RealDate.now() + 86400000])); }
    };
    let second;
    try { second = nextOfflineInvoiceNumber(OutletDB.get(OUT)); } finally { global.Date = RealDate; }
    const seq = (n) => Number(n.split('-').pop());
    return first !== second && (seq(second) === seq(first) + 1 || first.slice(0, 6) !== second.slice(0, 6));
  });

  check('every order paid offline has an invoice number', () => {
    const paid = OrderDB.getAll(OUT).filter((o) => ['paid', 'completed'].includes(o.status));
    return paid.length > 0 && paid.every((o) => o.invoice_number)
      && new Set(paid.map((o) => o.invoice_number)).size === paid.length;
  });

  check('an order sent to the kitchen offline becomes confirmed', () => OrderDB.getAll(OUT)
    .every((o) => !(o._count.kots > 0 && o.status === 'created')));

  console.log('── restart ──');
  closeDB();
  const child = spawnSync(process.execPath, [__filename], {
    env: {
      ...process.env,
      MSRM_OFFLINE_TEST_DIR: userData,
      MSRM_OFFLINE_TEST_PHASE: 'verify',
    },
    stdio: 'inherit',
  });
  check('restart child process passed', () => child.status === 0);

  console.log('─────────────────────────────────');
  console.log(fails
    ? `❌ ${fails} / ${total} checks FAILED`
    : `✅ ALL ${total} node offline checks PASSED`);
  if (!process.env.MSRM_OFFLINE_TEST_DIR) {
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch (_) { /* cleanup */ }
  }
  process.exit(fails ? 1 : 0);
}

main().catch((e) => {
  console.error('HARNESS ERROR:', e.stack || e);
  process.exit(2);
});
