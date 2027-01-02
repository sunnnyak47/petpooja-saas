/**
 * MSRM — Local SQLite Database Service
 *
 * Provides offline-first storage for all POS data using better-sqlite3.
 * Database is stored in the user's OS application data directory:
 *   - Windows: C:\Users\<User>\AppData\Roaming\petpooja-erp\petpooja-local.db
 *   - macOS:   ~/Library/Application Support/petpooja-erp/petpooja-local.db
 *
 * Architecture:
 *   - MenuDB    → local menu cache (synced from cloud)
 *   - OrderDB   → orders created offline, synced when back online
 *   - KotDB     → KOTs created offline, synced when back online
 *   - TableDB   → table status managed locally in real-time
 *   - SyncDB    → queue of records waiting to upload to cloud
 *   - SettingsDB→ cached key-value settings
 */

const Database = require('better-sqlite3')
const path = require('path')
const { app } = require('electron')
const crypto = require('crypto')

let _DB_PATH = null
function getDbPath() {
  if (!_DB_PATH) _DB_PATH = path.join(app.getPath('userData'), 'petpooja-local.db')
  return _DB_PATH
}

let db = null

// ── Money: integer paise/cents everywhere ─────────────────────
// Float rupee arithmetic (19.99 * 3, 0.1 + 0.2) drifts by a paise and then
// fails the backend's reconciliation or, worse, bills the guest wrong.
// Every total below is computed in integer minor units and only converted
// back to major units for storage/display.
const toPaise = (n) => Math.round((Number(n) || 0) * 100)
const fromPaise = (p) => Math.round(p) / 100
const round2 = (n) => fromPaise(toPaise(n))

