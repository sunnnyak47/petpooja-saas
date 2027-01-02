const {
  OrderDB, KotDB, TableDB,
  MenuDB, SyncDB, OutboxDB, SettingsDB, OutletDB, CustomerDB, ReservationDB,
  toPaise, fromPaise,
} = require('../database/localDB')
const { BrowserWindow } = require('electron')

// Long enough for a cold backend start, short enough that a dead connection
// cannot hold the single-flight sync cycle open forever.
const REQUEST_TIMEOUT_MS = 90 * 1000
const fetch = (url, options = {}) =>
  globalThis.fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...options })

const DEFAULT_API_URL = 'https://petpooja-saas.onrender.com/api'

/**
 * Backend base URL for sync. The shell config (electron-store apiUrl, mirrored
 * into SettingsDB by main's set-config) wins over the production default —
 * previously sync ALWAYS hit production even when the renderer was pointed
 * at another backend, uploading one tenant's orders to the wrong cloud.
 */
function getApiUrl() {
  // Env override first: staging / self-hosted builds without a rebuild.
  let raw = process.env.PETPOOJA_API_URL || process.env.API_URL || null
  try { raw = raw || SettingsDB.get('api_url') || SettingsDB.get('apiUrl') } catch (_) { /* db not ready */ }
  if (!raw || typeof raw !== 'string') return DEFAULT_API_URL
  const trimmed = raw.replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(trimmed)) return DEFAULT_API_URL
  return trimmed.endsWith('/api') ? trimmed : `${trimmed}/api`
}

const isUuid = (v) => typeof v === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v)
const trunc = (v, max) => (v == null ? undefined : String(v).slice(0, max) || undefined)
const money = (v) => fromPaise(toPaise(v))

/**
 * Backend per-order 'failed' errors that will never succeed on retry
 * (validateOfflineOrderMoney / scope / locked-EOD / invoice clash).
 * Anything else (DB outage surfacing as err.message, etc.) is transient —
 * incrementing the dead-letter counter for it parks healthy orders during
 * a backend incident.
 */
const PERMANENT_SYNC_ERROR = /outlet not found|outlet not in scope|different outlet|discount_amount exceeds|collected exceeds|exceeds tax_amount|invalid item|item total_price|items do not sum|subtotal but no items|does not reconcile|paid order total cannot|payment_method|cannot be recorded|loyalty_points|is in the future|offline sync window|invoice_number already used|locked EOD|invalid (subtotal|tax_amount|discount_amount|total_amount|service_charge|created_at|paid_at|billed_at)/i

// Exponential backoff schedule for failed sync cycles (ms): 30s → 60s → 120s, capped at 300s
const RETRY_BASE_MS = 30 * 1000
const RETRY_CAP_MS = 5 * 60 * 1000

class SyncEngine {
  constructor() {
    this.isOnline = false
    this.isSyncing = false
    this.syncInterval = null
    this.lastSync = null
    this.consecutiveFailures = 0
    this.retryTimer = null
    this.cycleRunning = false
    this.cycleQueued = false
  }

  setOnlineStatus(online) {
    this.isOnline = online
    if (online) {
      // Trigger sync when coming online
      this.syncAll()
    }
  }

  notifyRenderer(channel, data) {
    const windows = BrowserWindow.getAllWindows()
    windows.forEach(win => {
      if (!win.isDestroyed()) {
        win.webContents.send(channel, data)
      }
    })
  }

  /**
   * Every sync-status notification carries `pending` (count of local orders
   * not yet uploaded) so the renderer status bar can show
   * "N orders pending sync" at all times.
   */
  notifySyncStatus(status, message, extra = {}) {
    let pending = 0
    let outbox_pending = 0
    try { pending = OrderDB.getUnsyncedCount() } catch (_) { /* db not ready */ }
    // Generic write-outbox depth — the renderer status bar shows unsynced
    // orders AND queued offline writes (menu/inventory/settings/… edits).
    try { outbox_pending = OutboxDB.pendingCount() } catch (_) { /* db not ready */ }
    this.notifyRenderer('sync-status', { status, message, pending, outbox_pending, ...extra })
  }

