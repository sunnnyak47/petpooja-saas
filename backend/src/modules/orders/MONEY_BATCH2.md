# Batch 2 money — migration & behaviour notes

Branch `b2-money` (base `add-batch-1` e70e9d2). Additive schema only; no
destructive changes. Boot-time `ADD COLUMN IF NOT EXISTS` / `CREATE TABLE
IF NOT EXISTS` ensures in `src/app.js` cover the new columns/table, but a
proper Prisma migration + client regen must run before/with deploy
(`prisma generate` is in the build script).

## Schema additions

- `orders`: `discount_id UUID`, `covers INT DEFAULT 0`,
  `refunded_amount DECIMAL(12,2) DEFAULT 0`, `split_parent_id UUID`
  (reserved for future child-order splits; unused by tender-portion splits).
- `payments`: `idempotency_key VARCHAR(100)`,
  unique `(outlet_id, idempotency_key)` (NULLs distinct in Postgres).
- New `refunds` table (see schema.prisma `Refund`), unique
  `(outlet_id, idempotency_key)`, indexes on order/outlet+created.
- `tables`: `covers INT DEFAULT 0`, `waiter_id UUID`,
  `merged_into_table_id UUID`, `merged_table_ids JSONB DEFAULT '[]'`.
- `discount_usages`: unique `(discount_id, order_id)` + index
  `(discount_id, customer_id)`.

⚠️ Unique indexes: boot creation is best-effort. If legacy duplicate rows
exist (same payment idempotency key — impossible before this column — or
duplicate discount usages per order), index creation is skipped with a
warning; de-duplicate then apply via migration. Until the discount-usage
unique index exists, single-use safety relies on the discount row lock in
`consumeCoupon` (which serialises redemption regardless).

## Behaviour changes (Sunny to confirm defaults)

- Manual discount caps: cashier 10%, waiter 5%, manager 30%, owner/
  super_admin 100% of subtotal. Per-outlet override via OutletSetting
  `discount_caps` JSON: `{"cashier":{"max_percent":10,"max_amount":500}}`.
  Over-cap needs manager/owner PIN (POS now sends it) or higher role.
  Coupon discounts exempt from caps (owner-configured promo), amount from DB.
- Discount reason now required server-side for manual discounts.
- punchKOT no longer ignores a staged cart discount (was overcharging).
- Apply-discount blocked once any tender is recorded.
- Refunds: manager/owner role or manager PIN; amount ≤ paid − refunded;
  Razorpay original-method refunds call the real refund API (503 when
  keys absent — configure `RAZORPAY_KEY_ID/SECRET`); cash/UPI manual rail
  available as override. `pending_gateway` refund rows count against
  refundable and need reconciliation if the process dies mid-refund.
- Bill summary / tender / payment amount-owed are net of refunds.
- Split execute (`POST /orders/:id/split`) records portion tenders
  (equal/amount/items); it does not create child orders/invoices.
- Modifier groups (required/min/max) enforced on create/add-items/QR;
  menus with a required group will now reject orders missing a selection.
- Table merge merges orders (blocked when paid/tendered); covers and
  waiter assignment persist server-side (mobile wired).

## Config needed later

- Razorpay keys for gateway refunds (per-tenant settlement still Batch 2+).
- Confirm discount cap defaults + whether BOGO should bypass caps
  (currently treated as manual flat discount, PIN-authorised in POS).
