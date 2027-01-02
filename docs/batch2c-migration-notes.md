# Batch 2C — migration notes (EOD/day-close, inventory all channels, cleanup)

Additive schema only. No column drops/renames, no data backfill required.
Boot-time ensures in `backend/src/app.js` create/alter everything below
idempotently, so a deploy is safe before a formal Prisma migration; run
`prisma migrate`/`db push` + `prisma generate` as part of the normal
release to make the schema canonical.

## Schema changes

| Change | Type |
|---|---|
| `inventory_deductions` table (id, outlet_id, order_id, **order_item_id UNIQUE**, channel, status deducted/reversed, deducted_at, reversed_at, reversal_reason, timestamps, is_deleted) + indexes (outlet_id, order_id), (order_id, status) | new table |
| `analytics_events` table (id, outlet_id?, head_office_id?, user_id?, event_name, properties JSONB, session_duration?, client_timestamp?, timestamps, is_deleted) + indexes | new table |
| `eod_reports.due_system DECIMAL(12,2) DEFAULT 0` | add column |
| `eod_reports.reopened_by/at/reason`, `reopen_count INT DEFAULT 0` | add columns |
| `eod_reports.status` gains value `reopened` (existing VARCHAR) | no DDL |

## Behaviour / config notes

- **Negative-stock policy**: outlet setting `inventory_negative_stock_policy`
  = `allow` (default, allow-with-warning) or `block`. Set via existing
  outlet-settings API (`PUT /api/ho/settings`). Externally-collected
  channels (offline sync, aggregator, Razorpay webhook) always
  allow-with-warning so replays never wedge.
- **Legacy deducted orders** (consumption stock transactions, no claim
  rows) are treated as already deducted and are never re-deducted.
  Reversal of a legacy order flips its consumption rows exactly once.
- **EOD lock** blocks billing/edit postings for the locked business date
  (outlet timezone): order create/punch-KOT, add items, bill, payment,
  split tender, discount, cancel/void/refund, status changes, merge, tip,
  and offline-sync postings dated inside the locked day. Aggregator and
  gateway-webhook money already collected externally is accepted and
  surfaces in `GET /api/reports/eod/reconcile` as a locked-snapshot
  mismatch instead of being rejected.
- **WhatsApp**: Baileys/QR linking removed (`/api/whatsapp/connect` and
  `/disconnect` return 410). PO sending uses Meta Cloud API when
  `WHATSAPP_META_TOKEN` + `WHATSAPP_PHONE_NUMBER_ID` are set, else an
  honest wa.me link. The `@whiskeysockets/baileys` dependency is now
  unused — remove it from `backend/package.json` with the next
  `npm install` (lockfile regeneration) to avoid a lockfile mismatch in
  this batch. Any existing `backend/wa-auth/` credential directory on a
  server should be deleted manually; it is no longer read.
- **Google Reviews**: no GBP client exists; endpoints return honest
  empty/not-configured and reply returns 501. Saved place/business config
  is retained for the future integration; API keys are no longer stored.
- **Analytics**: `POST /api/analytics/events` (auth, ≤50/batch) persists
  tenant-stamped events; mobile flushes to it with on-device fallback.
- **Public config**: `platform_settings` blob and individual branding
  keys are unified — Platform Settings saves write through to the keys,
  and the public endpoint reads blob-then-keys.