  // ─────────────────────────────
  // DOWNLOAD FROM CLOUD
  // Called on app start + hourly
  // ─────────────────────────────
  /**
   * Pulls menu, tables, outlet, customers and staff into the local cache.
   * @param {string} outletId
   * @returns {boolean} false if the cycle errored (used for retry backoff)
   */
  async downloadFromCloud(outletId) {
    if (!this.isOnline) return true
    // No token → not logged in → do not sync. Skip the whole cycle (no fetch)
    // and report success so this no-op never trips the retry backoff.
    if (!this.hasAuth()) return true

    // Each step gets its OWN try/catch so one failure cannot block the rest,
    // but failures are COUNTED and reported: previously a 500 on menu/tables
    // still advanced last_sync and notified 'Data synced successfully', so
    // the operator trusted a stale offline cache.
    const failures = []
    const stepFailed = (name, err) => {
      failures.push(name)
      console.error(`${name} sync step failed:`, err?.message || err)
    }
    try {
      this.notifySyncStatus('downloading', 'Updating menu from cloud...')

      // Download menu — categories and items live on separate endpoints
      try {
        const [catRes, itemsRes] = await Promise.all([
          fetch(
            `${getApiUrl()}/menu/categories?outlet_id=${outletId}`,
            { headers: this.getHeaders() }
          ),
          fetch(
            `${getApiUrl()}/menu/items?outlet_id=${outletId}&limit=5000`,
            { headers: this.getHeaders() }
          ),
        ])

        let categories = []
        let items = []
        if (catRes.ok) {
          const body = await catRes.json()
          categories = body.data?.categories || body.data?.data || body.data || []
        } else stepFailed('Menu categories', new Error(`HTTP ${catRes.status}`))
        if (itemsRes.ok) {
          const body = await itemsRes.json()
          items = body.data?.items || body.data?.data || body.data || []
        } else stepFailed('Menu items', new Error(`HTTP ${itemsRes.status}`))
        if (!Array.isArray(categories)) categories = []
        if (!Array.isArray(items)) items = []
        // Only save the halves that actually downloaded: saving an empty
        // array for a failed half must not prune the cached half.
        MenuDB.saveMenuFromSync(
          catRes.ok ? categories : [],
          itemsRes.ok ? items : [],
        )
      } catch (e) { stepFailed('Menu', e) }

      try { await this.downloadTables(outletId) } catch (e) { stepFailed('Tables', e) }

      // Download outlet info (for offline bill header + region/tax config).
      // OutletDB.save handles head_office fallbacks internally.
      try {
        const outletRes = await fetch(
          `${getApiUrl()}/auth/me`,
          { headers: this.getHeaders() }
        )
        if (outletRes.ok) {
          const me = await outletRes.json()
          const user = me.data?.user || {}
          const candidates = [
            me.data?.outlet, user.outlet,
            ...(me.data?.outlets || []), ...(user.outlets || []),
          ].filter(Boolean)
          // Cache ONLY the outlet being synced. Taking outlets[0] for a
          // multi-outlet user stored another outlet's tax/region config and
          // offline bills were computed for the wrong outlet.
          const outlet = candidates.find((o) => o.id === outletId)
            || (candidates.length === 1 ? candidates[0] : null)
          if (outlet && outlet.id === outletId) OutletDB.save(outlet)
          else if (outletId) stepFailed('Outlet', new Error('auth/me returned no matching outlet'))
        } else stepFailed('Outlet', new Error(`HTTP ${outletRes.status}`))
      } catch (e) { stepFailed('Outlet', e) }

      // Download customers cache (for offline lookup/attach at the POS)
      try {
        const custRes = await fetch(
          `${getApiUrl()}/customers?outlet_id=${outletId}&limit=500`,
          { headers: this.getHeaders() }
        )
        if (custRes.ok) {
          const body = await custRes.json()
          const customers = body.data?.data || body.data || []
          // Cloud customer rows have no outlet_id; pass the synced outlet.
          if (Array.isArray(customers)) CustomerDB.saveFromSync(customers, outletId)
        } else stepFailed('Customers', new Error(`HTTP ${custRes.status}`))
      } catch (e) { stepFailed('Customers', e) }

      // Download staff (for offline PIN verify)
      try {
        const staffRes = await fetch(
          `${getApiUrl()}/staff?outlet_id=${outletId}&limit=100`,
          { headers: this.getHeaders() }
        )
        if (staffRes.ok) {
          const staff = await staffRes.json()
          this.saveStaffLocally(staff.data?.data || staff.data || [])
        } else stepFailed('Staff', new Error(`HTTP ${staffRes.status}`))
      } catch (e) { stepFailed('Staff', e) }

      // Download recent orders (open tickets + recent history) so a terminal that
      // goes offline can view history and bill / settle / cancel CLOUD-created
      // tickets. Mirrored rows are synced=1 (OrderDB.saveFromSync) and never clobber
      // a local unsynced write. Fixes "amount 0 offline" + "history differs".
      try { await this.downloadOrders(outletId) } catch (e) { stepFailed('Orders', e) }

      // Download reservations so the Reservations screen shows cached data offline
      // (new/edited ones queue via the api_outbox and replay on reconnect).
      try {
        const resvRes = await fetch(
          `${getApiUrl()}/reservations?outlet_id=${outletId}`,
          { headers: this.getHeaders() }
        )
        if (resvRes.ok) {
          const body = await resvRes.json()
          const list = body.data?.data || body.data?.reservations || body.data || []
          if (Array.isArray(list)) ReservationDB.saveFromSync(list)
        } else stepFailed('Reservations', new Error(`HTTP ${resvRes.status}`))
      } catch (e) { stepFailed('Reservations', e) }

      if (failures.length) {
        this.notifySyncStatus(
          'error',
          `Sync incomplete — failed: ${failures.join(', ')} (offline cache may be stale)`,
          { failed_steps: failures },
        )
        return false
      }
      SettingsDB.set('last_sync', new Date().toISOString())
      this.notifySyncStatus('success', 'Data synced successfully')
      return true

    } catch (err) {
      console.error('Download sync failed:', err)
      this.notifySyncStatus('error', 'Sync failed — working offline')
      return false
    }
  }

  /** Copies table state for the outlet into the local cache. */
  async downloadTables(outletId) {
    const res = await fetch(`${getApiUrl()}/orders/tables?outlet_id=${outletId}`, { headers: this.getHeaders() })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const body = await res.json()
    const tables = body.data?.tables || body.data?.data || body.data || []
    if (Array.isArray(tables)) TableDB.saveFromSync(tables)
  }