/** Local (device-timezone) YYYY-MM-DD — business dates are local, not UTC. */
function localDateKey(d = new Date()) {
  const pad = (v) => String(v).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

// ─────────────────────────────────────
// CONNECTION
// ─────────────────────────────────────
/**
 * Returns a singleton better-sqlite3 connection.
 * Creates and initializes the DB on first call.
 * @returns {Database.Database}
 */
function getDB() {
  if (db) return db

  const conn = new Database(getDbPath(), {
    verbose: process.env.NODE_ENV === 'development' ? console.log : null,
  })
  try {
    conn.pragma('journal_mode = WAL')     // Write-Ahead Logging — better concurrency
    // FULL, not NORMAL: this DB holds money taken while offline. A power cut
    // mid-service must not lose the last paid order to save a few ms.
    conn.pragma('synchronous = FULL')
    conn.pragma('foreign_keys = ON')      // Enforce referential integrity
    conn.pragma('busy_timeout = 5000')    // Wait out a lock instead of crashing
    conn.pragma('cache_size = -16000')    // 16MB cache
    db = conn
    initSchema()
  } catch (e) {
    // Never leave a half-initialised singleton behind: the next caller would
    // get a connection with no schema instead of a fresh attempt.
    db = null
    try { conn.close() } catch (_) { /* already closed */ }
    throw e
  }
  return db
}

/**
 * Closes the DB (WAL checkpoint) so a restart reopens the exact same state.
 * Called on app quit; also lets tests prove persistence across reopen.
 */
function closeDB() {
  if (!db) return
  const conn = db
  db = null
  try { conn.pragma('wal_checkpoint(TRUNCATE)') } catch (_) { /* best effort */ }
  conn.close()
}

// ─────────────────────────────────────
// SCHEMA
// ─────────────────────────────────────
/**
 * Creates all tables and indexes required for offline POS operation.
 * Uses IF NOT EXISTS so safe to call on every startup.
 */
function initSchema() {
  const database = getDB()

  database.exec(`
    -- ── Outlet Config ──────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS outlets (
      id                    TEXT PRIMARY KEY,
      name                  TEXT NOT NULL,
      address               TEXT,
      city                  TEXT,
      state                 TEXT,
      gstin                 TEXT,
      fssai                 TEXT,
      phone                 TEXT,
      logo_url              TEXT,
      gst_rate              REAL DEFAULT 5,
      service_charge        REAL DEFAULT 0,
      qr_ordering_enabled   INTEGER DEFAULT 0,
      operating_hours       TEXT,
      synced_at             TEXT,
      updated_at            TEXT
    );

    -- ── Customers (offline lookup cache + queued creates) ──────
    CREATE TABLE IF NOT EXISTS customers (
      id         TEXT PRIMARY KEY,
      outlet_id  TEXT NOT NULL,
      name       TEXT,
      phone      TEXT,
      email      TEXT,
      synced     INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS reservations (
      id                TEXT PRIMARY KEY,
      outlet_id         TEXT NOT NULL,
      table_id          TEXT,
      customer_name     TEXT,
      customer_phone    TEXT,
      party_size        INTEGER DEFAULT 2,
      reservation_date  TEXT,
      reservation_time  TEXT,
      duration_minutes  INTEGER DEFAULT 90,
      status            TEXT DEFAULT 'confirmed',
      notes             TEXT,
      synced            INTEGER DEFAULT 1,
      created_at        TEXT DEFAULT (datetime('now'))
    );

    -- ── Menu Categories ────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS menu_categories (
      id            TEXT PRIMARY KEY,
      outlet_id     TEXT NOT NULL,
      name          TEXT NOT NULL,
      display_order INTEGER DEFAULT 0,
      is_active     INTEGER DEFAULT 1,
      synced_at     TEXT
    );

    -- ── Menu Items ─────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS menu_items (
      id            TEXT PRIMARY KEY,
      outlet_id     TEXT NOT NULL,
      category_id   TEXT,
      name          TEXT NOT NULL,
      description   TEXT,
      price         REAL NOT NULL,
      image_url     TEXT,
      veg_type      TEXT DEFAULT 'veg',
      gst_rate      REAL DEFAULT 5,
      hsn_code      TEXT DEFAULT '9963',
      is_available  INTEGER DEFAULT 1,
      is_bestseller INTEGER DEFAULT 0,
      short_code    TEXT,
      display_order INTEGER DEFAULT 0,
      synced_at     TEXT
    );

    -- ── Item Variants ──────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS item_variants (
      id             TEXT PRIMARY KEY,
      item_id        TEXT NOT NULL,
      name           TEXT NOT NULL,
      price_addition REAL DEFAULT 0,
      is_default     INTEGER DEFAULT 0
    );

    -- ── Item Addons ────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS item_addons (
      id       TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      item_id  TEXT NOT NULL,
      name     TEXT NOT NULL,
      price    REAL DEFAULT 0
    );

    -- ── Tables ─────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS tables (
      id           TEXT PRIMARY KEY,
      outlet_id    TEXT NOT NULL,
      table_number INTEGER NOT NULL,
      area_name    TEXT,
      capacity     INTEGER DEFAULT 4,
      status       TEXT DEFAULT 'available'
    );

    -- ── Orders ─────────────────────────────────────────────────
    -- Created offline, synced to cloud when network restores
    CREATE TABLE IF NOT EXISTS orders (
      id                 TEXT PRIMARY KEY,
      outlet_id          TEXT NOT NULL,
      order_number       TEXT,
      table_id           TEXT,
      table_number       INTEGER,
      order_type         TEXT DEFAULT 'dine_in',
      source             TEXT DEFAULT 'pos',
      status             TEXT DEFAULT 'active',
      customer_name      TEXT,
      customer_phone     TEXT,
      covers             INTEGER DEFAULT 1,
      notes              TEXT,
      subtotal           REAL DEFAULT 0,
      tax_amount         REAL DEFAULT 0,
      cgst_amount        REAL DEFAULT 0,
      sgst_amount        REAL DEFAULT 0,
      service_charge     REAL DEFAULT 0,
      discount_amount    REAL DEFAULT 0,
      total_amount       REAL DEFAULT 0,
      payment_method     TEXT,
      payment_status     TEXT DEFAULT 'pending',
      invoice_number     TEXT,
      synced             INTEGER DEFAULT 0,
      sync_error         TEXT,
      created_at         TEXT DEFAULT (datetime('now')),
      updated_at         TEXT DEFAULT (datetime('now')),
      billed_at          TEXT,
      paid_at            TEXT,
      cancelled_at       TEXT,
      cancellation_reason TEXT
    );

    -- ── Order Items ────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS order_items (
      id             TEXT PRIMARY KEY,
      order_id       TEXT NOT NULL,
      outlet_id      TEXT NOT NULL,
      menu_item_id   TEXT,
      menu_item_name TEXT NOT NULL,
      variant_id     TEXT,
      variant_name   TEXT,
      quantity       INTEGER DEFAULT 1,
      unit_price     REAL NOT NULL,
      addon_total    REAL DEFAULT 0,
      line_total     REAL NOT NULL,
      kot_status     TEXT DEFAULT 'pending',
      notes          TEXT,
      created_at     TEXT DEFAULT (datetime('now'))
    );

    -- ── KOTs ───────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS kot (
      id           TEXT PRIMARY KEY,
      order_id     TEXT NOT NULL,
      outlet_id    TEXT NOT NULL,
      kot_number   TEXT,
      table_number INTEGER,
      source       TEXT DEFAULT 'pos',
      status       TEXT DEFAULT 'sent',
      items_count  INTEGER DEFAULT 0,
      printed_at   TEXT,
      synced       INTEGER DEFAULT 0,
      created_at   TEXT DEFAULT (datetime('now'))
    );

    -- ── KOT Items ──────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS kot_items (
      id             TEXT PRIMARY KEY,
      kot_id         TEXT NOT NULL,
      order_item_id  TEXT,
      menu_item_name TEXT NOT NULL,
      quantity       INTEGER NOT NULL,
      addons         TEXT,
      notes          TEXT
    );

    -- ── Sync Queue ─────────────────────────────────────────────
    -- Pending cloud uploads for when connectivity restores
    CREATE TABLE IF NOT EXISTS sync_queue (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      table_name  TEXT NOT NULL,
      record_id   TEXT NOT NULL,
      operation   TEXT NOT NULL,
      data        TEXT NOT NULL,
      attempts    INTEGER DEFAULT 0,
      last_error  TEXT,
      created_at  TEXT DEFAULT (datetime('now'))
    );

    -- ── Generic API Write Outbox ────────────────────────────────
    -- Universal offline-write mechanism: any module's failed write (menu,
    -- inventory, settings, …) is enqueued here as a raw axios request and
    -- replayed FIFO by SyncEngine.drainOutbox() when connectivity restores.
    CREATE TABLE IF NOT EXISTS api_outbox (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      uuid        TEXT,
      method      TEXT,
      url         TEXT,
      body        TEXT,
      status      TEXT DEFAULT 'pending',
      attempts    INTEGER DEFAULT 0,
      last_error  TEXT,
      created_at  TEXT DEFAULT (datetime('now'))
    );

    -- ── Sync Conflict Audit ─────────────────────────────────────
    -- Durable record of offline/cloud conflicts resolved by SyncEngine.
    CREATE TABLE IF NOT EXISTS sync_conflicts (
      id             TEXT PRIMARY KEY,
      outlet_id      TEXT NOT NULL,
      table_name     TEXT NOT NULL,
      record_id      TEXT NOT NULL,
      conflict_type  TEXT NOT NULL,
      cloud_status   TEXT,
      local_status   TEXT,
      resolution     TEXT NOT NULL,
      payload        TEXT,
      resolved_at    TEXT DEFAULT (datetime('now')),
      created_at     TEXT DEFAULT (datetime('now'))
    );

    -- ── Staff ──────────────────────────────────────────────────
    -- Cached locally for PIN verification without internet
    CREATE TABLE IF NOT EXISTS staff (
      id        TEXT PRIMARY KEY,
      outlet_id TEXT NOT NULL,
      name      TEXT NOT NULL,
      role      TEXT NOT NULL,
      pin       TEXT,
      is_active INTEGER DEFAULT 1
    );

    -- ── Settings Cache ─────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS settings (
      key        TEXT PRIMARY KEY,
      value      TEXT,
      updated_at TEXT
    );

  `)

  // Column migrations BEFORE indexes: an old DB may lack a column an index
  // references, and creating the index first crashed startup outright.
  migrateSchema(database)
  database.exec(`
    -- ── Indexes ────────────────────────────────────────────────
    CREATE INDEX IF NOT EXISTS idx_orders_outlet      ON orders(outlet_id);
    CREATE INDEX IF NOT EXISTS idx_orders_status      ON orders(status);
    CREATE INDEX IF NOT EXISTS idx_orders_table       ON orders(table_id);
    CREATE INDEX IF NOT EXISTS idx_orders_synced      ON orders(synced);
    CREATE INDEX IF NOT EXISTS idx_order_items_order  ON order_items(order_id);
    CREATE INDEX IF NOT EXISTS idx_order_items_kot    ON order_items(order_id, kot_status);
    CREATE INDEX IF NOT EXISTS idx_kot_order          ON kot(order_id);
    CREATE INDEX IF NOT EXISTS idx_sync_queue_pending ON sync_queue(attempts);
    CREATE INDEX IF NOT EXISTS idx_api_outbox_pending ON api_outbox(status, attempts, id);
    CREATE INDEX IF NOT EXISTS idx_sync_conflicts_outlet ON sync_conflicts(outlet_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_sync_conflicts_record ON sync_conflicts(table_name, record_id);
    CREATE INDEX IF NOT EXISTS idx_menu_items_outlet  ON menu_items(outlet_id, is_available);
    CREATE INDEX IF NOT EXISTS idx_menu_items_cat     ON menu_items(category_id);
    CREATE INDEX IF NOT EXISTS idx_customers_outlet   ON customers(outlet_id, phone);
    CREATE INDEX IF NOT EXISTS idx_customers_unsynced ON customers(synced);
  `)
}

/**
 * Additive column migrations for databases created by older app versions.
 * SQLite has no ADD COLUMN IF NOT EXISTS, so each ALTER is individually
 * try/caught — "duplicate column name" simply means it already ran.
 */
function migrateSchema(database) {
  const alters = [
    // Base columns a very old DB may lack (added with defaults so existing
    // rows survive; duplicate-column errors are ignored below).
    `ALTER TABLE orders ADD COLUMN order_number TEXT`,
    `ALTER TABLE orders ADD COLUMN table_id TEXT`,
    `ALTER TABLE orders ADD COLUMN table_number INTEGER`,
    `ALTER TABLE orders ADD COLUMN order_type TEXT DEFAULT 'dine_in'`,
    `ALTER TABLE orders ADD COLUMN source TEXT DEFAULT 'pos'`,
    `ALTER TABLE orders ADD COLUMN customer_name TEXT`,
    `ALTER TABLE orders ADD COLUMN customer_phone TEXT`,
    `ALTER TABLE orders ADD COLUMN covers INTEGER DEFAULT 1`,
    `ALTER TABLE orders ADD COLUMN notes TEXT`,
    `ALTER TABLE orders ADD COLUMN subtotal REAL DEFAULT 0`,
    `ALTER TABLE orders ADD COLUMN tax_amount REAL DEFAULT 0`,
    `ALTER TABLE orders ADD COLUMN cgst_amount REAL DEFAULT 0`,
    `ALTER TABLE orders ADD COLUMN sgst_amount REAL DEFAULT 0`,
    `ALTER TABLE orders ADD COLUMN service_charge REAL DEFAULT 0`,
    `ALTER TABLE orders ADD COLUMN discount_amount REAL DEFAULT 0`,
    `ALTER TABLE orders ADD COLUMN total_amount REAL DEFAULT 0`,
    `ALTER TABLE orders ADD COLUMN payment_method TEXT`,
    `ALTER TABLE orders ADD COLUMN payment_status TEXT DEFAULT 'pending'`,
    `ALTER TABLE orders ADD COLUMN invoice_number TEXT`,
    `ALTER TABLE orders ADD COLUMN synced INTEGER DEFAULT 0`,
    `ALTER TABLE orders ADD COLUMN sync_error TEXT`,
    `ALTER TABLE orders ADD COLUMN billed_at TEXT`,
    `ALTER TABLE orders ADD COLUMN paid_at TEXT`,
    `ALTER TABLE orders ADD COLUMN cancelled_at TEXT`,
    `ALTER TABLE orders ADD COLUMN cancellation_reason TEXT`,
    `ALTER TABLE tables ADD COLUMN area_name TEXT`,
    `ALTER TABLE tables ADD COLUMN capacity INTEGER DEFAULT 4`,
    `ALTER TABLE tables ADD COLUMN status TEXT DEFAULT 'available'`,
    `ALTER TABLE menu_items ADD COLUMN category_id TEXT`,
    `ALTER TABLE menu_items ADD COLUMN description TEXT`,
    `ALTER TABLE menu_items ADD COLUMN image_url TEXT`,
    `ALTER TABLE menu_items ADD COLUMN veg_type TEXT DEFAULT 'veg'`,
    `ALTER TABLE menu_items ADD COLUMN gst_rate REAL DEFAULT 5`,
    `ALTER TABLE menu_items ADD COLUMN hsn_code TEXT DEFAULT '9963'`,
    `ALTER TABLE menu_items ADD COLUMN is_available INTEGER DEFAULT 1`,
    `ALTER TABLE menu_items ADD COLUMN is_bestseller INTEGER DEFAULT 0`,
    `ALTER TABLE menu_items ADD COLUMN short_code TEXT`,
    `ALTER TABLE menu_items ADD COLUMN display_order INTEGER DEFAULT 0`,
    `ALTER TABLE menu_items ADD COLUMN synced_at TEXT`,
    `ALTER TABLE kot ADD COLUMN kot_number TEXT`,
    `ALTER TABLE kot ADD COLUMN table_number INTEGER`,
    `ALTER TABLE kot ADD COLUMN source TEXT DEFAULT 'pos'`,
    `ALTER TABLE kot ADD COLUMN status TEXT DEFAULT 'sent'`,
    `ALTER TABLE kot ADD COLUMN items_count INTEGER DEFAULT 0`,
    `ALTER TABLE kot ADD COLUMN printed_at TEXT`,
    `ALTER TABLE kot ADD COLUMN synced INTEGER DEFAULT 0`,
    // Region awareness — without these the offline biller cannot know the
    // outlet is Australian and silently falls back to Indian 5% CGST/SGST.
    `ALTER TABLE outlets ADD COLUMN code         TEXT`,
    `ALTER TABLE outlets ADD COLUMN country_code TEXT`,
    `ALTER TABLE outlets ADD COLUMN region       TEXT`,
    `ALTER TABLE outlets ADD COLUMN currency     TEXT`,
    `ALTER TABLE outlets ADD COLUMN abn          TEXT`,
    `ALTER TABLE outlets ADD COLUMN gst_inclusive INTEGER DEFAULT 0`,
    // Sync fidelity — the cloud allocates its own order number on sync; keep
    // it alongside the offline one so receipts remain traceable both ways.
    `ALTER TABLE orders ADD COLUMN cloud_order_number TEXT`,
    // Record-&-reconcile payments taken on a standalone terminal while offline.
    `ALTER TABLE orders ADD COLUMN payment_note TEXT`,
    `ALTER TABLE orders ADD COLUMN customer_id  TEXT`,
    // Discount fidelity — POS sends discount_type/discount_value (percentage or
    // flat); keep them so the offline biller derives the same amount as cloud
    // and receipts can show the discount basis.
    `ALTER TABLE orders ADD COLUMN discount_type  TEXT`,
    `ALTER TABLE orders ADD COLUMN discount_value REAL`,
    // Rupee round-off carried on the order so the offline total matches the
    // cloud computeGrandTotal (nearest-whole-rupee for exclusive IN orders).
    `ALTER TABLE orders ADD COLUMN round_off      REAL DEFAULT 0`,
    // Poison/dead-letter counter — orders that keep failing to sync are parked
    // after N attempts instead of blocking the queue forever.
    `ALTER TABLE orders ADD COLUMN sync_attempts  INTEGER DEFAULT 0`,
    // Discount reason (comp/void/manager override) — stored alongside the
    // type/value so the reconciled cloud order and receipt keep the basis.
    `ALTER TABLE orders ADD COLUMN discount_reason TEXT`,
    // Gratuity/tip captured on the order; folded into the offline total_amount
    // by recomputeOrderTotals so the local bill reflects it before sync.
    `ALTER TABLE orders ADD COLUMN gratuity        REAL DEFAULT 0`,
    // Table occupancy pointer — transfer/merge/void maintain it so the offline
    // floor view knows which order seized a table (occupancy is also derived
    // from the orders join, but this keeps the tables row self-describing).
    `ALTER TABLE tables ADD COLUMN current_order_id TEXT`,
    // Per-item KDS status so the offline kitchen display can mark a single line
    // ready/served (defaults 'pending' to match a freshly-sent KOT line).
    `ALTER TABLE kot_items ADD COLUMN status TEXT DEFAULT 'pending'`,
    // Split-tender legs taken offline (JSON [{method, amount}]). The frontend
    // has always sent these; without a column they were silently dropped and
    // EOD/reconciliation could not tell cash from UPI.
    `ALTER TABLE orders ADD COLUMN payment_splits TEXT`,
    // Customer upload dead-letter, mirroring orders.sync_attempts.
    `ALTER TABLE customers ADD COLUMN sync_attempts INTEGER DEFAULT 0`,
    `ALTER TABLE customers ADD COLUMN sync_error TEXT`,
    // Addon group label so the offline ModifierModal can group like online.
    `ALTER TABLE item_addons ADD COLUMN group_name TEXT`,
    // Monotonic mutation version: updated_at has ms resolution, so an edit
    // in the same millisecond as the upload snapshot looked "unchanged" and
    // markSynced silently claimed it. The trigger bumps this on every
    // UPDATE (recursive_triggers is off by default, so it cannot loop).
    `ALTER TABLE orders ADD COLUMN sync_version INTEGER DEFAULT 0`,
  ]
  for (const sql of alters) {
    try { database.exec(sql) } catch (e) {
      if (!/duplicate column name/i.test(e.message)) throw e
    }
  }
  // Exactly-once outbox: one row per client uuid. Older builds could enqueue
  // the same uuid twice (retry/double-tap) and replay a non-idempotent write
  // twice. Collapse existing duplicates to the earliest row, then enforce.
  database.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_orders_sync_version
    AFTER UPDATE ON orders
    WHEN NEW.sync_version = OLD.sync_version
    BEGIN
      UPDATE orders SET sync_version = OLD.sync_version + 1 WHERE id = NEW.id;
    END;
    DELETE FROM api_outbox
    WHERE uuid IS NOT NULL AND id NOT IN (
      SELECT MIN(id) FROM api_outbox WHERE uuid IS NOT NULL GROUP BY uuid
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_api_outbox_uuid ON api_outbox(uuid);
  `)
}

// ─────────────────────────────────────
// TAX ENGINE (mirrors backend resolveOutletTaxConfig + computeOrderTotals)
// ─────────────────────────────────────
/**
 * Derives the tax configuration from the cached outlet row.
 * MUST match backend/src/utils/outlet.js: ANY AU signal wins, AU GST is
 * ALWAYS 10% inclusive (single line, no CGST/SGST split); India defaults to
 * the outlet gst_rate (5%) added on top as CGST+SGST halves.
 *
 * @param {object|null} outlet - Row from OutletDB.get (may be null pre-sync)
 * @returns {{ isAU: boolean, rate: number, inclusive: boolean }}
 */
function resolveTaxConfig(outlet) {
  const o = outlet || {}
  const isAU = o.country_code === 'AU' || o.region === 'AU'
    || o.currency === 'AUD' || o.country === 'Australia'
  if (isAU) return { isAU: true, rate: 10, inclusive: true }
  const rate = o.gst_rate == null ? NaN : Number(o.gst_rate)
  return { isAU: false, rate: Number.isFinite(rate) ? rate : 5, inclusive: !!o.gst_inclusive }
}

/**
 * Tenders stored on an order row (split legs or part payments).
 * @param {string|null} json - orders.payment_splits
 * @returns {{id?: string, method: string, amount: number, cloud?: boolean}[]}
 */
function parseTenders(json) {
  try {
    const legs = JSON.parse(json || '[]')
    return Array.isArray(legs) ? legs : []
  } catch (_) {
    return []
  }
}

/**
 * Computes order totals for the offline biller.
 * AU (inclusive): tax is carved OUT of the item prices — total equals the
 *   discounted subtotal; single GST amount, cgst/sgst stay 0.
 * IN (exclusive default): CGST+SGST halves added ON TOP of the discounted base.
 *
 * @param {number} subtotal - Sum of line totals (menu prices)
 * @param {number} discount - Absolute discount amount
 * @param {{ isAU: boolean, rate: number, inclusive: boolean }} cfg
 * @returns {{ subtotal, discount, cgst, sgst, tax, total }}
 */
function computeTotals(subtotal, discount, cfg, serviceCharge = 0) {
  const subtotalP = Math.max(0, toPaise(subtotal))
  // Discount can never exceed the subtotal (backend rejects discount > subtotal).
  const discountP = Math.min(Math.max(0, toPaise(discount)), subtotalP)
  const serviceP = Math.max(0, toPaise(serviceCharge))
  const baseP = subtotalP - discountP
  if (cfg.inclusive) {
    // Tax already inside the price: tax = base × r/(100+r); total unchanged.
    // Inclusive (AU 10%) carries no rupee round-off. Service charge is added
    // on top (backend: total = subtotal - discount + service + round_off).
    const taxP = Math.round(baseP * cfg.rate / (100 + cfg.rate))
    return {
      subtotal: fromPaise(subtotalP), discount: fromPaise(discountP),
      cgst: 0, sgst: 0, tax: fromPaise(taxP),
      service_charge: fromPaise(serviceP),
      total: fromPaise(baseP + serviceP), round_off: 0,
    }
  }
  const taxP = Math.round(baseP * cfg.rate / 100)
  const cgstP = Math.round(taxP / 2)
  // Exclusive (IN): round the grand total to the nearest whole rupee and carry
  // the delta as round_off — mirrors the cloud computeGrandTotal. Service
  // charge participates in the rounding exactly as the backend validator
  // expects: total = subtotal - discount + tax + service + round_off.
  const rawTotalP = baseP + taxP + serviceP
  const totalP = Math.round(rawTotalP / 100) * 100
  return {
    subtotal: fromPaise(subtotalP), discount: fromPaise(discountP),
    cgst: fromPaise(cgstP), sgst: fromPaise(taxP - cgstP), tax: fromPaise(taxP),
    service_charge: fromPaise(serviceP),
    total: fromPaise(totalP), round_off: fromPaise(totalP - rawTotalP),
  }
}

/**
 * Re-derives an order's money columns from its CURRENT line items and the
 * discount/gratuity already stored on the row, then re-flags it for upload
 * (synced = 0). The single money path shared by every offline mutation that
 * changes an order's contents or discount (void-item, split, merge, discount,
 * comp, gratuity) so region-aware totals stay identical to OrderDB.create.
 *
 * Reads discount_amount + gratuity straight off the row — callers set those
 * first, then call this to recompute subtotal → tax → round_off → total.
 * Gratuity is added ON TOP of the rounded grand total (backend recomputes its
 * own grand_total on sync; this keeps the OFFLINE bill/EOD correct meanwhile).
 *
 * @param {string} orderId
 * @param {string} [ts] - ISO timestamp to stamp updated_at (defaults to now)
 */
function recomputeOrderTotals(orderId, ts) {
  const database = getDB()
  const now = ts || new Date().toISOString()
  const order = database.prepare(`
    SELECT outlet_id, discount_amount, gratuity, service_charge FROM orders WHERE id = ?
  `).get(orderId)
  if (!order) return
  const items = database.prepare(`
    SELECT line_total FROM order_items WHERE order_id = ?
  `).all(orderId)
  // Sum in paise: SUM() over REAL line totals reintroduces float drift.
  const subtotalP = items.reduce((s, it) => s + toPaise(it.line_total), 0)
  const cfg = resolveTaxConfig(OutletDB.get(order.outlet_id))
  const totals = computeTotals(
    fromPaise(subtotalP), Number(order.discount_amount || 0), cfg,
    Number(order.service_charge || 0),
  )
  const gratP = Math.max(0, toPaise(order.gratuity))
  const grandTotal = fromPaise(toPaise(totals.total) + gratP)
  database.prepare(`
    UPDATE orders
    SET subtotal = ?, discount_amount = ?, cgst_amount = ?, sgst_amount = ?,
        tax_amount = ?, round_off = ?, total_amount = ?, updated_at = ?,
        synced = 0, sync_error = NULL
    WHERE id = ?
  `).run(
    totals.subtotal, totals.discount, totals.cgst, totals.sgst, totals.tax,
    totals.round_off, grandTotal, now, orderId,
  )
}

// ─────────────────────────────────────
// DEVICE ID + LOCAL SEQUENCES (collision-proof offline numbering)
// ─────────────────────────────────────
/**
 * Stable 4-char device id, generated once per install. Namespaces every
 * offline order/invoice number so two tills can never mint the same number
 * — and the "D" segment guarantees no clash with cloud numbers
 * (`CODE-YYYYMMDD-0001`), whose third segment is always purely numeric.
 * @returns {string}
 */
function getDeviceId() {
  let id = SettingsDB.get('device_id')
  if (!id) {
    id = crypto.randomBytes(2).toString('hex').toUpperCase()
    SettingsDB.set('device_id', id)
  }
  return id
}

/**
 * Atomic per-key daily counter backed by the settings table.
 * @param {string} key - e.g. 'order_seq' or 'invoice_seq'
 * @returns {number} next sequence (>= 1)
 */
function nextLocalSequence(key) {
  const day = localDateKey()
  const fullKey = `${key}_${day}`
  const tx = getDB().transaction(() => {
    const cur = SettingsDB.get(fullKey) || 0
    const next = cur + 1
    SettingsDB.set(fullKey, next)
    return next
  })
  return tx()
}

/**
 * Builds an offline order number: `CODE-YYYYMMDD-D{device}-{seq}`.
 * @param {object|null} outlet
 * @returns {string}
 */
function nextOfflineOrderNumber(outlet) {
  const code = (outlet?.code || (outlet?.name || 'POS').slice(0, 3)).toUpperCase()
  const dateStr = localDateKey().replace(/-/g, '')
  const seq = String(nextLocalSequence('order_seq')).padStart(3, '0')
  return `${code}-${dateStr}-D${getDeviceId()}-${seq}`
}

/**
 * Builds an offline invoice number: `FY-CODE-D{device}-{seq}` (sequential,
 * replaces the old Date.now() slice which was neither sequential nor unique).
 * @param {object|null} outlet
 * @returns {string}
 */
function nextOfflineInvoiceNumber(outlet) {
  const now = new Date()
  const fy = now.getMonth() >= 3
    ? `FY${String(now.getFullYear()).slice(2)}${String(now.getFullYear() + 1).slice(2)}`
    : `FY${String(now.getFullYear() - 1).slice(2)}${String(now.getFullYear()).slice(2)}`
  const code = (outlet?.code || (outlet?.name || 'POS').slice(0, 3)).toUpperCase()
  const prefix = `${fy}-${code}-D${getDeviceId()}-`
  // The number carries no date, so the count runs for the whole financial
  // year. A daily count repeated yesterday's numbers and the cloud refused
  // those orders.
  return getDB().transaction(() => {
    const key = `invoice_seq:${prefix}`
    const used = getDB().prepare(`
      SELECT MAX(CAST(substr(invoice_number, ?) AS INTEGER)) AS n FROM orders
      WHERE substr(invoice_number, 1, ?) = ?
    `).get(prefix.length + 1, prefix.length, prefix).n || 0
    const next = Math.max(Number(SettingsDB.get(key)) || 0, used) + 1
    SettingsDB.set(key, next)
    return `${prefix}${String(next).padStart(4, '0')}`
  })()
}

// ─────────────────────────────────────
// MENU OPERATIONS
// ─────────────────────────────────────
const MenuDB = {

  /**
   * Returns all active menu categories with item counts.
   * @param {string} outletId
   * @returns {object[]}
   */
  getCategories(outletId) {
    return getDB().prepare(`
      SELECT c.*, COUNT(i.id) as item_count
      FROM menu_categories c
      LEFT JOIN menu_items i ON i.category_id = c.id AND i.is_available = 1
      WHERE c.outlet_id = ? AND c.is_active = 1
      GROUP BY c.id
      ORDER BY c.display_order
    `).all(outletId)
  },

  /**
   * Returns available menu items, optionally filtered by category.
   * @param {string} outletId
   * @param {string|null} categoryId
   * @returns {object[]}
   */
  getItems(outletId, categoryId = null) {
    // Alias price→base_price, veg_type→food_type so frontend field names match.
    // Variants/addons are attached in the cloud shape (item.variants /
    // item.addons) — without them the offline ModifierModal never opens and
    // variant/addon pricing is silently lost at the till.
    const rows = categoryId
      ? getDB().prepare(`
          SELECT *, price AS base_price, veg_type AS food_type FROM menu_items
          WHERE outlet_id = ? AND category_id = ? AND is_available = 1
          ORDER BY display_order
        `).all(outletId, categoryId)
      : getDB().prepare(`
          SELECT *, price AS base_price, veg_type AS food_type FROM menu_items
          WHERE outlet_id = ? AND is_available = 1
          ORDER BY display_order
        `).all(outletId)
    if (!rows.length) return rows
    const ids = rows.map((r) => r.id)
    const marks = ids.map(() => '?').join(',')
    const variants = getDB().prepare(
      `SELECT * FROM item_variants WHERE item_id IN (${marks})`,
    ).all(...ids)
    const addons = getDB().prepare(
      `SELECT * FROM item_addons WHERE item_id IN (${marks})`,
    ).all(...ids)
    const byItem = (list, shape) => {
      const map = new Map()
      for (const row of list) {
        if (!map.has(row.item_id)) map.set(row.item_id, [])
        map.get(row.item_id).push(shape(row))
      }
      return map
    }
    const variantMap = byItem(variants, (v) => ({
      ...v, is_default: !!v.is_default,
    }))
    const addonMap = byItem(addons, (a) => ({
      ...a,
      addon_group: a.group_name
        ? { id: a.group_id, name: a.group_name }
        : (a.group_id ? { id: a.group_id, name: 'Add-ons' } : null),
    }))
    for (const row of rows) {
      row.variants = variantMap.get(row.id) || []
      row.addons = addonMap.get(row.id) || []
    }
    return rows
  },

  /**
   * Returns all variants for a menu item.
   * @param {string} itemId
   */
  getVariants(itemId) {
    return getDB().prepare(`SELECT * FROM item_variants WHERE item_id = ?`).all(itemId)
  },

  /**
   * Returns all addons for a menu item.
   * @param {string} itemId
   */
  getAddons(itemId) {
    return getDB().prepare(`SELECT * FROM item_addons WHERE item_id = ?`).all(itemId)
  },

  /**
   * Bulk-saves categories and items from a cloud sync payload.
   * Uses a single transaction for atomicity.
   *
   * Every bound column is normalised explicitly: cloud rows are sparse
   * (no display_order/short_code/…) and better-sqlite3 throws on a missing
   * named parameter, which used to abort the WHOLE menu cache silently.
   * Nested variants/addons are cached too, and rows the cloud no longer
   * returns for an outlet in the payload are pruned — a deleted menu item
   * must not stay sellable offline forever. (An empty array prunes nothing:
   * it may mean "fetch failed", not "menu is empty".)
   * @param {object[]} categories
   * @param {object[]} items
   */
  saveMenuFromSync(categories, items) {
    const database = getDB()
    const now = new Date().toISOString()
    const cats = (Array.isArray(categories) ? categories : [])
      .filter((c) => c && c.id && c.outlet_id && c.name)
    const itms = (Array.isArray(items) ? items : [])
      .filter((i) => i && i.id && i.outlet_id && i.name)

    const insertCat = database.prepare(`
      INSERT OR REPLACE INTO menu_categories
      (id, outlet_id, name, display_order, is_active, synced_at)
      VALUES (@id, @outlet_id, @name, @display_order, @is_active, @synced_at)
    `)
    const insertItem = database.prepare(`
      INSERT OR REPLACE INTO menu_items
      (id, outlet_id, category_id, name, description, price, image_url,
       veg_type, gst_rate, hsn_code, is_available, is_bestseller,
       short_code, display_order, synced_at)
      VALUES
      (@id, @outlet_id, @category_id, @name, @description, @price, @image_url,
       @veg_type, @gst_rate, @hsn_code, @is_available, @is_bestseller,
       @short_code, @display_order, @synced_at)
    `)
    const insertVariant = database.prepare(`
      INSERT OR REPLACE INTO item_variants (id, item_id, name, price_addition, is_default)
      VALUES (@id, @item_id, @name, @price_addition, @is_default)
    `)
    const insertAddon = database.prepare(`
      INSERT OR REPLACE INTO item_addons (id, group_id, item_id, name, price, group_name)
      VALUES (@id, @group_id, @item_id, @name, @price, @group_name)
    `)
    const prune = (table, rows) => {
      const outlets = [...new Set(rows.map((r) => r.outlet_id))]
      for (const outletId of outlets) {
        const keep = rows.filter((r) => r.outlet_id === outletId).map((r) => r.id)
        const marks = keep.map(() => '?').join(',')
        database.prepare(
          `DELETE FROM ${table} WHERE outlet_id = ? AND id NOT IN (${marks})`,
        ).run(outletId, ...keep)
      }
    }

    database.transaction(() => {
      for (const cat of cats) {
        insertCat.run({
          id: cat.id,
          outlet_id: cat.outlet_id,
          name: cat.name,
          display_order: Number(cat.display_order) || 0,
          is_active: cat.is_active === undefined ? 1 : (cat.is_active ? 1 : 0),
          synced_at: now,
        })
      }
      for (const item of itms) {
        insertItem.run({
          id: item.id,
          outlet_id: item.outlet_id,
          category_id: item.category_id ?? item.category?.id ?? null,
          name: item.name,
          description: item.description ?? null,
          price: round2(item.price ?? item.base_price ?? 0),
          image_url: item.image_url ?? null,
          veg_type: item.veg_type ?? item.food_type ?? 'veg',
          gst_rate: item.gst_rate ?? item.tax_rate ?? 5,
          hsn_code: item.hsn_code ?? '9963',
          is_available: item.is_available === undefined ? 1 : (item.is_available ? 1 : 0),
          is_bestseller: item.is_bestseller ? 1 : 0,
          short_code: item.short_code ?? null,
          display_order: Number(item.display_order) || 0,
          synced_at: now,
        })
        if (Array.isArray(item.variants)) {
          database.prepare(`DELETE FROM item_variants WHERE item_id = ?`).run(item.id)
          for (const v of item.variants) {
            if (!v || !v.id || !v.name) continue
            insertVariant.run({
              id: v.id, item_id: item.id, name: v.name,
              price_addition: round2(v.price_addition ?? v.price ?? 0),
              is_default: v.is_default ? 1 : 0,
            })
          }
        }
        if (Array.isArray(item.addons)) {
          database.prepare(`DELETE FROM item_addons WHERE item_id = ?`).run(item.id)
          for (const a of item.addons) {
            if (!a || !a.id || !a.name) continue
            insertAddon.run({
              id: a.id,
              group_id: a.addon_group_id ?? a.group_id ?? a.addon_group?.id ?? '',
              item_id: item.id,
              name: a.name,
              price: round2(a.price ?? 0),
              group_name: a.addon_group?.name ?? a.group_name ?? null,
            })
          }
        }
      }
      if (cats.length) prune('menu_categories', cats)
      if (itms.length) {
        prune('menu_items', itms)
        // Variants/addons of pruned items must not linger as orphans.
        database.exec(`
          DELETE FROM item_variants WHERE item_id NOT IN (SELECT id FROM menu_items);
          DELETE FROM item_addons WHERE item_id NOT IN (SELECT id FROM menu_items);
        `)
      }
    })()
  },

}

// ─────────────────────────────────────
// ORDER OPERATIONS
// ─────────────────────────────────────
const OrderDB = {

  /**
   * Creates a new order locally and queues it for cloud sync.
   * @param {object} orderData
   * @returns {string} new order UUID
   */
  create(orderData) {
    const database = getDB()
    const id = orderData.id || crypto.randomUUID()
    // Idempotent create: a double-tap / IPC retry with the same client id
    // returns the existing order instead of crashing on the PK or minting a
    // duplicate ticket. The client UUID is the sync idempotency key.
    if (orderData.id) {
      const existing = database.prepare(`SELECT id FROM orders WHERE id = ?`).get(id)
      if (existing) return id
    }
    const now = new Date().toISOString()
    const items = orderData.items || []

    // Line totals in integer paise. addon_total is PER-UNIT (POS modifier
    // semantics); line_total = (unit + addons) x quantity.
    const lineOf = (item) => {
      const qty = Math.max(1, Math.trunc(Number(item.quantity) || 1))
      const addonP = (item.addons || []).reduce(
        (sum, a) => sum + toPaise(a.price) * Math.max(1, Math.trunc(Number(a.quantity) || 1)), 0,
      )
      const unitP = Math.max(0, toPaise(item.unit_price ?? item.base_price))
      return { qty, addonP, unitP, lineP: (unitP + addonP) * qty }
    }
    const subtotalP = items.reduce((sum, item) => sum + lineOf(item).lineP, 0)
    const subtotal = fromPaise(subtotalP)

    // Region-aware totals (AU: single 10% GST inclusive; IN: CGST/SGST on top)
    // — replaces the hardcoded Indian 2.5%+2.5% that mis-billed AU outlets.
    // Discount is applied BEFORE tax (previously stored but never subtracted).
    const outlet = OutletDB.get(orderData.outlet_id)
    const cfg = resolveTaxConfig(outlet)
    // POS sends discount_type ('percentage'|'flat') + discount_value, NOT a
    // pre-computed discount_amount. Derive the absolute amount here (clamped to
    // [0, subtotal]) so the offline biller subtracts it before tax.
    const discP = orderData.discount_amount != null
      ? toPaise(orderData.discount_amount)
      : (orderData.discount_type === 'percentage'
        ? Math.round(subtotalP * (Number(orderData.discount_value) || 0) / 100)
        : toPaise(orderData.discount_value))
    const discountAmount = fromPaise(Math.min(Math.max(discP, 0), subtotalP))
    const serviceCharge = round2(Math.max(0, Number(orderData.service_charge) || 0))
    const { cgst, sgst, tax, total, round_off } = computeTotals(
      subtotal, discountAmount, cfg, serviceCharge,
    )

    // Device-namespaced local order number — can never collide with another
    // till or with cloud-generated numbers.
    const orderNumber = orderData.order_number || nextOfflineOrderNumber(outlet)

    database.transaction(() => {
      // 1. Insert order header
      database.prepare(`
        INSERT INTO orders (
          id, outlet_id, order_number, table_id, table_number,
          order_type, source, status, customer_id, customer_name, customer_phone,
          covers, notes, subtotal, tax_amount, cgst_amount, sgst_amount,
          service_charge, discount_amount, discount_type, discount_value,
          round_off, total_amount, synced, created_at, updated_at
        ) VALUES (
          @id, @outlet_id, @order_number, @table_id, @table_number,
          @order_type, @source, @status, @customer_id, @customer_name, @customer_phone,
          @covers, @notes, @subtotal, @tax_amount, @cgst_amount, @sgst_amount,
          @service_charge, @discount_amount, @discount_type, @discount_value,
          @round_off, @total_amount, 0, @created_at, @updated_at
        )
      `).run({
        id,
        outlet_id: orderData.outlet_id,
        order_number: orderNumber,
        table_id: orderData.table_id || null,
        table_number: orderData.table_number || null,
        order_type: orderData.order_type || 'dine_in',
        source: orderData.source || 'pos',
        status: orderData.status || 'active',
        customer_id: orderData.customer_id || null,
        customer_name: orderData.customer_name || null,
        customer_phone: orderData.customer_phone || null,
        covers: orderData.covers || 1,
        notes: orderData.notes || null,
        subtotal,
        tax_amount: tax,
        cgst_amount: cgst,
        sgst_amount: sgst,
        service_charge: serviceCharge,
        discount_amount: discountAmount,
        discount_type: orderData.discount_type || null,
        discount_value: orderData.discount_value != null ? Number(orderData.discount_value) : null,
        round_off,
        total_amount: total,
        created_at: now,
        updated_at: now,
      })

      // 2. Insert each order item
      const insertItem = database.prepare(`
        INSERT INTO order_items (
          id, order_id, outlet_id, menu_item_id, menu_item_name,
          variant_id, variant_name, quantity, unit_price, addon_total,
          line_total, kot_status, notes, created_at
        ) VALUES (
          @id, @order_id, @outlet_id, @menu_item_id, @menu_item_name,
          @variant_id, @variant_name, @quantity, @unit_price, @addon_total,
          @line_total, 'pending', @notes, @created_at
        )
      `)

      for (const item of items) {
        const { qty, addonP, unitP, lineP } = lineOf(item)
        insertItem.run({
          id: item.id || crypto.randomUUID(),
          order_id: id,
          outlet_id: orderData.outlet_id,
          menu_item_id: item.menu_item_id || null,
          menu_item_name: item.menu_item_name || item.name || 'Unknown Item',
          variant_id: item.variant_id || null,
          variant_name: item.variant_name || null,
          quantity: qty,
          unit_price: fromPaise(unitP),
          addon_total: fromPaise(addonP),
          line_total: fromPaise(lineP),
          notes: item.notes || null,
          created_at: now,
        })
      }

      // Seize the table atomically with the order (the renderer used to do
      // this as a second IPC call; a crash between the two left the floor
      // showing a free table with a live order on it).
      if (orderData.table_id) {
        database.prepare(
          `UPDATE tables SET status = 'occupied', current_order_id = ? WHERE id = ?`,
        ).run(id, orderData.table_id)
      }
      SyncDB.enqueue('orders', id, 'INSERT', { id, outlet_id: orderData.outlet_id })
    })()

    return id
  },

  /**
   * Returns the active order on a table with its items joined.
   * @param {string} tableId
   * @param {string} outletId
   * @returns {object|undefined}
   */
  getByTable(tableId, outletId) {
    const order = getDB().prepare(`
      SELECT * FROM orders
      WHERE table_id = ? AND outlet_id = ?
        AND status IN ('active','confirmed','billed','created','held','ready')
      ORDER BY created_at DESC LIMIT 1
    `).get(tableId, outletId)

    if (order) {
      order.grand_total = order.grand_total ?? order.total_amount
      order.order_items = getDB().prepare(`
        SELECT *, menu_item_name AS name, line_total AS item_total, addon_total AS addons_total
        FROM order_items WHERE order_id = ? ORDER BY created_at
      `).all(order.id)
      // Also expose as items for internal use
      order.items = order.order_items
    }
    return order
  },

  /**
   * Returns a full order with its items by ID.
   * @param {string} orderId
   * @returns {object|undefined}
   */
  getById(orderId) {
    const order = getDB().prepare(`SELECT * FROM orders WHERE id = ?`).get(orderId)
    if (order) {
      // The cloud/UI reads `grand_total`; the local column is `total_amount`.
      // Alias it so Collect Payment, bills and running-order cards show the real
      // amount offline instead of 0/undefined.
      order.grand_total = order.grand_total ?? order.total_amount
      order.order_items = getDB().prepare(`
        SELECT *, menu_item_name AS name, line_total AS item_total, addon_total AS addons_total
        FROM order_items WHERE order_id = ? ORDER BY created_at
      `).all(orderId)
      // Also expose as items for internal use
      order.items = order.order_items
    }
    return order
  },

  /**
   * Updates the order status and optional extra fields (invoice, timestamps).
   * Queues the update for cloud sync.
   * @param {string} orderId
   * @param {string} status
   * @param {object} extra - optional { invoice_number, billed_at, paid_at, payment_method }
   */
  updateStatus(orderId, status, extra = {}) {
    const database = getDB()
    const now = new Date().toISOString()
    const current = database.prepare(
      `SELECT table_id, outlet_id, invoice_number, total_amount, gratuity FROM orders WHERE id = ?`,
    ).get(orderId)
    if (!current) return false

    // Split-tender legs + tip: the frontend sends payment_splits (JSON string
    // or array) and tip_amount. Persist both — dropping them (the old
    // behaviour) made offline split payments unreconcilable.
    let splits = null
    if (extra.payment_splits != null) {
      try {
        splits = typeof extra.payment_splits === 'string'
          ? JSON.parse(extra.payment_splits) : extra.payment_splits
      } catch (_) { throw new Error('payment_splits is not valid JSON') }
      if (!Array.isArray(splits)) throw new Error('payment_splits must be an array')
      splits = splits.map((leg) => ({
        id: leg?.id || crypto.randomUUID(), // lets the cloud book each tender once
        ...(leg?.cloud ? { cloud: true } : {}),
        method: String(leg?.method || 'cash'),
        amount: fromPaise(Math.max(0, toPaise(leg?.amount))),
      })).filter((leg) => toPaise(leg.amount) > 0)
    }
    const tip = extra.tip_amount ?? extra.tip ?? extra.gratuity
    const tipChanged = tip != null && toPaise(tip) !== toPaise(current.gratuity)

    // Re-flag the order for upload: a payment/status change made after the first
    // sync must re-upload (backend forward-merge handles the 'exists' replay).
    const fields = ['status = @status', 'updated_at = @updated_at', 'synced = 0', 'sync_error = NULL']
    const params = { orderId, status, updated_at: now }

    if (extra.invoice_number) { fields.push('invoice_number = @invoice_number'); params.invoice_number = extra.invoice_number }
    if (extra.billed_at)      { fields.push('billed_at = @billed_at');           params.billed_at = extra.billed_at }
    if (extra.paid_at)        { fields.push('paid_at = @paid_at');               params.paid_at = extra.paid_at }
    if (extra.payment_method) { fields.push('payment_method = @payment_method'); params.payment_method = extra.payment_method }
    // Record-&-reconcile: card/UPI taken on a standalone terminal while offline
    // is flagged so the manager can match it against the terminal settlement.
    if (extra.payment_note)   { fields.push('payment_note = @payment_note');     params.payment_note = extra.payment_note }
    if (splits) { fields.push('payment_splits = @payment_splits'); params.payment_splits = JSON.stringify(splits) }
    if (['paid', 'completed'].includes(status)) {
      fields.push("payment_status = 'paid'")
      if (!extra.paid_at) { fields.push('paid_at = @paid_at'); params.paid_at = now }
    }

    // Offline cancel must retire the order like voidOrder does: stamp
    // cancelled_at + cancellation_reason and free the table. The frontend
    // sends the reason as extra.cancel_reason (backend field name) — accept
    // every alias or the reason is silently lost.
    const isCancel = status === 'cancelled'
    if (isCancel) {
      fields.push('cancelled_at = @cancelled_at')
      params.cancelled_at = extra.cancelled_at || now
      fields.push('cancellation_reason = @cancellation_reason')
      params.cancellation_reason = extra.cancel_reason ?? extra.reason
        ?? extra.cancellation_reason ?? null
    }

    database.transaction(() => {
      if (tipChanged) {
        database.prepare(`UPDATE orders SET gratuity = ? WHERE id = ?`)
          .run(fromPaise(Math.max(0, toPaise(tip))), orderId)
        recomputeOrderTotals(orderId, now)
      }
      // Paise-exact split check against the (tip-inclusive) total. Reject
      // before marking paid: a split that does not sum to the bill is a
      // money error the operator must fix, not something to sync quietly.
      if (splits && splits.length && ['paid', 'completed'].includes(status)) {
        const row = database.prepare(
          `SELECT total_amount FROM orders WHERE id = ?`,
        ).get(orderId)
        const legsP = splits.reduce((sum, leg) => sum + toPaise(leg.amount), 0)
        if (legsP !== toPaise(row.total_amount)) {
          throw new Error(
            `Split payment legs (${fromPaise(legsP)}) do not sum to order total (${round2(row.total_amount)})`,
          )
        }
      }
      // Paid without printing a bill first: it still needs an invoice number.
      if (['paid', 'completed'].includes(status) && !extra.invoice_number && !current.invoice_number) {
        fields.push('invoice_number = @invoice_number')
        params.invoice_number = nextOfflineInvoiceNumber(OutletDB.get(current.outlet_id))
      }
      database.prepare(`UPDATE orders SET ${fields.join(', ')} WHERE id = @orderId`).run(params)
      // Free the table on terminal states, atomically, unless another live
      // order still sits on it (split tickets share a table).
      if (current.table_id && ['cancelled', 'paid', 'completed', 'merged'].includes(status)) {
        const other = database.prepare(`
          SELECT id FROM orders WHERE table_id = ? AND id != ?
            AND status IN ('active','confirmed','billed','created','held','ready')
          LIMIT 1
        `).get(current.table_id, orderId)
        if (!other) {
          database.prepare(
            `UPDATE tables SET status = 'available', current_order_id = NULL WHERE id = ?`,
          ).run(current.table_id)
        }
      }
      SyncDB.enqueue('orders', orderId, 'UPDATE', { id: orderId, status, updated_at: now })
    })()
    return true
  },

  /**
   * Records money taken for an order: full, split or part payment. The order is
   * marked paid only once everything owed is collected; until then the tenders
   * are kept on the order and the remaining balance is returned.
   * @param {string} orderId
   * @param {{method?: string, amount?: number, splits?: object[], tip?: number, note?: string}} payment
   * @returns {{success: boolean, closed: boolean, balance_due: number}}
   */
  recordPayment(orderId, payment = {}) {
    const database = getDB()
    return database.transaction(() => {
      const load = () => database.prepare(`SELECT * FROM orders WHERE id = ?`).get(orderId)
      let order = load()
      if (!order) throw new Error('Order not found on this device. Reconnect and try again.')
      if (['paid', 'completed'].includes(order.status)) throw new Error('Order is already paid.')
      if (['cancelled', 'merged'].includes(order.status)) throw new Error(`Cannot take payment for a ${order.status} order.`)
      const now = new Date().toISOString()
      if (payment.tip != null && toPaise(payment.tip) !== toPaise(order.gratuity)) {
        database.prepare(`UPDATE orders SET gratuity = ? WHERE id = ?`)
          .run(fromPaise(Math.max(0, toPaise(payment.tip))), orderId)
        recomputeOrderTotals(orderId, now)
        order = load()
      }

      const taken = parseTenders(order.payment_splits)
      const sumP = (legs) => legs.reduce((sum, leg) => sum + toPaise(leg.amount), 0)
      const dueP = toPaise(order.total_amount) - sumP(taken)
      const method = String(payment.method || 'cash').toLowerCase()
      let legs = (payment.splits || []).filter((leg) => toPaise(leg?.amount) > 0)
      if (!legs.length) legs = [{ method, amount: payment.amount ?? fromPaise(dueP) }]
      const amountP = sumP(legs)
      if (amountP <= 0) throw new Error('Enter a payment amount greater than zero.')
      // Indian bills are collected in whole rupees; Australian ones to the cent.
      const toleranceP = resolveTaxConfig(OutletDB.get(order.outlet_id)).isAU ? 1 : 100
      if (amountP > dueP + toleranceP) {
        throw new Error(`Payment ${fromPaise(amountP)} exceeds balance due ${fromPaise(dueP)}.`)
      }
      const closed = Math.abs(dueP - amountP) <= toleranceP
      legs = legs.map((leg) => ({
        id: crypto.randomUUID(), method: String(leg.method || 'cash').toLowerCase(), amount: fromPaise(toPaise(leg.amount)),
      }))
      if (closed && amountP !== dueP) {
        const last = legs[legs.length - 1]
        last.amount = fromPaise(toPaise(last.amount) + dueP - amountP)
      }
      const tenders = [...taken, ...legs]

      if (closed) {
        OrderDB.updateStatus(orderId, 'paid', {
          payment_method: tenders.length > 1 ? 'split' : tenders[0].method,
          payment_note: payment.note || null,
          payment_splits: tenders,
          paid_at: now,
        })
        return { success: true, closed: true, balance_due: 0 }
      }
      database.prepare(`
        UPDATE orders SET payment_splits = ?, payment_status = 'partial',
          payment_note = COALESCE(?, payment_note), updated_at = ?, synced = 0, sync_error = NULL
        WHERE id = ?
      `).run(JSON.stringify(tenders), payment.note || null, now, orderId)
      SyncDB.enqueue('orders', orderId, 'UPDATE', { id: orderId, status: order.status, updated_at: now })
      return { success: true, closed: false, balance_due: fromPaise(dueP - amountP) }
    })()
  },

  /**
   * Adds an item to an order and recalculates order totals.
   * @param {object} itemData
   * @returns {string} new order item UUID
   */
  addItem(itemData) {
    const database = getDB()
    // Idempotent add: a retried IPC call carrying the same client item id
    // returns the existing line instead of duplicating it on the bill.
    if (itemData.id) {
      const existing = database.prepare(
        `SELECT id FROM order_items WHERE id = ?`,
      ).get(itemData.id)
      if (existing) return itemData.id
    }
    const order = database.prepare(
      `SELECT outlet_id FROM orders WHERE id = ?`,
    ).get(itemData.order_id)
    if (!order) throw new Error(`Order not found: ${itemData.order_id}`)

    const id = itemData.id || crypto.randomUUID()
    const now = new Date().toISOString()
    const qty = Math.max(1, Math.trunc(Number(itemData.quantity) || 1))
    const addonP = itemData.addon_total != null
      ? Math.max(0, toPaise(itemData.addon_total))
      : (itemData.addons || []).reduce(
        (sum, a) => sum + toPaise(a.price) * Math.max(1, Math.trunc(Number(a.quantity) || 1)), 0,
      )
    const unitP = Math.max(0, toPaise(itemData.unit_price ?? itemData.base_price))
    const lineP = itemData.line_total != null
      ? toPaise(itemData.line_total)
      : (unitP + addonP) * qty

    database.transaction(() => {
      database.prepare(`
        INSERT INTO order_items (
          id, order_id, outlet_id, menu_item_id, menu_item_name,
          variant_id, variant_name, quantity, unit_price, addon_total,
          line_total, kot_status, notes, created_at
        ) VALUES (
          @id, @order_id, @outlet_id, @menu_item_id, @menu_item_name,
          @variant_id, @variant_name, @quantity, @unit_price, @addon_total,
          @line_total, 'pending', @notes, @created_at
        )
      `).run({
        id,
        order_id: itemData.order_id,
        outlet_id: itemData.outlet_id || order.outlet_id,
        menu_item_id: itemData.menu_item_id || null,
        menu_item_name: itemData.menu_item_name || itemData.name || 'Unknown Item',
        variant_id: itemData.variant_id || null,
        variant_name: itemData.variant_name || null,
        quantity: qty,
        unit_price: fromPaise(unitP),
        addon_total: fromPaise(addonP),
        line_total: fromPaise(lineP),
        notes: itemData.notes || null,
        created_at: now,
      })
      // Region-aware recompute (service charge + gratuity honoured, synced=0).
      recomputeOrderTotals(itemData.order_id, now)
    })()
    return id
  },

  /**
   * Returns all order items with status 'pending' (not yet sent to kitchen).
   * @param {string} orderId
   * @returns {object[]}
   */
  getPendingItems(orderId) {
    return getDB().prepare(`
      SELECT * FROM order_items WHERE order_id = ? AND kot_status = 'pending'
    `).all(orderId)
  },

  /**
   * Marks all pending items on an order as 'sent' after KOT generation.
   * @param {string} orderId
   */
  markItemsKOTSent(orderId) {
    getDB().prepare(`
      UPDATE order_items SET kot_status = 'sent'
      WHERE order_id = ? AND kot_status = 'pending'
    `).run(orderId)
  },

  /**
   * Returns paginated orders for an outlet with optional filters.
   * @param {string} outletId
   * @param {{ status?: string, date?: string }} filters
   * @returns {object[]}
   */
  getAll(outletId, filters = {}) {
    let sql = `SELECT * FROM orders WHERE outlet_id = ?`
    const params = [outletId]

    // Live Orders passes a COMMA-LIST of statuses ('created,confirmed,held,
    // billed,ready'). The old `status = ?` matched that whole string literally
    // and never hit a row, so offline Live Orders was ALWAYS empty. Split on ','
    // and use IN(...) so each status is matched individually.
    if (filters.status) {
      const statuses = String(filters.status).split(',').map((s) => s.trim()).filter(Boolean)
      if (statuses.length) {
        sql += ` AND status IN (${statuses.map(() => '?').join(',')})`
        params.push(...statuses)
      }
    }
    if (filters.date)   { sql += ` AND date(created_at, 'localtime') = date(?)`; params.push(filters.date) }

    sql += ` ORDER BY created_at DESC LIMIT 100`
    const rows = getDB().prepare(sql).all(...params)
    // UI/cloud read `grand_total`; local column is `total_amount`. Alias so
    // running-order cards and history show the real amount offline (not 0).
    for (const r of rows) r.grand_total = r.grand_total ?? r.total_amount
    if (!rows.length) return rows

    // Same shape as the cloud list, so cards show the table, the items and the
    // kitchen tickets offline too.
    const ids = rows.map((r) => r.id)
    const marks = ids.map(() => '?').join(',')
    const itemsByOrder = {}
    for (const item of getDB().prepare(`
      SELECT *, menu_item_name AS name, line_total AS item_total, addon_total AS addons_total
      FROM order_items WHERE order_id IN (${marks}) ORDER BY created_at
    `).all(...ids)) {
      item.is_kot_sent = item.kot_status !== 'pending'
      ;(itemsByOrder[item.order_id] = itemsByOrder[item.order_id] || []).push(item)
    }
    const kotsByOrder = {}
    for (const k of getDB().prepare(
      `SELECT order_id, COUNT(*) AS n FROM kot WHERE order_id IN (${marks}) GROUP BY order_id`,
    ).all(...ids)) kotsByOrder[k.order_id] = k.n
    for (const r of rows) {
      r.order_items = itemsByOrder[r.id] || []
      r._count = { order_items: r.order_items.length, kots: kotsByOrder[r.id] || 0 }
      r.table = r.table_id ? { id: r.table_id, table_number: r.table_number } : null
      r.is_paid = r.payment_status === 'paid' || r.status === 'paid'
    }
    return rows
  },

  /**
   * Mirror cloud orders into the local store so a terminal that later goes
   * offline can still VIEW history and OPEN / BILL / SETTLE / CANCEL tickets that
   * were created in the cloud (root cause of "amount 0 offline" + "history differs
   * online vs offline"). Mirrored rows are marked synced=1 so the upload queue
   * never re-pushes them, and a locally-created UNSYNCED order (synced=0) is never
   * overwritten — the device's own pending write always wins.
   * @param {object[]} orders  cloud order rows, each optionally with order_items[]
   */
  saveFromSync(orders) {
    if (!Array.isArray(orders) || !orders.length) return
    const db = getDB()
    const isLocalPending = db.prepare(`SELECT 1 FROM orders WHERE id = ? AND synced = 0`)
    // Upsert, never INSERT OR REPLACE: REPLACE deletes the row first and
    // nulls every column not listed (cloud_order_number, discount snapshot,
    // round_off, gratuity, payment splits…) — a mirrored order edited
    // offline afterwards then uploads with its money snapshot wiped.
    const upsertOrder = db.prepare(`
      INSERT INTO orders (
        id, outlet_id, order_number, table_id, table_number, order_type, source, status,
        customer_id, customer_name, customer_phone, covers, notes,
        subtotal, tax_amount, cgst_amount, sgst_amount, service_charge,
        discount_amount, discount_type, discount_value, discount_reason,
        round_off, gratuity, total_amount,
        payment_method, payment_status, invoice_number, synced,
        created_at, updated_at, billed_at, paid_at, cancelled_at, cancellation_reason
      ) VALUES (
        @id, @outlet_id, @order_number, @table_id, @table_number, @order_type, @source, @status,
        @customer_id, @customer_name, @customer_phone, @covers, @notes,
        @subtotal, @tax_amount, @cgst_amount, @sgst_amount, @service_charge,
        @discount_amount, @discount_type, @discount_value, @discount_reason,
        @round_off, @gratuity, @total_amount,
        @payment_method, @payment_status, @invoice_number, 1,
        @created_at, @updated_at, @billed_at, @paid_at, @cancelled_at, @cancellation_reason
      )
      ON CONFLICT(id) DO UPDATE SET
        outlet_id = excluded.outlet_id,
        order_number = excluded.order_number,
        table_id = excluded.table_id,
        table_number = excluded.table_number,
        order_type = excluded.order_type,
        source = excluded.source,
        status = excluded.status,
        customer_id = COALESCE(excluded.customer_id, orders.customer_id),
        customer_name = excluded.customer_name,
        customer_phone = excluded.customer_phone,
        covers = excluded.covers,
        notes = excluded.notes,
        subtotal = excluded.subtotal,
        tax_amount = excluded.tax_amount,
        cgst_amount = excluded.cgst_amount,
        sgst_amount = excluded.sgst_amount,
        service_charge = excluded.service_charge,
        discount_amount = excluded.discount_amount,
        discount_type = COALESCE(excluded.discount_type, orders.discount_type),
        discount_value = COALESCE(excluded.discount_value, orders.discount_value),
        discount_reason = COALESCE(excluded.discount_reason, orders.discount_reason),
        round_off = excluded.round_off,
        gratuity = excluded.gratuity,
        total_amount = excluded.total_amount,
        payment_method = excluded.payment_method,
        payment_status = excluded.payment_status,
        invoice_number = COALESCE(excluded.invoice_number, orders.invoice_number),
        synced = 1,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        billed_at = excluded.billed_at,
        paid_at = excluded.paid_at,
        cancelled_at = excluded.cancelled_at,
        cancellation_reason = COALESCE(excluded.cancellation_reason, orders.cancellation_reason)
    `)
    const delItems = db.prepare(`DELETE FROM order_items WHERE order_id = ?`)
    const insItem = db.prepare(`
      INSERT OR REPLACE INTO order_items (
        id, order_id, outlet_id, menu_item_id, menu_item_name, variant_id, variant_name,
        quantity, unit_price, addon_total, line_total, kot_status, notes
      ) VALUES (
        @id, @order_id, @outlet_id, @menu_item_id, @menu_item_name, @variant_id, @variant_name,
        @quantity, @unit_price, @addon_total, @line_total, @kot_status, @notes
      )
    `)
    const num = (v) => round2(v)
    db.transaction((list) => {
      for (const o of list) {
        if (!o || !o.id || !o.outlet_id) continue
        if (isLocalPending.get(o.id)) continue // device's own pending write wins
        upsertOrder.run({
          id: o.id,
          outlet_id: o.outlet_id,
          order_number: o.order_number ?? null,
          table_id: o.table_id ?? o.table?.id ?? null,
          table_number: o.table_number ?? o.table?.table_number ?? null,
          order_type: o.order_type ?? 'dine_in',
          source: o.source ?? 'pos',
          status: o.status ?? 'created',
          customer_id: o.customer_id ?? o.customer?.id ?? null,
          customer_name: o.customer?.full_name ?? o.customer_name ?? null,
          customer_phone: o.customer?.phone ?? o.customer_phone ?? null,
          covers: o.covers ?? 1,
          notes: o.notes ?? null,
          subtotal: num(o.subtotal),
          tax_amount: num(o.total_tax ?? o.tax_amount),
          cgst_amount: num(o.cgst_amount ?? o.cgst),
          sgst_amount: num(o.sgst_amount ?? o.sgst),
          service_charge: num(o.service_charge),
          discount_amount: num(o.discount_amount),
          discount_type: o.discount_type ?? null,
          discount_value: o.discount_value ?? null,
          discount_reason: o.discount_reason ?? null,
          round_off: num(o.round_off),
          gratuity: num(o.tip_amount ?? o.gratuity),
          total_amount: num(o.grand_total ?? o.total_amount),
          payment_method: o.payment_method ?? o.payments?.[0]?.method ?? null,
          payment_status: o.is_paid ? 'paid' : (o.payment_status ?? 'pending'),
          invoice_number: o.invoice_number ?? null,
          created_at: o.created_at ?? new Date().toISOString(),
          updated_at: o.updated_at ?? new Date().toISOString(),
          billed_at: o.billed_at ?? null,
          paid_at: o.paid_at ?? null,
          cancelled_at: o.cancelled_at ?? null,
          cancellation_reason: o.cancel_reason ?? o.cancellation_reason ?? null,
        })
        // Keep what the cloud has already collected, so the balance is right
        // when this order is settled offline. Never drop local tenders the
        // cloud does not hold yet.
        if (Array.isArray(o.payments)) {
          const cloudLegs = o.payments
            .filter((p) => p.status === 'success' && toPaise(p.amount) > 0)
            .map((p) => ({ id: p.id, method: p.method, amount: fromPaise(toPaise(p.amount)), cloud: true }))
          const sumP = (legs) => legs.reduce((sum, leg) => sum + toPaise(leg.amount), 0)
          const held = parseTenders(db.prepare(`SELECT payment_splits FROM orders WHERE id = ?`).get(o.id)?.payment_splits)
          if (cloudLegs.length && sumP(cloudLegs) >= sumP(held)) {
            db.prepare(`UPDATE orders SET payment_splits = ? WHERE id = ?`).run(JSON.stringify(cloudLegs), o.id)
          }
        }
        // Only replace items when the payload actually carries the array.
        // An explicit [] (split/merge emptied the ticket) must clear local
        // lines; an absent field (list endpoint) must preserve them.
        const items = o.order_items ?? o.items
        if (Array.isArray(items)) {
          delItems.run(o.id)
          for (const it of items) {
            const unitP = toPaise(it.unit_price ?? it.base_price)
            const qty = Math.max(1, Math.trunc(Number(it.quantity) || 1))
            // Cloud addons_total is per-unit; line = (unit + addons) x qty.
            const addonP = toPaise(it.addons_total ?? it.addon_total)
            insItem.run({
              id: it.id || crypto.randomUUID(),
              order_id: o.id,
              outlet_id: o.outlet_id,
              menu_item_id: it.menu_item_id ?? null,
              menu_item_name: it.menu_item_name ?? it.name ?? 'Item',
              variant_id: it.variant_id ?? null,
              variant_name: it.variant_name ?? null,
              quantity: qty,
              unit_price: fromPaise(unitP),
              addon_total: fromPaise(addonP),
              line_total: it.line_total != null || it.item_total != null
                ? round2(it.line_total ?? it.item_total)
                : fromPaise((unitP + addonP) * qty),
              kot_status: it.kot_status ?? (it.is_kot_sent ? 'sent' : 'pending'),
              notes: it.notes ?? null,
            })
          }
        }
      }
    })(orders)
  },

  /**
   * Returns orders not yet synced to the cloud, oldest first.
   * @returns {object[]}
   */
  getUnsyncedOrders() {
    // Park poison orders (>= 10 failed attempts) so they can't block the queue;
    // fewest-attempts first, then oldest, so healthy orders always drain first.
    return getDB().prepare(`
      SELECT * FROM orders
      WHERE synced = 0 AND sync_attempts < 10
      ORDER BY sync_attempts ASC, created_at ASC LIMIT 50
    `).all()
  },

  /**
   * Returns orders that exceeded the sync-attempt ceiling (dead-letter) for a
   * future manual-review UI. These are excluded from getUnsyncedOrders().
   * @returns {object[]}
   */
  getStuckOrders() {
    return getDB().prepare(`
      SELECT * FROM orders
      WHERE synced = 0 AND sync_attempts >= 10
      ORDER BY created_at ASC
    `).all()
  },

  /**
   * Marks an order as successfully synced to the cloud, recording the
   * cloud-allocated order number so receipts stay traceable both ways.
   * @param {string} orderId
   * @param {string|null} cloudOrderNumber
   */
  markSynced(orderId, cloudOrderNumber = null, expectedSnapshot = null) {
    const database = getDB()
    let marked = false
    database.transaction(() => {
      // Conditional on the uploaded snapshot: if the operator mutated the
      // order while the upload was in flight (updated_at moved), the newer
      // state has NOT reached the cloud — leaving synced=0 re-uploads it
      // instead of silently losing the edit.
      const expectedUpdatedAt = typeof expectedSnapshot === 'string'
        ? expectedSnapshot : expectedSnapshot?.updated_at
      const expectedVersion = typeof expectedSnapshot === 'object'
        ? expectedSnapshot?.sync_version : null
      const info = expectedSnapshot
        ? database.prepare(`
            UPDATE orders SET synced = 1, sync_error = NULL, sync_attempts = 0,
              cloud_order_number = COALESCE(?, cloud_order_number)
            WHERE id = ? AND updated_at = ?
              AND (? IS NULL OR COALESCE(sync_version, 0) = ?)
          `).run(
            cloudOrderNumber, orderId, expectedUpdatedAt,
            expectedVersion ?? null, expectedVersion ?? null,
          )
        : database.prepare(`
            UPDATE orders SET synced = 1, sync_error = NULL, sync_attempts = 0,
              cloud_order_number = COALESCE(?, cloud_order_number)
            WHERE id = ?
          `).run(cloudOrderNumber, orderId)
      marked = info.changes > 0
      if (marked) {
        // The legacy sync_queue is bookkeeping only (orders.synced drives
        // upload); clear this order's + its KOTs' rows so it cannot grow
        // forever pretending work is still pending.
        database.prepare(
          `DELETE FROM sync_queue WHERE table_name = 'orders' AND record_id = ?`,
        ).run(orderId)
        database.prepare(`
          DELETE FROM sync_queue WHERE table_name = 'kot'
            AND record_id IN (SELECT id FROM kot WHERE order_id = ?)
        `).run(orderId)
        database.prepare(`UPDATE kot SET synced = 1 WHERE order_id = ?`).run(orderId)
      }
    })()
    return marked
  },

  /**
   * Records the latest sync error on an order WITHOUT changing business state
   * and WITHOUT touching the dead-letter counter. This is the TRANSIENT path:
   * transport blips (404/5xx/network/401) leave sync_attempts untouched so a
   * flaky connection can never park a healthy order in the dead-letter bucket.
   * @param {string} orderId
   * @param {string} error
   */
  markSyncError(orderId, error) {
    getDB().prepare(`
      UPDATE orders SET sync_error = ? WHERE id = ?
    `).run(error, orderId)
  },

  /**
   * Records a PERMANENT sync failure and advances the dead-letter counter.
   * This is the only path that increments sync_attempts — reserved for orders
   * the backend actively rejected (a per-order 'failed' in a 200 batch, or an
   * order that still 400/422s when re-sent alone). getUnsyncedOrders() parks
   * a row once sync_attempts >= 10, so it stops blocking the queue.
   * @param {string} orderId
   * @param {string} error
   */
  markSyncPermanentFailure(orderId, error) {
    getDB().prepare(`
      UPDATE orders SET sync_error = ?, sync_attempts = sync_attempts + 1 WHERE id = ?
    `).run(error, orderId)
  },

  /**
   * End-of-day summary computed from LOCAL orders — lets the manager close
   * the day during an outage. Includes the unsynced count so EOD can warn
   * "N orders not yet uploaded" before the day is treated as final.
   * @param {string} outletId
   * @param {string} [date] - YYYY-MM-DD (defaults to today)
   * @returns {object}
   */
  eodSummary(outletId, date) {
    // Business date is LOCAL: created_at is stored as UTC ISO, so a plain
    // date(created_at) buckets post-midnight IST sales into yesterday.
    const day = date || localDateKey()
    const rows = getDB().prepare(`
      SELECT status, total_amount, tax_amount, discount_amount, payment_method,
             payment_note, payment_splits, synced
      FROM orders
      WHERE outlet_id = ? AND date(created_at, 'localtime') = date(?)
    `).all(outletId, day)

    let orderCount = 0
    let grossP = 0
    let taxP = 0
    let discountP = 0
    let collectedP = 0
    let cancelledCount = 0
    let unsyncedCount = 0
    const byMethod = new Map()
    const addLeg = (method, amountP, offlineCaptured) => {
      const key = method || 'cash'
      const leg = byMethod.get(key) || { method: key, count: 0, amountP: 0, offline_captured: 0 }
      leg.count += 1
      leg.amountP += amountP
      if (offlineCaptured) leg.offline_captured += 1
      byMethod.set(key, leg)
    }

    for (const row of rows) {
      if (row.synced === 0) unsyncedCount += 1
      if (row.status === 'cancelled') { cancelledCount += 1; continue }
      // Merged source tickets are emptied shells — counting them inflates
      // order_count (their money already lives on the target).
      if (row.status === 'merged') continue
      orderCount += 1
      grossP += toPaise(row.total_amount)
      taxP += toPaise(row.tax_amount)
      discountP += toPaise(row.discount_amount)
      if (['paid', 'completed'].includes(row.status)) {
        collectedP += toPaise(row.total_amount)
        // Split tenders break down by leg so cash/UPI/card reconcile.
        let legs = null
        if (row.payment_splits) {
          try { legs = JSON.parse(row.payment_splits) } catch (_) { legs = null }
        }
        if (Array.isArray(legs) && legs.length) {
          for (const leg of legs) addLeg(leg.method, toPaise(leg.amount), !!row.payment_note)
        } else {
          addLeg(row.payment_method, toPaise(row.total_amount), !!row.payment_note)
        }
      }
    }

    return {
      date: day,
      order_count: orderCount,
      gross_sales: fromPaise(grossP),
      total_tax: fromPaise(taxP),
      total_discount: fromPaise(discountP),
      collected: fromPaise(collectedP),
      unsynced_count: unsyncedCount,
      cancelled_count: cancelledCount,
      by_payment_method: [...byMethod.values()].map((leg) => ({
        method: leg.method,
        count: leg.count,
        amount: fromPaise(leg.amountP),
        offline_captured: leg.offline_captured,
      })),
      is_offline_summary: true,
    }
  },

  /** Count of orders not yet uploaded (for the status bar + EOD warning). */
  getUnsyncedCount() {
    const row = getDB().prepare(`SELECT COUNT(*) AS n FROM orders WHERE synced = 0`).get()
    return row?.n || 0
  },

  /**
   * Applies an authoritative cloud conflict resolution without enqueueing
   * another local UPDATE operation.
   * @param {string} orderId
   * @param {string} status
   * @param {object} extra
   */
  applyConflictResolution(orderId, status, extra = {}) {
    const now = new Date().toISOString()
    const fields = [
      'status = @status',
      'synced = 1',
      'sync_error = NULL',
      'updated_at = @updated_at',
    ]
    const params = { orderId, status, updated_at: now }

    if (extra.invoice_number) { fields.push('invoice_number = @invoice_number'); params.invoice_number = extra.invoice_number }
    if (extra.billed_at)      { fields.push('billed_at = @billed_at');           params.billed_at = extra.billed_at }
    if (extra.paid_at)        { fields.push('paid_at = @paid_at');               params.paid_at = extra.paid_at }
    if (extra.payment_method) { fields.push('payment_method = @payment_method'); params.payment_method = extra.payment_method }
    if (extra.cancelled_at)   { fields.push('cancelled_at = @cancelled_at');     params.cancelled_at = extra.cancelled_at }
    if (extra.cancellation_reason) {
      fields.push('cancellation_reason = @cancellation_reason')
      params.cancellation_reason = extra.cancellation_reason
    }

    getDB().prepare(`UPDATE orders SET ${fields.join(', ')} WHERE id = @orderId`).run(params)
  },

  // ── OFFLINE POS ACTIONS (whole-order-state mutations) ─────────────
  // Every method below writes the order's FINAL local state and sets synced = 0
  // so syncEngine.uploadPendingOrders re-sends the full order via POST
  // /orders/sync — the backend forward-merge reconciles it. We never replay
  // each action as its own REST call. Money changes go through
  // recomputeOrderTotals so region-aware totals match OrderDB.create.

  /**
   * Moves an order to a different table: repoints the order (table_id +
   * table_number), frees the old table and seizes the new one. synced = 0.
   * @param {string} orderId
   * @param {string} newTableId
   * @returns {object|null} the updated order (via getById)
   */
  transferTable(orderId, newTableId) {
    const database = getDB()
    const now = new Date().toISOString()
    const order = database.prepare(`SELECT table_id, table_number FROM orders WHERE id = ?`).get(orderId)
    if (!order) return null
    const oldTableId = order.table_id
    const newTable = newTableId
      ? database.prepare(`SELECT table_number FROM tables WHERE id = ?`).get(newTableId)
      : null

    database.transaction(() => {
      database.prepare(`
        UPDATE orders
        SET table_id = @newTableId,
            table_number = @newNumber,
            synced = 0, sync_error = NULL, updated_at = @now
        WHERE id = @orderId
      `).run({
        newTableId: newTableId || null,
        newNumber: newTable?.table_number ?? order.table_number ?? null,
        now,
        orderId,
      })
      // Free the old table (only if it isn't the same table).
      if (oldTableId && oldTableId !== newTableId) {
        database.prepare(`UPDATE tables SET status = 'available', current_order_id = NULL WHERE id = ?`).run(oldTableId)
      }
      // Seize the new table.
      if (newTableId) {
        database.prepare(`UPDATE tables SET status = 'occupied', current_order_id = ? WHERE id = ?`).run(orderId, newTableId)
      }
    })()

    return OrderDB.getById(orderId)
  },

  /**
   * Merges a source order into a target order: moves the source's items and
   * KOTs onto the target, recomputes the target's totals, marks the source
   * 'merged' and frees its table. Both orders end synced = 0.
   * @param {string} sourceOrderId
   * @param {string} targetOrderId
   * @returns {object|null} the updated target order (via getById)
   */
  mergeOrders(sourceOrderId, targetOrderId) {
    const database = getDB()
    const now = new Date().toISOString()
    const source = database.prepare(`SELECT * FROM orders WHERE id = ?`).get(sourceOrderId)
    const target = database.prepare(`SELECT * FROM orders WHERE id = ?`).get(targetOrderId)
    if (!source || !target || sourceOrderId === targetOrderId) return null

    database.transaction(() => {
      // Move items onto the target giving each a FRESH id (insert new + delete
      // original), re-stamping outlet_id defensively. Keeping the source item
      // ids would collide on the OrderItem PK in the cloud if the source order
      // already synced → the target order dead-letters. Re-parent the KOTs
      // (their own PK is untouched, so no collision there).
      const srcItems = database.prepare(`SELECT * FROM order_items WHERE order_id = ?`).all(sourceOrderId)
      const insertMoved = database.prepare(`
        INSERT INTO order_items (
          id, order_id, outlet_id, menu_item_id, menu_item_name,
          variant_id, variant_name, quantity, unit_price, addon_total,
          line_total, kot_status, notes, created_at
        ) VALUES (
          @id, @order_id, @outlet_id, @menu_item_id, @menu_item_name,
          @variant_id, @variant_name, @quantity, @unit_price, @addon_total,
          @line_total, @kot_status, @notes, @created_at
        )
      `)
      for (const it of srcItems) {
        insertMoved.run({ ...it, id: crypto.randomUUID(), order_id: targetOrderId, outlet_id: target.outlet_id })
      }
      database.prepare(`DELETE FROM order_items WHERE order_id = ?`).run(sourceOrderId)
      database.prepare(`UPDATE kot SET order_id = @target WHERE order_id = @source`)
        .run({ target: targetOrderId, source: sourceOrderId })

      // Carry BOTH tickets' money adjustments onto the target: dropping the
      // source discount/gratuity/service charge would silently raise the
      // merged bill above the sum the guests were quoted.
      database.prepare(`
        UPDATE orders SET discount_amount = ?, gratuity = ?, service_charge = ?
        WHERE id = ?
      `).run(
        fromPaise(toPaise(target.discount_amount) + toPaise(source.discount_amount)),
        fromPaise(toPaise(target.gratuity) + toPaise(source.gratuity)),
        fromPaise(toPaise(target.service_charge) + toPaise(source.service_charge)),
        targetOrderId,
      )
      recomputeOrderTotals(targetOrderId, now)

      // Retire the source: terminal 'merged' status, zeroed money, freed table.
      database.prepare(`
        UPDATE orders
        SET status = 'merged', subtotal = 0, tax_amount = 0, cgst_amount = 0,
            sgst_amount = 0, discount_amount = 0, service_charge = 0,
            gratuity = 0, round_off = 0,
            total_amount = 0, synced = 0, sync_error = NULL,
            updated_at = @now
        WHERE id = @source
      `).run({ now, source: sourceOrderId })
      if (source.table_id) {
        database.prepare(`UPDATE tables SET status = 'available', current_order_id = NULL WHERE id = ?`).run(source.table_id)
      }
    })()

    return OrderDB.getById(targetOrderId)
  },

  /**
   * Item-split: creates a NEW local order (device-namespaced number) carrying
   * the given order_item ids, moves those items onto it, and recomputes BOTH
   * orders' totals. Both end synced = 0.
   * @param {string} orderId - the source order
   * @param {{ items: string[] }} payload - order_item ids to move to the new order
   * @returns {{ source: object, newOrder: object }|null}
   */
  splitOrder(orderId, payload = {}) {
    const database = getDB()
    const now = new Date().toISOString()
    const itemIds = (payload.items || payload.item_ids || []).filter(Boolean)
    const source = database.prepare(`SELECT * FROM orders WHERE id = ?`).get(orderId)
    if (!source || !itemIds.length) return null
    // Refuse a split naming no real lines: the old path minted an empty
    // zero-total order that then synced as a phantom ticket.
    const placeholders0 = itemIds.map(() => '?').join(',')
    const validCount = database.prepare(
      `SELECT COUNT(*) AS n FROM order_items WHERE order_id = ? AND id IN (${placeholders0})`,
    ).get(orderId, ...itemIds).n
    if (!validCount) return null

    const outlet = OutletDB.get(source.outlet_id)
    const newId = crypto.randomUUID()
    const newNumber = nextOfflineOrderNumber(outlet)

    database.transaction(() => {
      // 1. New order header — mirrors OrderDB.create's column set; money starts
      //    at 0 and is filled in by the recompute below.
      database.prepare(`
        INSERT INTO orders (
          id, outlet_id, order_number, table_id, table_number,
          order_type, source, status, customer_id, customer_name, customer_phone,
          covers, notes, subtotal, tax_amount, cgst_amount, sgst_amount,
          service_charge, discount_amount, discount_type, discount_value,
          round_off, total_amount, synced, created_at, updated_at
        ) VALUES (
          @id, @outlet_id, @order_number, @table_id, @table_number,
          @order_type, @source, @status, @customer_id, @customer_name, @customer_phone,
          @covers, @notes, 0, 0, 0, 0, 0, 0, NULL, NULL,
          0, 0, 0, @created_at, @updated_at
        )
      `).run({
        id: newId,
        outlet_id: source.outlet_id,
        order_number: newNumber,
        table_id: source.table_id || null,
        table_number: source.table_number || null,
        order_type: source.order_type || 'dine_in',
        source: source.source || 'pos',
        status: source.status || 'active',
        customer_id: source.customer_id || null,
        customer_name: source.customer_name || null,
        customer_phone: source.customer_phone || null,
        covers: source.covers || 1,
        notes: source.notes || null,
        created_at: now,
        updated_at: now,
      })

      // 2. Move the selected items onto the new order. We INSERT a FRESH-id
      //    copy of each moved line on the new order and DELETE the original from
      //    the source — never reuse the source item id. If the source already
      //    synced, that id exists in the cloud; reusing it would collide on the
      //    OrderItem PK → the split order dead-letters. Fresh ids make the new
      //    order's items brand-new to the backend, and the source loses them.
      const placeholders = itemIds.map(() => '?').join(',')
      const movedItems = database.prepare(`
        SELECT * FROM order_items WHERE order_id = ? AND id IN (${placeholders})
      `).all(orderId, ...itemIds)
      const insertMoved = database.prepare(`
        INSERT INTO order_items (
          id, order_id, outlet_id, menu_item_id, menu_item_name,
          variant_id, variant_name, quantity, unit_price, addon_total,
          line_total, kot_status, notes, created_at
        ) VALUES (
          @id, @order_id, @outlet_id, @menu_item_id, @menu_item_name,
          @variant_id, @variant_name, @quantity, @unit_price, @addon_total,
          @line_total, @kot_status, @notes, @created_at
        )
      `)
      for (const it of movedItems) {
        insertMoved.run({ ...it, id: crypto.randomUUID(), order_id: newId, outlet_id: source.outlet_id })
      }
      database.prepare(`
        DELETE FROM order_items WHERE order_id = ? AND id IN (${placeholders})
      `).run(orderId, ...itemIds)

      // 3. Recompute BOTH orders from their new item sets.
      recomputeOrderTotals(newId, now)
      recomputeOrderTotals(orderId, now)
    })()

    return { source: OrderDB.getById(orderId), newOrder: OrderDB.getById(newId) }
  },

  /**
   * Voids (cancels) an order: terminal 'cancelled' status with reason and
   * timestamp, frees its table. synced = 0.
   * @param {string} orderId
   * @param {string} [reason]
   * @returns {object|null} the updated order (via getById)
   */
  voidOrder(orderId, reason) {
    const database = getDB()
    const now = new Date().toISOString()
    const order = database.prepare(`SELECT table_id FROM orders WHERE id = ?`).get(orderId)
    if (!order) return null

    database.transaction(() => {
      database.prepare(`
        UPDATE orders
        SET status = 'cancelled', cancelled_at = @now, cancellation_reason = @reason,
            synced = 0, sync_error = NULL, updated_at = @now
        WHERE id = @orderId
      `).run({ now, reason: reason || null, orderId })
      if (order.table_id) {
        database.prepare(`UPDATE tables SET status = 'available', current_order_id = NULL WHERE id = ?`).run(order.table_id)
      }
    })()

    return OrderDB.getById(orderId)
  },

  /**
   * Voids a single line item: deletes it and recomputes the order totals.
   * synced = 0 (via recomputeOrderTotals).
   * @param {string} orderId
   * @param {string} itemId - order_item id
   * @returns {object|null} the updated order (via getById)
   */
  voidItem(orderId, itemId) {
    const database = getDB()
    const now = new Date().toISOString()
    const exists = database.prepare(`SELECT id FROM order_items WHERE id = ? AND order_id = ?`).get(itemId, orderId)
    if (!exists) return OrderDB.getById(orderId)

    database.transaction(() => {
      database.prepare(`DELETE FROM order_items WHERE id = ? AND order_id = ?`).run(itemId, orderId)
      recomputeOrderTotals(orderId, now)
    })()

    return OrderDB.getById(orderId)
  },

  /**
   * Applies a discount to an order. Mirrors OrderDB.create's derivation:
   * percentage → subtotal × value/100, otherwise a flat amount, clamped to
   * [0, subtotal]. Stores type/value/reason + the derived amount, then
   * recomputes totals. synced = 0.
   * @param {string} orderId
   * @param {{ type?: 'percentage'|'flat', value?: number, reason?: string }} data
   * @returns {object|null} the updated order (via getById)
   */
  applyDiscount(orderId, { type, value, reason } = {}) {
    const database = getDB()
    const now = new Date().toISOString()
    const order = database.prepare(`SELECT id FROM orders WHERE id = ?`).get(orderId)
    if (!order) return null

    const subtotalP = database.prepare(
      `SELECT line_total FROM order_items WHERE order_id = ?`,
    ).all(orderId).reduce((sum, it) => sum + toPaise(it.line_total), 0)
    const rawP = type === 'percentage'
      ? Math.round(subtotalP * (Number(value) || 0) / 100)
      : toPaise(value)
    const discountAmount = fromPaise(Math.min(Math.max(rawP, 0), subtotalP))

    database.transaction(() => {
      database.prepare(`
        UPDATE orders
        SET discount_type = @type, discount_value = @value, discount_reason = @reason,
            discount_amount = @discountAmount
        WHERE id = @orderId
      `).run({
        type: type || null,
        value: value != null ? Number(value) : null,
        reason: reason || null,
        discountAmount,
        orderId,
      })
      recomputeOrderTotals(orderId, now)
    })()

    return OrderDB.getById(orderId)
  },

  /**
   * Comps an order (on the house): sets the discount to the full subtotal so
   * the grand total nets to 0, then recomputes. synced = 0.
   * @param {string} orderId
   * @returns {object|null} the updated order (via getById)
   */
  compOrder(orderId) {
    const database = getDB()
    const now = new Date().toISOString()
    const order = database.prepare(`SELECT id FROM orders WHERE id = ?`).get(orderId)
    if (!order) return null

    const subtotal = fromPaise(database.prepare(
      `SELECT line_total FROM order_items WHERE order_id = ?`,
    ).all(orderId).reduce((sum, it) => sum + toPaise(it.line_total), 0))

    database.transaction(() => {
      database.prepare(`
        UPDATE orders
        SET discount_type = 'percentage', discount_value = 100, discount_reason = 'comp',
            discount_amount = @subtotal
        WHERE id = @orderId
      `).run({ subtotal, orderId })
      recomputeOrderTotals(orderId, now)
    })()

    return OrderDB.getById(orderId)
  },

  /**
   * Updates the order's free-text notes. synced = 0.
   * @param {string} orderId
   * @param {string} notes
   * @returns {object|null} the updated order (via getById)
   */
  updateNotes(orderId, notes) {
    const now = new Date().toISOString()
    const info = getDB().prepare(`
      UPDATE orders SET notes = ?, synced = 0, sync_error = NULL, updated_at = ? WHERE id = ?
    `).run(notes ?? null, now, orderId)
    if (!info.changes) return null
    return OrderDB.getById(orderId)
  },

  /**
   * Updates the order's cover (guest) count. synced = 0.
   * @param {string} orderId
   * @param {number} n
   * @returns {object|null} the updated order (via getById)
   */
  updateCovers(orderId, n) {
    const now = new Date().toISOString()
    const info = getDB().prepare(`
      UPDATE orders SET covers = ?, synced = 0, sync_error = NULL, updated_at = ? WHERE id = ?
    `).run(Math.max(1, Number(n) || 1), now, orderId)
    if (!info.changes) return null
    return OrderDB.getById(orderId)
  },

  /**
   * Adds a gratuity/tip to the order and folds it into the offline total via
   * recomputeOrderTotals (idempotent — always re-derives from the stored
   * amount). synced = 0.
   * @param {string} orderId
   * @param {number} amount
   * @returns {object|null} the updated order (via getById)
   */
  addGratuity(orderId, amount) {
    const database = getDB()
    const now = new Date().toISOString()
    const order = database.prepare(`SELECT id FROM orders WHERE id = ?`).get(orderId)
    if (!order) return null

    database.transaction(() => {
      database.prepare(`UPDATE orders SET gratuity = ? WHERE id = ?`).run(Math.max(0, Number(amount) || 0), orderId)
      recomputeOrderTotals(orderId, now)
    })()

    return OrderDB.getById(orderId)
  },
}

// ─────────────────────────────────────
// KOT OPERATIONS
// ─────────────────────────────────────
const KotDB = {

  /**
   * Creates a KOT and its line items in a single transaction.
   * Queues for cloud sync.
   * @param {object} kotData
   * @param {object[]} items
   * @returns {string} KOT UUID
   */
  create(kotData, items) {
    const database = getDB()
    // Idempotent: retry with the same client KOT id returns it instead of
    // printing a second kitchen ticket.
    if (kotData.id) {
      const existing = database.prepare(`SELECT id FROM kot WHERE id = ?`).get(kotData.id)
      if (existing) return kotData.id
    }
    const id = kotData.id || crypto.randomUUID()
    const now = new Date().toISOString()
    const lines = Array.isArray(items) ? items : []

    // One transaction: header + lines + marking order items sent + queue.
    // These used to be separate writes (mark-sent was a second IPC call), so
    // a crash in between left items 'pending' and the next punch duplicated
    // the KOT in the kitchen.
    database.transaction(() => {
      database.prepare(`
        INSERT INTO kot (id, order_id, outlet_id, kot_number, table_number,
          source, status, items_count, printed_at, synced, created_at)
        VALUES (@id, @order_id, @outlet_id, @kot_number, @table_number,
          @source, 'sent', @items_count, @printed_at, 0, @created_at)
      `).run({
        id,
        order_id: kotData.order_id,
        outlet_id: kotData.outlet_id,
        kot_number: kotData.kot_number ?? null,
        table_number: kotData.table_number ?? null,
        source: kotData.source || 'pos',
        items_count: kotData.items_count ?? lines.length,
        printed_at: kotData.printed_at ?? now,
        created_at: now,
      })
      const insertItem = database.prepare(`
        INSERT INTO kot_items (id, kot_id, order_item_id, menu_item_name, quantity, addons, notes)
        VALUES (@id, @kot_id, @order_item_id, @menu_item_name, @quantity, @addons, @notes)
      `)
      for (const item of lines) {
        insertItem.run({
          id: crypto.randomUUID(),
          kot_id: id,
          order_item_id: item.order_item_id || null,
          menu_item_name: item.menu_item_name || item.name || 'Item',
          quantity: Math.max(1, Math.trunc(Number(item.quantity) || 1)),
          addons: typeof item.addons === 'string' ? item.addons
            : (item.addons ? JSON.stringify(item.addons) : null),
          notes: item.notes || null,
        })
      }
      database.prepare(`
        UPDATE order_items SET kot_status = 'sent'
        WHERE order_id = ? AND kot_status = 'pending'
      `).run(kotData.order_id)
      // KOT state rides the whole-order sync payload: flag the parent order
      // so a KOT created after the order already synced still uploads.
      database.prepare(`
        UPDATE orders SET synced = 0, sync_error = NULL, updated_at = ?,
          status = CASE WHEN status = 'created' THEN 'confirmed' ELSE status END
        WHERE id = ?
      `).run(now, kotData.order_id)
      SyncDB.enqueue('kot', id, 'INSERT', { id, order_id: kotData.order_id })
    })()
    return id
  },

  /**
   * Returns all KOTs for an order with their line items as JSON.
   * @param {string} orderId
   * @returns {object[]}
   */
  getForOrder(orderId) {
    return getDB().prepare(`
      SELECT k.*,
        json_group_array(json_object(
          'name', ki.menu_item_name,
          'qty', ki.quantity,
          'addons', ki.addons,
          'notes', ki.notes
        )) as items
      FROM kot k
      LEFT JOIN kot_items ki ON ki.kot_id = k.id
      WHERE k.order_id = ?
      GROUP BY k.id
      ORDER BY k.created_at
    `).all(orderId)
  },

  /**
   * Returns the outlet's ACTIVE KOTs (status NOT completed/cancelled), shaped
   * EXACTLY like the cloud GET /kitchen/kots row so the offline KDS renders
   * identically. Joins the order for header context, expands per-KOT items,
   * and normalises the local 'sent' status to the cloud's 'pending'.
   * @param {string} outletId
   * @returns {object[]}
   */
  getActiveForOutlet(outletId) {
    const database = getDB()
    const kots = database.prepare(`
      SELECT k.id, k.kot_number, k.status, k.created_at,
             o.order_number AS order_number,
             o.order_type   AS order_type,
             o.table_number AS order_table_number,
             o.notes        AS order_notes
      FROM kot k
      JOIN orders o ON o.id = k.order_id
      WHERE k.outlet_id = ? AND k.status NOT IN ('completed', 'cancelled')
      ORDER BY k.created_at ASC
    `).all(outletId)

    const itemStmt = database.prepare(`
      SELECT id, order_item_id, menu_item_name, quantity, notes, status
      FROM kot_items WHERE kot_id = ?
    `)

    const norm = (s) => (s === 'sent' || !s ? 'pending' : s)

    return kots.map((k) => ({
      id: k.id,
      kot_number: k.kot_number,
      status: norm(k.status),
      created_at: k.created_at,
      items: itemStmt.all(k.id).map((it) => ({
        id: it.id,
        order_item_id: it.order_item_id,
        menu_item_name: it.menu_item_name,
        name: it.menu_item_name,
        quantity: it.quantity,
        notes: it.notes,
        status: norm(it.status),
      })),
      order: {
        order_number: k.order_number,
        order_type: k.order_type,
        table: k.order_table_number != null ? { table_number: k.order_table_number } : null,
        notes: k.order_notes,
      },
    }))
  },

  /**
   * Updates a KOT's status (e.g. pending → ready → completed) so the offline
   * KDS reflects the change, and re-flags the KOT for upload (synced = 0).
   * @param {string} kotId
   * @param {string} status
   * @returns {boolean}
   */
  updateKotStatus(kotId, status) {
    const database = getDB()
    let changed = false
    database.transaction(() => {
      const info = database.prepare(
        `UPDATE kot SET status = ?, synced = 0 WHERE id = ?`,
      ).run(status, kotId)
      changed = info.changes > 0
      if (changed) {
        // KOT status reaches the cloud inside the order sync payload, and
        // upload only sends orders with synced=0. Without flagging the
        // parent, an offline "ready" on an already-synced order never left
        // the device.
        database.prepare(`
          UPDATE orders SET synced = 0, sync_error = NULL, updated_at = ?
          WHERE id = (SELECT order_id FROM kot WHERE id = ?)
        `).run(new Date().toISOString(), kotId)
      }
    })()
    return changed
  },

  /**
   * Updates a single KOT line item's status (ready/served) for the offline KDS
   * and re-flags the parent KOT for upload (synced = 0).
   * @param {string} kotId
   * @param {string} itemId - kot_items id
   * @param {string} status
   * @returns {boolean}
   */
  updateKotItemStatus(kotId, itemId, status) {
    const database = getDB()
    let changed = false
    database.transaction(() => {
      const info = database.prepare(`UPDATE kot_items SET status = ? WHERE id = ? AND kot_id = ?`).run(status, itemId, kotId)
      changed = info.changes > 0
      database.prepare(`UPDATE kot SET synced = 0 WHERE id = ?`).run(kotId)
      if (changed) {
        database.prepare(`
          UPDATE orders SET synced = 0, sync_error = NULL, updated_at = ?
          WHERE id = (SELECT order_id FROM kot WHERE id = ?)
        `).run(new Date().toISOString(), kotId)
      }
    })()
    return changed
  },
}

// ─────────────────────────────────────
// TABLE OPERATIONS
// ─────────────────────────────────────
const TableDB = {

  /**
   * Returns all tables for an outlet with current active order info joined.
   * @param {string} outletId
   * @returns {object[]}
   */
  getAll(outletId) {
    // One row per table with its LATEST live order. A plain LEFT JOIN
    // multiplied the table row per active order, and the status list missed
    // held/ready — a held ticket's table showed 'available' and got re-seated.
    const rows = getDB().prepare(`
      SELECT t.*,
        o.id               as order_id,
        o.total_amount     as order_total,
        o.created_at       as order_started_at,
        o.covers           as order_covers,
        o.status           as order_status,
        o.order_number     as order_number,
        o.payment_status   as order_payment_status
      FROM tables t
      LEFT JOIN orders o ON o.id = (
        SELECT id FROM orders
        WHERE table_id = t.id
          AND status IN ('active','confirmed','billed','created','held','ready')
        ORDER BY created_at DESC LIMIT 1
      )
      WHERE t.outlet_id = ?
      ORDER BY t.table_number
    `).all(outletId)

    // Transform flat rows into nested format matching cloud API response
    return rows.map(row => {
      const table = {
        id: row.id,
        outlet_id: row.outlet_id,
        table_number: row.table_number,
        area_name: row.area_name,
        capacity: row.capacity,
        current_order_id: row.order_id || row.current_order_id || null,
        status: row.order_id ? 'occupied' : (row.status || 'available'),
        orders: [],
      }
      if (row.order_id) {
        table.orders = [{
          id: row.order_id,
          order_number: row.order_number,
          total_amount: row.order_total,
          grand_total: row.order_total,
          is_paid: row.order_payment_status === 'paid',
          created_at: row.order_started_at,
          covers: row.order_covers,
          status: row.order_status,
        }]
      }
      return table
    })
  },

  /**
   * Updates the local status of a table (available / occupied / reserved).
   * @param {string} tableId
   * @param {string} status
   */
  updateStatus(tableId, status) {
    getDB().prepare(`
      UPDATE tables SET status = @status,
        current_order_id = CASE WHEN @status = 'available' THEN NULL ELSE current_order_id END
      WHERE id = @tableId
    `).run({ status, tableId })
  },

  /**
   * Bulk-saves tables from a cloud sync payload.
   * @param {object[]} tables
   */
  saveFromSync(tables) {
    const list = (Array.isArray(tables) ? tables : [])
      .filter((t) => t && t.id && t.outlet_id)
    if (!list.length) return
    const database = getDB()
    // Upsert, never REPLACE: REPLACE wiped current_order_id and reset status
    // to the cloud value even while an unsynced local order occupied the
    // table. Local occupancy wins while a live local order sits there.
    const upsert = database.prepare(`
      INSERT INTO tables (id, outlet_id, table_number, area_name, capacity, status)
      VALUES (@id, @outlet_id, @table_number, @area_name, @capacity, @status)
      ON CONFLICT(id) DO UPDATE SET
        outlet_id = excluded.outlet_id,
        table_number = excluded.table_number,
        area_name = excluded.area_name,
        capacity = excluded.capacity,
        status = CASE WHEN EXISTS (
            SELECT 1 FROM orders WHERE table_id = tables.id AND synced = 0
              AND status IN ('active','confirmed','billed','created','held','ready')
          ) THEN tables.status ELSE excluded.status END
    `)
    database.transaction(() => {
      for (const t of list) {
        upsert.run({
          id: t.id,
          outlet_id: t.outlet_id,
          table_number: t.table_number,
          area_name: t.area?.name ?? t.area_name ?? null,
          capacity: t.seating_capacity ?? t.capacity ?? 4,
          status: t.status ?? 'available',
        })
      }
      // Prune tables the cloud no longer returns for outlets in the payload
      // (deleted tables stayed seatable offline forever), but never a table
      // carrying an unsynced local order.
      const outlets = [...new Set(list.map((t) => t.outlet_id))]
      for (const outletId of outlets) {
        const keep = list.filter((t) => t.outlet_id === outletId).map((t) => t.id)
        const marks = keep.map(() => '?').join(',')
        database.prepare(`
          DELETE FROM tables WHERE outlet_id = ? AND id NOT IN (${marks})
            AND id NOT IN (
              SELECT table_id FROM orders
              WHERE synced = 0 AND table_id IS NOT NULL
                AND status IN ('active','confirmed','billed','created','held','ready')
            )
        `).run(outletId, ...keep)
      }
    })()
  },
}

// ─────────────────────────────────────
// CUSTOMERS (offline lookup cache + queued creates)
// ─────────────────────────────────────
const CustomerDB = {

  /**
   * Searches cached customers by name or phone (for POS attach while offline).
   * @param {string} outletId
   * @param {string} query
   * @returns {object[]}
   */
  search(outletId, query) {
    const q = `%${(query || '').trim()}%`
    return getDB().prepare(`
      SELECT * FROM customers
      WHERE outlet_id = ? AND (name LIKE ? OR phone LIKE ?)
      ORDER BY created_at DESC LIMIT 20
    `).all(outletId, q, q)
  },

  /**
   * Creates a walk-in customer locally; synced to cloud by name+phone
   * (find-or-create server-side), so no UUID coupling is needed.
   * @param {{ outlet_id, name, phone, email? }} data
   * @returns {object} the created row
   */
  createLocal(data) {
    const database = getDB()
    const phone = data.phone ? String(data.phone).trim() : null
    // Dedupe by outlet+phone: creating the same walk-in twice offline used
    // to mint two rows; both uploaded to the same cloud customer and the
    // second id-remap crashed on the PK, wedging it unsynced forever.
    if (phone) {
      const existing = database.prepare(
        `SELECT * FROM customers WHERE outlet_id = ? AND phone = ? ORDER BY created_at ASC LIMIT 1`,
      ).get(data.outlet_id, phone)
      if (existing) return { ...existing }
    }
    const id = crypto.randomUUID()
    database.transaction(() => {
      database.prepare(`
        INSERT INTO customers (id, outlet_id, name, phone, email, synced)
        VALUES (?, ?, ?, ?, ?, 0)
      `).run(id, data.outlet_id, data.name || null, phone, data.email || null)
      SyncDB.enqueue('customers', id, 'INSERT', { id, outlet_id: data.outlet_id })
    })()
    return { id, ...data, phone }
  },

  /**
   * Bulk-saves customers from a cloud sync payload (lookup cache).
   * Cloud customer rows carry NO outlet_id (customers belong to a tenant via
   * orders), so the caller passes the synced outlet as fallback — without
   * it every row violated NOT NULL and the whole cache silently failed.
   * Locally-created unsynced rows are never overwritten.
   * @param {object[]} customers
   * @param {string} [outletIdFallback]
   */
  saveFromSync(customers, outletIdFallback = null) {
    const fallback = outletIdFallback || SettingsDB.get('outlet_id')
    const list = (Array.isArray(customers) ? customers : [])
      .filter((c) => c && c.id && (c.outlet_id || fallback))
    if (!list.length) return
    const insert = getDB().prepare(`
      INSERT INTO customers (id, outlet_id, name, phone, email, synced)
      VALUES (@id, @outlet_id, @name, @phone, @email, 1)
      ON CONFLICT(id) DO UPDATE SET
        outlet_id = excluded.outlet_id,
        name = excluded.name,
        phone = excluded.phone,
        email = excluded.email,
        synced = 1
      WHERE customers.synced = 1
    `)
    getDB().transaction(() => {
      for (const c of list) {
        insert.run({
          id: c.id,
          outlet_id: c.outlet_id || fallback,
          name: c.name || c.full_name || null,
          phone: c.phone || null,
          email: c.email || null,
        })
      }
    })()
  },

  /** Locally-created customers awaiting upload (dead-lettered ones parked). */
  getUnsynced() {
    return getDB().prepare(
      `SELECT * FROM customers WHERE synced = 0 AND COALESCE(sync_attempts, 0) < 10 ORDER BY created_at ASC`,
    ).all()
  },

  /** Marks a locally-created customer as uploaded. */
  markSynced(id) {
    const database = getDB()
    database.transaction(() => {
      database.prepare(
        `UPDATE customers SET synced = 1, sync_error = NULL WHERE id = ?`,
      ).run(id)
      database.prepare(
        `DELETE FROM sync_queue WHERE table_name = 'customers' AND record_id = ?`,
      ).run(id)
    })()
  },

  /**
   * Records a customer upload failure. Only permanent rejections advance
   * the dead-letter counter (same discipline as orders/outbox).
   */
  markSyncFailure(id, error, { permanent = false } = {}) {
    if (permanent) {
      getDB().prepare(`
        UPDATE customers
        SET sync_error = ?, sync_attempts = COALESCE(sync_attempts, 0) + 1
        WHERE id = ?
      `).run(error, id)
    } else {
      getDB().prepare(`UPDATE customers SET sync_error = ? WHERE id = ?`).run(error, id)
    }
  },

  /** Returns a single cached customer row by id (or null). */
  getById(id) {
    return getDB().prepare(`SELECT * FROM customers WHERE id = ?`).get(id) || null
  },

  /**
   * Rewrites a locally-created customer's id to the server-allocated cloud id,
   * repointing any orders that reference it — in ONE transaction — so the order
   * FK never fails on upload. Marks the row synced. If the cloud id matches the
   * local id (or is falsy) this is just a markSynced. If a row with the cloud
   * id already exists (duplicate local creates), the local row is merged into
   * it instead of crashing on the PK.
   * @param {string} localId
   * @param {string|null} cloudId
   */
  remapId(localId, cloudId) {
    if (!cloudId || cloudId === localId) {
      this.markSynced(localId)
      return
    }
    const database = getDB()
    database.transaction(() => {
      database.prepare(`UPDATE orders SET customer_id = @cloud WHERE customer_id = @local`)
        .run({ cloud: cloudId, local: localId })
      const clash = database.prepare(`SELECT id FROM customers WHERE id = ?`).get(cloudId)
      if (clash) {
        database.prepare(`DELETE FROM customers WHERE id = ?`).run(localId)
        database.prepare(
          `UPDATE customers SET synced = 1, sync_error = NULL WHERE id = ?`,
        ).run(cloudId)
      } else {
        database.prepare(
          `UPDATE customers SET id = @cloud, synced = 1, sync_error = NULL WHERE id = @local`,
        ).run({ cloud: cloudId, local: localId })
      }
      database.prepare(
        `DELETE FROM sync_queue WHERE table_name = 'customers' AND record_id IN (?, ?)`,
      ).run(localId, cloudId)
    })()
  },
}

// ─────────────────────────────────────
// SYNC QUEUE
// ─────────────────────────────────────
const SyncDB = {

  /**
   * Adds a record operation to the upload queue.
   * @param {string} tableName
   * @param {string} recordId
   * @param {'INSERT'|'UPDATE'|'DELETE'} operation
   * @param {object} data
   */
  enqueue(tableName, recordId, operation, data) {
    const database = getDB()
    // One pending row per record+operation: every offline mutation used to
    // append another row and nothing ever drained this queue, so it grew
    // unboundedly while pretending work was pending. Refresh in place.
    const existing = database.prepare(
      `SELECT id FROM sync_queue WHERE table_name = ? AND record_id = ? AND operation = ? LIMIT 1`,
    ).get(tableName, recordId, operation)
    if (existing) {
      database.prepare(
        `UPDATE sync_queue SET data = ?, created_at = datetime('now') WHERE id = ?`,
      ).run(JSON.stringify(data), existing.id)
      return existing.id
    }
    const info = database.prepare(`
      INSERT INTO sync_queue (table_name, record_id, operation, data)
      VALUES (?, ?, ?, ?)
    `).run(tableName, recordId, operation, JSON.stringify(data))
    return info.lastInsertRowid
  },

  /**
   * Returns up to 20 pending records with fewer than 3 failed attempts.
   * @returns {object[]}
   */
  getPending() {
    return getDB().prepare(`
      SELECT * FROM sync_queue WHERE attempts < 3 ORDER BY created_at ASC LIMIT 20
    `).all()
  },

  /**
   * Removes a successfully synced record from the queue.
   * @param {number} id
   */
  markSuccess(id) {
    getDB().prepare(`DELETE FROM sync_queue WHERE id = ?`).run(id)
  },

  /**
   * Increments attempt count and logs the error for a failed sync.
   * @param {number} id
   * @param {string} error
   */
  markFailed(id, error) {
    getDB().prepare(`
      UPDATE sync_queue SET attempts = attempts + 1, last_error = ? WHERE id = ?
    `).run(error, id)
  },

  /** Clears the entire sync queue (use only after full re-sync). */
  clearAll() {
    getDB().prepare(`DELETE FROM sync_queue`).run()
  },

  /**
   * Persists an offline/cloud conflict resolution for audit and diagnostics.
   * @param {object} conflict
   * @returns {string}
   */
  logConflict(conflict) {
    const id = conflict.id || crypto.randomUUID()
    getDB().prepare(`
      INSERT INTO sync_conflicts (
        id, outlet_id, table_name, record_id, conflict_type, cloud_status,
        local_status, resolution, payload, resolved_at, created_at
      ) VALUES (
        @id, @outlet_id, @table_name, @record_id, @conflict_type, @cloud_status,
        @local_status, @resolution, @payload, @resolved_at, @created_at
      )
    `).run({
      id,
      outlet_id: conflict.outlet_id,
      table_name: conflict.table_name,
      record_id: conflict.record_id,
      conflict_type: conflict.conflict_type,
      cloud_status: conflict.cloud_status || null,
      local_status: conflict.local_status || null,
      resolution: conflict.resolution,
      payload: JSON.stringify(conflict.payload || {}),
      resolved_at: conflict.resolved_at || new Date().toISOString(),
      created_at: conflict.created_at || new Date().toISOString(),
    })
    return id
  },

  /**
   * Returns recent sync conflicts for an outlet.
   * @param {string} outletId
   * @param {number} limit
   * @returns {object[]}
   */
  getConflicts(outletId, limit = 50) {
    return getDB().prepare(`
      SELECT * FROM sync_conflicts
      WHERE outlet_id = ?
      ORDER BY created_at DESC
      LIMIT ?
    `).all(outletId, limit)
  },
}

// ─────────────────────────────────────
// GENERIC API WRITE OUTBOX
// ─────────────────────────────────────
/**
 * The universal offline-write queue. Any module's failed axios write is
 * enqueued as a raw request (method + url + JSON body) and replayed FIFO by
 * SyncEngine.drainOutbox() once the network returns. Separate from sync_queue
 * (which is order/kot/customer specific) — this is the generic mechanism every
 * other module (menu, inventory, settings, …) rides on.
 */
const OutboxDB = {

  /**
   * Enqueues a single offline write for later replay.
   * @param {{ uuid?: string, method: string, url: string, body?: any }} rec
   *   - body may be a string (already serialized) or an object (serialized here)
   * @returns {number} the new row id
   */
  enqueue({ uuid, method, url, body } = {}) {
    const serialized = body == null
      ? null
      : (typeof body === 'string' ? body : JSON.stringify(body))
    const database = getDB()
    const clientUuid = uuid || crypto.randomUUID()
    // Exactly-once enqueue: a retried IPC call with the same uuid returns
    // the existing row instead of queueing a second replay of a possibly
    // non-idempotent write.
    const existing = database.prepare(
      `SELECT id FROM api_outbox WHERE uuid = ?`,
    ).get(clientUuid)
    if (existing) return existing.id
    const info = database.prepare(`
      INSERT INTO api_outbox (uuid, method, url, body, status, attempts)
      VALUES (?, ?, ?, ?, 'pending', 0)
    `).run(clientUuid, method || 'POST', url, serialized)
    return info.lastInsertRowid
  },

  /**
   * Returns pending writes ready for replay (attempts under the ceiling),
   * oldest first so replay is strict FIFO.
   * @param {number} [limit=50]
   * @returns {object[]}
   */
  pending(limit = 50) {
    return getDB().prepare(`
      SELECT * FROM api_outbox
      WHERE status = 'pending' AND attempts < 10
      ORDER BY id ASC LIMIT ?
    `).all(limit)
  },

  /**
   * Marks a write as successfully replayed.
   * @param {number} id
   */
  markDone(id) {
    getDB().prepare(`
      UPDATE api_outbox SET status = 'done', last_error = NULL WHERE id = ?
    `).run(id)
  },

  /**
   * Records a replay failure. Only a PERMANENT failure (4xx the backend will
   * never accept — 400/422) advances the attempts counter toward the
   * dead-letter ceiling; a TRANSIENT failure (404/5xx/network) leaves attempts
   * untouched so a flaky connection can never park a healthy write.
   * @param {number} id
   * @param {string} error
   * @param {{ permanent?: boolean }} [opts]
   */
  markFailed(id, error, { permanent = false } = {}) {
    if (permanent) {
      getDB().prepare(`
        UPDATE api_outbox SET attempts = attempts + 1, last_error = ? WHERE id = ?
      `).run(error, id)
    } else {
      getDB().prepare(`
        UPDATE api_outbox SET last_error = ? WHERE id = ?
      `).run(error, id)
    }
  },

  /**
   * Returns writes that hit the attempt ceiling (dead-letter) for a future
   * manual-review UI. Excluded from pending().
   * @returns {object[]}
   */
  stuck() {
    return getDB().prepare(`
      SELECT * FROM api_outbox
      WHERE status = 'pending' AND attempts >= 10
      ORDER BY id ASC
    `).all()
  },

  /** Count of writes still awaiting replay (for the status bar). */
  pendingCount() {
    const row = getDB().prepare(`
      SELECT COUNT(*) AS n FROM api_outbox WHERE status = 'pending'
    `).get()
    return row?.n || 0
  },
}

// ─────────────────────────────────────
// SETTINGS
// ─────────────────────────────────────
const SettingsDB = {

  /**
   * Retrieves a cached setting value by key.
   * @param {string} key
   * @returns {any|null}
   */
  get(key) {
    const row = getDB().prepare(`SELECT value FROM settings WHERE key = ?`).get(key)
    if (!row || row.value == null) return null
    try { return JSON.parse(row.value) } catch (_) { return row.value }
  },

  /**
   * Persists a setting value (any JSON-serializable value).
   * @param {string} key
   * @param {any} value
   */
  set(key, value) {
    getDB().prepare(`
      INSERT OR REPLACE INTO settings (key, value, updated_at)
      VALUES (?, ?, datetime('now'))
    `).run(key, JSON.stringify(value))
  },
}

// ─────────────────────────────────────
// OUTLET
// ─────────────────────────────────────
const OutletDB = {
  /**
   * Save outlet data from cloud sync for offline bill header.
   */
  save(outlet) {
    if (!outlet || !outlet.id) return
    // Region signals (code/country/currency/abn) are what let the offline
    // biller and receipt know an outlet is Australian — never drop them.
    // Fields absent from a sparse payload preserve the cached value instead
    // of being nulled (REPLACE wiped them), and gst_rate 0 stays 0.
    const ho = outlet.head_office || {}
    const existing = OutletDB.get(outlet.id) || {}
    const pick = (...vals) => vals.find((v) => v !== undefined && v !== null)
    getDB().prepare(`
      INSERT OR REPLACE INTO outlets
        (id, name, address, city, state, gstin, fssai, phone, logo_url,
         gst_rate, service_charge, code, country_code, region, currency, abn,
         gst_inclusive, synced_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
    `).run(
      outlet.id,
      pick(outlet.name, existing.name, 'Restaurant'),
      pick(outlet.address, existing.address) ?? null,
      pick(outlet.city, existing.city) ?? null,
      pick(outlet.state, existing.state) ?? null,
      pick(outlet.gstin, existing.gstin) ?? null,
      pick(outlet.fssai, outlet.fssai_number, existing.fssai) ?? null,
      pick(outlet.phone, existing.phone) ?? null,
      pick(outlet.logo_url, existing.logo_url) ?? null,
      pick(outlet.gst_rate, existing.gst_rate, 5),
      pick(outlet.service_charge, existing.service_charge, 0),
      pick(outlet.code, existing.code) ?? null,
      pick(outlet.country_code, ho.country_code,
        outlet.country === 'Australia' ? 'AU' : undefined, existing.country_code) ?? null,
      pick(outlet.region, ho.region, existing.region) ?? null,
      pick(outlet.currency, ho.currency, existing.currency) ?? null,
      pick(outlet.abn, ho.abn, existing.abn) ?? null,
      (pick(outlet.gst_inclusive, ho.gst_inclusive, existing.gst_inclusive) ? 1 : 0)
    )
  },

  /**
   * Get outlet by id.
   */
  get(outletId) {
    return getDB().prepare(`SELECT * FROM outlets WHERE id = ?`).get(outletId) || null
  },
}

/**
 * Returns the absolute path to the SQLite database file.
 * Useful for diagnostic logging.
 * @returns {string}
 */
function getDBPath() {
  return getDbPath()
}

// ─────────────────────────────────────
// RESERVATIONS (offline read cache; new/edited reservations queue via the
// generic api_outbox and replay on reconnect — same pattern as tables)
// ─────────────────────────────────────
const ReservationDB = {
  /**
   * Bulk-saves reservations from a cloud sync payload (offline read cache).
   * @param {object[]} list
   */
  saveFromSync(list) {
    if (!Array.isArray(list) || !list.length) return
    const insert = getDB().prepare(`
      INSERT OR REPLACE INTO reservations (
        id, outlet_id, table_id, customer_name, customer_phone, party_size,
        reservation_date, reservation_time, duration_minutes, status, notes, synced
      ) VALUES (
        @id, @outlet_id, @table_id, @customer_name, @customer_phone, @party_size,
        @reservation_date, @reservation_time, @duration_minutes, @status, @notes, 1
      )
    `)
    getDB().transaction((rows) => {
      for (const r of rows) {
        if (!r || !r.id || !r.outlet_id) continue
        insert.run({
          id: r.id,
          outlet_id: r.outlet_id,
          table_id: r.table_id ?? r.table?.id ?? null,
          customer_name: r.customer_name ?? r.customer?.full_name ?? null,
          customer_phone: r.customer_phone ?? r.customer?.phone ?? null,
          party_size: r.party_size ?? 2,
          reservation_date: r.reservation_date ?? null,
          reservation_time: r.reservation_time ?? null,
          duration_minutes: r.duration_minutes ?? 90,
          status: r.status ?? 'confirmed',
          notes: r.notes ?? null,
        })
      }
    })(list)
  },

  /**
   * Cached reservations for an outlet (optionally one date), shaped like the
   * cloud row so the UI renders offline instead of showing an empty list.
   * @param {string} outletId
   * @param {string} [date] YYYY-MM-DD
   * @returns {object[]}
   */
  getAll(outletId, date) {
    let sql = `SELECT * FROM reservations WHERE outlet_id = ?`
    const params = [outletId]
    if (date) { sql += ` AND reservation_date = ?`; params.push(date) }
    sql += ` ORDER BY reservation_date DESC, reservation_time ASC`
    return getDB().prepare(sql).all(...params).map((r) => ({
      ...r,
      table: r.table_id ? { id: r.table_id } : null,
    }))
  },
}

module.exports = {
  getDB,
  closeDB,
  toPaise,
  fromPaise,
  round2,
  localDateKey,
  MenuDB,
  OrderDB,
  KotDB,
  TableDB,
  SyncDB,
  OutboxDB,
  SettingsDB,
  OutletDB,
  CustomerDB,
  ReservationDB,
  getDBPath,
  // Tax + numbering engine (exported for main-process IPC + tests)
  resolveTaxConfig,
  computeTotals,
  getDeviceId,
  nextOfflineOrderNumber,
  nextOfflineInvoiceNumber,
}