  /** Mirrors recent orders; the device's own unsynced changes always win. */
  async downloadOrders(outletId) {
    const res = await fetch(`${getApiUrl()}/orders?outlet_id=${outletId}&limit=200`, { headers: this.getHeaders() })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const body = await res.json()
    const orders = body.data?.data || body.data?.orders || body.data || []
    if (Array.isArray(orders)) OrderDB.saveFromSync(orders)
  }

  /**
   * Quick copy of live orders and tables, run after every change so an outage
   * seconds later still leaves every open bill on the device. The regular sync
   * cycle covers the same data, so a failure here is only logged.
   * @param {string} outletId
   * @returns {Promise<boolean>} true when the local copy was refreshed
   */
  async refreshLive(outletId) {
    if (!outletId || !this.isOnline || !this.hasAuth() || this.cycleRunning) return false
    try {
      await this.downloadOrders(outletId)
      await this.downloadTables(outletId)
      return true
    } catch (err) {
      console.warn('[sync] live refresh skipped:', err.message)
      return false
    }
  }

  // ─────────────────────────────
  // GENERIC WRITE OUTBOX DRAIN
  // The universal offline-write replay
  // ─────────────────────────────
  /**
   * Replays queued offline writes (any module's failed axios mutation) FIFO.
   * Each row is a raw request: method + axios path (url) + JSON body string.
   * The stored url is the axios path (e.g. '/menu/categories'), so replay
   * prefixes API_URL (already '…/api').
   *
   * Status handling mirrors the order-sync discipline so a flaky connection
   * can never dead-letter a healthy write:
   *   2xx              — replayed → markDone.
   *   400/422          — backend permanently rejected it → markFailed PERMANENT
   *                      (increments attempts toward the dead-letter ceiling).
   *   401              — token stale → transient. STOP draining now (no attempts
   *                      increment); the renderer's auth refresh pushes a fresh
   *                      token and the next cycle resumes from this same row.
   *   404/5xx/network  — transient transport → markFailed transient (attempts
   *                      untouched); backoff retries.
   * Skips entirely when offline or unauthenticated (hasAuth()).
   */
  async drainOutbox() {
    if (!this.isOnline) return { ok: true, drained: 0 }
    // No token → not logged in → do not replay. Skip entirely: no fetch, no
    // attempts increment — exactly like the order/customer upload paths.
    if (!this.hasAuth()) return { ok: true, drained: 0 }

    let drained = 0
    // Loop batches so a >50 backlog drains in one cycle, with a hard cap so
    // a pathological queue cannot spin the main process forever.
    for (let batch = 0; batch < 20; batch++) {
      let rows = []
      try {
        rows = OutboxDB.pending()
      } catch (err) {
        console.error('Outbox drain: failed to read pending rows:', err)
        return { ok: false, drained }
      }
      if (rows.length === 0) return { ok: true, drained }
      if (batch === 0) {
        this.notifySyncStatus('uploading', `Replaying ${rows.length} offline writes...`)
      }

      for (const row of rows) {
        // Stored urls are axios paths ('/menu/categories'). Anything else
        // (absolute/protocol-relative) is corrupt or hostile — dead-letter
        // it instead of fetching an arbitrary destination with the JWT.
        if (!row.url || !/^\/(?![\/])/.test(row.url)) {
          OutboxDB.markFailed(row.id, 'invalid_outbox_url', { permanent: true })
          continue
        }
        try {
          const res = await fetch(`${getApiUrl()}${row.url}`, {
            method: row.method || 'POST',
            headers: {
              'Content-Type': 'application/json',
              // Lets a backend that honours idempotency keys dedupe the
              // crash-window replay (server applied, client died before
              // markDone). Harmless where unsupported.
              'Idempotency-Key': row.uuid || String(row.id),
              ...this.getHeaders(),
            },
            body: row.body != null ? row.body : undefined,
          })

          if (res.ok) {
            OutboxDB.markDone(row.id)
            drained += 1
          } else if ([400, 403, 409, 422].includes(res.status)) {
            // Backend will never accept this write as-is → dead-letter path.
            // (403/409 used to be "transient" and retried forever.)
            OutboxDB.markFailed(row.id, `validation_rejected_http_${res.status}`, { permanent: true })
          } else if (res.status === 401) {
            // Token stale — transient. Stop now; resume from this row.
            OutboxDB.markFailed(row.id, 'auth_stale_http_401')
            return { ok: false, drained }
          } else {
            // 404 / 5xx / other transport: STOP the drain. Continuing would
            // replay later writes before this one (create-then-update
            // arriving update-first) — FIFO means FIFO.
            OutboxDB.markFailed(row.id, `replay_failed_http_${res.status}`)
            return { ok: false, drained }
          }
        } catch (err) {
          OutboxDB.markFailed(row.id, `network_error: ${err.message || 'unknown'}`)
          return { ok: false, drained }
        }
      }
    }
    return { ok: true, drained }
  }

  // ─────────────────────────────
  // UPLOAD TO CLOUD
  // Called when online detected
  // ─────────────────────────────
  /**
   * Flattens a local order row + its items into the /orders/sync v2 contract
   * shape. Prices are sent as stored at sale time — the backend never
   * re-derives them from the menu.
   * @param {object} order - Row from OrderDB.getUnsyncedOrders()
   * @returns {object}
   */
  toSyncPayload(order) {
    const full = OrderDB.getById(order.id)
    const items = (full?.items || []).map(it => {
      const qty = Math.max(1, Math.trunc(Number(it.quantity) || 1))
      const unitP = toPaise(it.unit_price)
      const lineP = toPaise(it.line_total)
      return {
        // Local order_items.id (uuid) — the per-item idempotency key.
        id: isUuid(it.id) ? it.id : undefined,
        menu_item_id: it.menu_item_id || undefined,
        item_name: trunc(it.menu_item_name, 200) || 'Item',
        variant_id: isUuid(it.variant_id) ? it.variant_id : undefined,
        variant_name: trunc(it.variant_name, 100),
        quantity: qty,
        unit_price: fromPaise(unitP),
        // Backend validator expects total_price = qty x unit_price +
        // addon_total, i.e. addon_total is the LINE addon total — but the
        // local column is per-unit. Sending the per-unit value rejected
        // every multi-quantity addon line. Derive the line value from the
        // stored line total so the arithmetic reconciles to the paise.
        addon_total: fromPaise(Math.max(0, lineP - unitP * qty)),
        total_price: fromPaise(lineP),
        notes: trunc(it.notes, 200),
      }
    })

    // Only send customer_id once that local customer row is itself synced.
    let customerId
    if (order.customer_id && isUuid(order.customer_id)) {
      try {
        const cust = CustomerDB.getById(order.customer_id)
        if (cust && cust.synced === 1) customerId = order.customer_id
      } catch (_) { /* fall back to name/phone */ }
    }

    let splits
    if (order.payment_splits) {
      try {
        const parsed = JSON.parse(order.payment_splits)
        // Tenders mirrored from the cloud are already booked there.
        const own = Array.isArray(parsed) ? parsed.filter((leg) => !leg.cloud) : []
        if (own.length) {
          splits = own.map((leg) => ({
            id: leg.id,
            method: String(leg.method || 'cash'),
            amount: money(leg.amount),
          }))
        }
      } catch (_) { splits = undefined }
    }

    // Gratuity: the backend offline contract has no tip field and its money
    // validator expects total = subtotal - discount + tax + service_charge
    // + round_off. The local total includes the tip, so fold the tip into
    // service_charge for the wire (money collected reconciles; tip_amount
    // is also sent for when the backend learns the field) and tag the note.
    const gratuityP = Math.max(0, toPaise(order.gratuity))
    const serviceP = Math.max(0, toPaise(order.service_charge)) + gratuityP
    let paymentNote = order.payment_note || ''
    if (gratuityP > 0 && !paymentNote.includes('tip:')) {
      paymentNote = `${paymentNote} tip:${fromPaise(gratuityP).toFixed(2)}`.trim()
    }

    const STATUSES = ['created', 'active', 'held', 'confirmed', 'ready', 'billed', 'paid', 'cancelled', 'completed', 'merged']
    const TYPES = ['dine_in', 'takeaway', 'delivery', 'online', 'qr_order', 'kiosk']
    return {
      id: order.id, // client UUID — backend idempotency key
      outlet_id: order.outlet_id,
      order_number: trunc(order.order_number, 60),
      order_type: TYPES.includes(order.order_type) ? order.order_type : 'dine_in',
      // Joi requires uuid table_id: a non-uuid local id would 400 the batch.
      table_id: isUuid(order.table_id) ? order.table_id : undefined,
      table_number: order.table_number ?? undefined,
      source: 'pos',
      status: STATUSES.includes(order.status) ? order.status : 'confirmed',
      customer_id: customerId,
      customer_name: trunc(order.customer_name, 150),
      customer_phone: trunc(order.customer_phone, 30),
      covers: order.covers != null ? Math.max(0, Math.trunc(Number(order.covers) || 0)) : undefined,
      notes: trunc(order.notes, 500),
      subtotal: money(order.subtotal),
      tax_amount: money(order.tax_amount),
      cgst_amount: money(order.cgst_amount),
      sgst_amount: money(order.sgst_amount),
      discount_amount: money(order.discount_amount),
      // Legacy comp rows stored discount_type='comp', which Joi rejects
      // (percentage|flat only) — normalise so they can finally sync.
      discount_type: order.discount_type === 'comp'
        ? 'percentage'
        : (['percentage', 'flat'].includes(order.discount_type)
          ? order.discount_type : undefined),
      discount_value: order.discount_type === 'comp'
        ? 100
        : (order.discount_value != null ? Number(order.discount_value) : undefined),
      discount_reason: trunc(order.discount_reason, 200),
      round_off: order.round_off != null ? money(order.round_off) : undefined,
      service_charge: fromPaise(serviceP) || undefined,
      total_amount: money(order.total_amount),
      payment_method: trunc(order.payment_method, 30),
      payment_note: trunc(paymentNote, 500),
      payment_splits: splits,
      tip_amount: gratuityP > 0 ? fromPaise(gratuityP) : undefined,
      invoice_number: trunc(order.invoice_number, 50),
      cancel_reason: trunc(order.cancellation_reason, 500),
      cancelled_at: order.cancelled_at || undefined,
      created_at: order.created_at,
      billed_at: order.billed_at || undefined,
      paid_at: order.paid_at || undefined,
      items,
      kots: KotDB.getForOrder(order.id).map(k => ({
        kot_number: trunc(k.kot_number, 20),
        station: trunc(k.station, 30),
        status: trunc(k.status, 20),
        items_count: k.items_count != null
          ? Math.max(0, Math.trunc(Number(k.items_count) || 0)) : undefined,
      })),
    }
  }

  /**
   * Uploads all unsynced orders in ONE batch request per cycle:
   *   POST /orders/sync  { orders: [...] }
   *
   * Response handling is refined by HTTP status so a single poison order can
   * never dead-letter the whole batch, and a transient transport blip never
   * burns a dead-letter attempt:
   *   200      — authoritative per-order results ('synced'/'exists'/'failed',
   *              plus an optional 'table_occupied' keep-both flag). A per-order
   *              'failed' is a PERMANENT candidate → markSyncPermanentFailure
   *              (increments sync_attempts).
   *   400/422  — whole batch rejected on validation. Fall back to PER-ORDER
   *              POSTs; the order that still 400/422s alone is the offender →
   *              markSyncPermanentFailure. The rest sync normally.
   *   401      — token problem → transient. No attempts increment, no
   *              dead-letter; status 'error' and backoff retry (the renderer's
   *              auth refresh pushes a fresh token).
   *   404/5xx/network — transient transport → markSyncError WITHOUT
   *              incrementing attempts; backoff retry.
   * NEVER feed a batch-level response into resolveConflict().
   * @returns {{ ok: boolean, synced: number, failed: number }}
   */
  async uploadPendingOrders() {
    if (!this.isOnline || this.isSyncing) return { ok: true, synced: 0, failed: 0 }
    if (!this.hasAuth()) return { ok: true, synced: 0, failed: 0 }

    this.isSyncing = true
    const conflicts = []
    let ok = true
    let synced = 0
    let failed = 0
    let transient = 0
    let authError = false

    try {
      // Drain in batches of 50 until the queue is empty (capped): a long
      // outage backlog used to clear only 50 orders per 5-minute cycle.
      for (let batch = 0; batch < 20; batch++) {
        const unsyncedOrders = OrderDB.getUnsyncedOrders()
        if (unsyncedOrders.length === 0) {
          if (batch === 0) this.notifySyncStatus('idle', 'All orders synced')
          break
        }
        this.notifySyncStatus('uploading', `Syncing ${unsyncedOrders.length} orders...`)
        const byId = new Map(unsyncedOrders.map(o => [o.id, o]))

        let res
        try {
          res = await fetch(`${getApiUrl()}/orders/sync`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...this.getHeaders()
            },
            body: JSON.stringify({
              orders: unsyncedOrders.map(o => this.toSyncPayload(o))
            })
          })
        } catch (err) {
          ok = false
          transient += unsyncedOrders.length
          console.error('Upload sync failed:', err)
          for (const order of unsyncedOrders) {
            try { OrderDB.markSyncError(order.id, `network_error: ${err.message || 'unknown'}`) } catch (_) {}
          }
          break
        }

        if (res.ok) {
          const body = await res.json().catch(() => null)
          const results = body?.data?.results || []
          const r = this.applyOrderResults(results, byId, conflicts)
          synced += r.synced
          failed += r.failed
          transient += r.transient
          // No progress this batch (all failed/transient): stop instead of
          // re-sending the same head of queue 20 times in one cycle.
          if (r.synced === 0) break
        } else if (res.status === 400 || res.status === 422) {
          const r = await this.retryOrdersIndividually(unsyncedOrders, conflicts)
          synced += r.synced
          failed += r.failed
          transient += r.transient
          if (r.synced === 0) break
        } else if (res.status === 401) {
          ok = false
          authError = true
          transient += unsyncedOrders.length
          break
        } else {
          ok = false
          transient += unsyncedOrders.length
          for (const order of unsyncedOrders) {
            OrderDB.markSyncError(order.id, `batch_sync_failed_http_${res.status}`)
          }
          break
        }
      }
    } finally {
      this.isSyncing = false
      this.lastSync = new Date()
      if (failed > 0 || transient > 0) ok = false
      this.notifySyncStatus(
        ok ? 'done' : 'error',
        authError ? 'Sync paused — reauthenticating...'
          : `Synced: ${synced}, Failed: ${failed}${transient ? `, Pending retry: ${transient}` : ''}`,
        { synced, failed, transient }
      )
      if (conflicts.length > 0) {
        this.notifyRenderer('sync-conflicts', { conflicts })
      }
    }

    return { ok, synced, failed, transient }
  }

  /**
   * Applies a 200 batch's per-order results to local state.
   *   'synced'/'exists' → markSynced (+ table_occupied conflict audit)
   *   'failed'          → markSyncPermanentFailure (dead-letter candidate)
   * @param {object[]} results - body.data.results rows
   * @param {Map<string,object>} byId - local order rows keyed by id
   * @param {object[]} conflicts - accumulator for the renderer notification
   * @returns {{ synced: number, failed: number }}
   */
  applyOrderResults(results, byId, conflicts) {
    let synced = 0
    let failed = 0
    let transient = 0
    const seen = new Set()

    for (const result of Array.isArray(results) ? results : []) {
      if (!result || !result.id || seen.has(result.id)) continue
      seen.add(result.id)
      const local = byId.get(result.id)
      if (!local) continue

      if (result.status === 'synced' || result.status === 'exists') {
        // Conditional mark: if the order changed during upload it stays
        // unsynced and re-uploads — never claim the newer state synced.
        const marked = OrderDB.markSynced(
          result.id, result.order_number || null, local,
        )
        if (marked) {
          synced++
        } else {
          transient++
          OrderDB.markSyncError(result.id, 'modified_during_sync_requeue')
        }

        if (result.conflict === 'table_occupied') {
          SyncDB.logConflict({
            outlet_id: local?.outlet_id,
            table_name: 'orders',
            record_id: result.id,
            conflict_type: 'table_occupied',
            resolution: 'kept_both_cloud_flagged',
            payload: {
              offline_number: local?.order_number,
              cloud_number: result.order_number,
            },
          })
          conflicts.push({ orderId: result.id, resolution: 'kept_both_cloud_flagged' })
        }
      } else if (result.status === 'failed') {
        const error = result.error || 'sync_failed'
        if (PERMANENT_SYNC_ERROR.test(error)) {
          failed++
          OrderDB.markSyncPermanentFailure(result.id, error)
        } else {
          // Unknown/backend-side failure: transient. Burning a dead-letter
          // attempt here parks healthy orders during a backend incident.
          transient++
          OrderDB.markSyncError(result.id, error)
        }
      } else {
        transient++
        OrderDB.markSyncError(result.id, `sync_unknown_status_${result.status || 'none'}`)
      }
    }

    // Orders the backend returned NO result for are not synced — say so and
    // leave them queued, instead of reporting a clean cycle.
    for (const [id] of byId) {
      if (!seen.has(id)) {
        transient++
        OrderDB.markSyncError(id, 'sync_no_result')
      }
    }

    return { synced, failed, transient }
  }

  /**
   * Fallback for a 400/422 batch rejection: re-POST each order on its own so a
   * single invalid order can't sink the batch. An order that still 400/422s
   * alone is permanently rejected (dead-letter); transport/auth blips stay
   * transient (no attempts increment) and are left for the backoff retry.
   * Batches are <= 50, so a simple loop is fine.
   * @param {object[]} orders
   * @param {object[]} conflicts
   * @returns {{ synced: number, failed: number, transient: number }}
   */
  async retryOrdersIndividually(orders, conflicts) {
    let synced = 0
    let failed = 0       // permanently rejected this pass (dead-lettered)
    let transient = 0    // transient errors — keep for the backoff retry

    for (const order of orders) {
      try {
        const res = await fetch(`${getApiUrl()}/orders/sync`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...this.getHeaders()
          },
          body: JSON.stringify({ orders: [this.toSyncPayload(order)] })
        })

        if (res.ok) {
          const body = await res.json().catch(() => null)
          const results = body?.data?.results || []
          const r = this.applyOrderResults(results, new Map([[order.id, order]]), conflicts)
          synced += r.synced
          failed += r.failed
          transient += r.transient
        } else if (res.status === 400 || res.status === 422) {
          // This specific order is the offender → permanent (dead-letter).
          failed++
          OrderDB.markSyncPermanentFailure(order.id, `validation_rejected_http_${res.status}`)
        } else {
          // 401 / 404 / 5xx for this order — transient, no attempts increment.
          transient++
          OrderDB.markSyncError(order.id, `sync_failed_http_${res.status}`)
        }
      } catch (err) {
        transient++
        OrderDB.markSyncError(order.id, `network_error: ${err.message || 'unknown'}`)
      }
    }

    return { synced, failed, transient }
  }

  // ─────────────────────────────
  // UPLOAD PENDING CUSTOMERS
  // Walk-ins created offline
  // ─────────────────────────────
  /**
   * Uploads customers created locally while offline. The backend
   * find-or-creates by phone, so 409 (already exists) counts as success.
   */
  async uploadPendingCustomers() {
    if (!this.isOnline || !this.hasAuth()) return { ok: true, synced: 0, failed: 0 }

    let rows = []
    try {
      rows = CustomerDB.getUnsynced()
    } catch (err) {
      console.error('Customer sync: failed to read unsynced rows:', err)
      return { ok: false, synced: 0, failed: 0 }
    }

    let synced = 0
    let failed = 0
    for (const customer of rows) {
      try {
        const res = await fetch(`${getApiUrl()}/customers`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...this.getHeaders()
          },
          body: JSON.stringify({
            outlet_id: customer.outlet_id,
            name: customer.name,
            full_name: customer.name,
            phone: customer.phone,
            email: customer.email,
          })
        })

        if (res.ok || res.status === 409) {
          let cloudId = null
          try {
            const body = await res.json()
            cloudId = body?.data?.id || body?.data?.customer?.id || body?.id || null
          } catch (_) { /* no/invalid body — treat as markSynced */ }
          CustomerDB.remapId(customer.id, cloudId)
          synced += 1
        } else if ([400, 403, 422].includes(res.status)) {
          // Permanent rejection: advance dead-letter instead of retrying a
          // doomed create every cycle forever, silently.
          failed += 1
          CustomerDB.markSyncFailure(
            customer.id, `validation_rejected_http_${res.status}`, { permanent: true },
          )
        } else {
          failed += 1
          CustomerDB.markSyncFailure(customer.id, `sync_failed_http_${res.status}`)
          if (res.status === 401) break
        }
      } catch (err) {
        failed += 1
        CustomerDB.markSyncFailure(customer.id, `network_error: ${err.message || 'unknown'}`)
      }
    }
    return { ok: failed === 0, synced, failed }
  }

  // ─────────────────────────────
  // CONFLICT RESOLUTION
  // Handles non-2xx sync responses
  // ─────────────────────────────
  /**
   * Resolves a sync conflict for a single order.
   *
   * NOTE: The v2 batch endpoint returns 200 with per-order results, so this
   * is only reached on legacy transport-level failures of the whole request.
   *
   * Rules:
   *   404 — Order was deleted on cloud (e.g. cancelled by manager online
   *         while POS was offline). Cloud wins: mark local as cancelled
   *         and synced so we stop retrying.
   *
   *   409 — Order exists on cloud but data conflicts (e.g. same order
   *         was modified on both sides). Strategy: cloud wins for status
   *         changes (paid/cancelled), offline wins for new item additions.
   *         We fetch the cloud copy and merge items before re-uploading.
   *
   *   Other — Transient server error. Leave unsynced so the next cycle
   *           retries it naturally (max 3 attempts via SyncDB queue).
   *
   * @param {object} order - Local unsynced order row
   * @param {Response} res - The failed fetch Response
   * @returns {string|null} Resolution description, or null if unresolved
   */
  async resolveConflict(order, res) {
    if (res.status === 404) {
      // Money was collected locally: a legacy 404 must never silently
      // cancel a paid ticket. Surface it as unresolved for manual review.
      if (['paid', 'completed'].includes(order.status)) {
        SyncDB.logConflict({
          outlet_id: order.outlet_id,
          table_name: 'orders',
          record_id: order.id,
          conflict_type: 'cloud_missing_paid_local',
          cloud_status: 'deleted',
          local_status: order.status,
          resolution: 'unresolved_manual_review',
          payload: { order_number: order.order_number },
        })
        return null
      }
      const cancelledAt = new Date().toISOString()
      OrderDB.applyConflictResolution(order.id, 'cancelled', {
        cancelled_at: cancelledAt,
        cancellation_reason: 'sync_conflict_deleted_on_cloud',
      })
      if (order.table_id) {
        TableDB.updateStatus(order.table_id, 'available')
      }
      SyncDB.logConflict({
        outlet_id: order.outlet_id,
        table_name: 'orders',
        record_id: order.id,
        conflict_type: 'cloud_deleted',
        cloud_status: 'deleted',
        local_status: order.status,
        resolution: 'cloud_deleted_order_cancelled_locally',
        payload: {
          order_number: order.order_number,
          local_updated_at: order.updated_at,
          resolved_at: cancelledAt,
        },
      })
      console.log(`[SyncEngine] Conflict resolved (404): order ${order.id} cancelled — deleted on cloud.`)
      return 'cloud_deleted_order_cancelled_locally'
    }

    if (res.status === 409) {
      try {
        // Fetch the authoritative cloud copy
        const cloudRes = await fetch(`${getApiUrl()}/orders/${order.id}`, {
          headers: this.getHeaders()
        })

        if (!cloudRes.ok) return null

        const { data: cloudOrder } = await cloudRes.json()

        // Cloud wins for terminal statuses (paid, cancelled) — do not overwrite
        if (['paid', 'cancelled', 'completed'].includes(cloudOrder.status)) {
          OrderDB.applyConflictResolution(order.id, cloudOrder.status, {
            paid_at: cloudOrder.paid_at,
            billed_at: cloudOrder.billed_at,
            payment_method: cloudOrder.payment_method,
            invoice_number: cloudOrder.invoice_number,
            cancelled_at: cloudOrder.cancelled_at,
            cancellation_reason: cloudOrder.cancellation_reason || 'sync_conflict_cloud_terminal_status',
          })
          if (order.table_id) {
            TableDB.updateStatus(order.table_id, 'available')
          }
          SyncDB.logConflict({
            outlet_id: order.outlet_id,
            table_name: 'orders',
            record_id: order.id,
            conflict_type: 'cloud_terminal_status',
            cloud_status: cloudOrder.status,
            local_status: order.status,
            resolution: `cloud_status_applied:${cloudOrder.status}`,
            payload: {
              order_number: order.order_number,
              cloud_updated_at: cloudOrder.updated_at,
              local_updated_at: order.updated_at,
            },
          })
          console.log(`[SyncEngine] Conflict resolved (409): order ${order.id} — cloud status '${cloudOrder.status}' applied locally.`)
          return `cloud_status_applied:${cloudOrder.status}`
        }

        // Cloud order is still active — re-upload as a single-order batch.
        // The endpoint is idempotent on the client id ('exists' on replay).
        const payload = this.toSyncPayload(order)
        const mergeRes = await fetch(`${getApiUrl()}/orders/sync`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...this.getHeaders()
          },
          body: JSON.stringify({ orders: [payload] })
        })

        if (mergeRes.ok) {
          const body = await mergeRes.json().catch(() => null)
          const result = body?.data?.results?.[0]
          if (result && (result.status === 'synced' || result.status === 'exists')) {
            OrderDB.markSynced(order.id, result.order_number || null)
            SyncDB.logConflict({
              outlet_id: order.outlet_id,
              table_name: 'orders',
              record_id: order.id,
              conflict_type: 'active_order_merge',
              cloud_status: cloudOrder.status,
              local_status: order.status,
              resolution: 'items_merged',
              payload: {
                order_number: order.order_number,
                cloud_number: result.order_number,
                item_count: payload.items.length,
                cloud_updated_at: cloudOrder.updated_at,
                local_updated_at: order.updated_at,
              },
            })
            console.log(`[SyncEngine] Conflict resolved (409): order ${order.id} — items merged.`)
            return 'items_merged'
          }
        }
      } catch (err) {
        console.error(`[SyncEngine] Conflict resolution failed for order ${order.id}:`, err)
      }
    }

    return null
  }

  // ─────────────────────────────
  // FULL SYNC
  // ─────────────────────────────
  async syncAll(outletId) {
    if (!this.isOnline) return
    if (!this.hasAuth()) return
    // Single-flight: connectivity flips, the 5-minute interval, post-login
    // and manual sync-now used to overlap. Order upload had a guard, but
    // outbox/customer replay did not — concurrent drains replayed the same
    // non-idempotent writes twice. Coalesce into one follow-up cycle.
    if (this.cycleRunning) {
      this.cycleQueued = true
      return
    }
    this.cycleRunning = true
    try {
      do {
        this.cycleQueued = false
        await this.runSyncCycle(outletId)
      } while (this.cycleQueued && this.isOnline)
    } finally {
      this.cycleRunning = false
    }
  }

  async runSyncCycle(outletId) {
    let cycleOk = true
    try {
      const currentOutletId = outletId || SettingsDB.get('outlet_id')

      // Drain the generic write-outbox FIRST — any module's queued offline
      // write replays before order/customer uploads. Customers before
      // orders so order customer_id FKs resolve to cloud ids.
      const drained = await this.drainOutbox()
      if (drained && drained.ok === false) cycleOk = false

      const customers = await this.uploadPendingCustomers()
      if (customers && customers.ok === false) cycleOk = false

      const upload = await this.uploadPendingOrders()
      if (upload && upload.ok === false) cycleOk = false

      if (currentOutletId) {
        const downloaded = await this.downloadFromCloud(currentOutletId)
        if (downloaded === false) cycleOk = false
      }
    } catch (err) {
      cycleOk = false
      console.error('Full sync failed:', err)
      this.notifySyncStatus('error', 'Sync failed — working offline')
    }

    if (cycleOk) {
      this.consecutiveFailures = 0
      this.clearRetryTimer()
    } else {
      this.consecutiveFailures++
      this.scheduleRetry(outletId)
    }
  }

  // ─────────────────────────────
  // RETRY / BACKOFF
  // ─────────────────────────────
  clearRetryTimer() {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
  }

  /**
   * Schedules a one-off retry after a failed sync cycle with exponential
   * backoff: 30s, 60s, 120s, ... capped at 300s. Any previously scheduled
   * retry is cleared first so timers never stack up.
   * @param {string} [outletId]
   */
  scheduleRetry(outletId) {
    this.clearRetryTimer()

    const delay = Math.min(
      RETRY_BASE_MS * Math.pow(2, Math.max(0, this.consecutiveFailures - 1)),
      RETRY_CAP_MS
    )

    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      if (this.isOnline) {
        this.syncAll(outletId)
      }
    }, delay)

    this.notifySyncStatus(
      'retry-scheduled',
      `Sync failed — retrying in ${Math.round(delay / 1000)}s`,
      { retry_in_ms: delay, consecutive_failures: this.consecutiveFailures }
    )
  }

  // ─────────────────────────────
  // START AUTO SYNC
  // ─────────────────────────────
  startAutoSync(outletId) {
    // Idempotent: a second call must not stack another 5-minute interval.
    if (this.syncInterval) clearInterval(this.syncInterval)
    this.syncInterval = setInterval(() => {
      if (this.isOnline) {
        this.syncAll(outletId)
      }
    }, 5 * 60 * 1000)

    // Initial sync
    if (this.isOnline) {
      setTimeout(() => {
        this.syncAll(outletId)
      }, 3000)
    }
  }

  stopAutoSync() {
    if (this.syncInterval) {
      clearInterval(this.syncInterval)
      this.syncInterval = null
    }
    this.clearRetryTimer()
  }

  /**
   * True when a JWT is cached (the renderer pushed it via 'db-set-auth'). A
   * falsy token means "not logged in", so sync cycles must skip entirely rather
   * than fire unauthenticated requests that 401 and churn the backoff.
   * @returns {boolean}
   */
  hasAuth() {
    return !!SettingsDB.get('token')
  }

  getHeaders() {
    const token = SettingsDB.get('token') // web app stores it as 'token' usually or fallback
    return token
      ? { 'Authorization': `Bearer ${token}` }
      : {}
  }

  saveStaffLocally(staffList) {
    const { getDB } = require('../database/localDB')
    const list = (Array.isArray(staffList) ? staffList : [])
      .filter((row) => row && row.id && row.outlet_id)
    if (!list.length) return
    const insert = getDB().prepare(`
      INSERT OR REPLACE INTO staff (
        id, outlet_id, name, role, pin, is_active
      ) VALUES (
        @id, @outlet_id, @name, @role, @pin, @is_active
      )
    `)
    const transaction = getDB().transaction((rows) => {
      for (const row of rows) {
        // /staff returns StaffProfile rows: role lives in
        // user.user_roles[].role.name, the PIN is manager_pin, the name is
        // user.full_name, and is_active is on the user. staff.role/name are
        // NOT NULL, so unmapped rows would otherwise crash the whole insert.
        insert.run({
          id: row.id,
          outlet_id: row.outlet_id,
          name: row.user?.full_name || row.name || '',
          role: row.user?.user_roles?.[0]?.role?.name || row.role || 'staff',
          pin: row.manager_pin || row.pin || null,
          is_active: (row.user?.is_active ?? row.is_active) ? 1 : 0,
        })
      }
    })
    transaction(list)
  }
}

const engine = new SyncEngine()
engine.getApiUrl = getApiUrl
module.exports = engine
