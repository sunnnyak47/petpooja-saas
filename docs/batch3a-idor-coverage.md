# Batch 3A — IDOR coverage, refund reconciliation, variant/addon recipes

Branch `b3-idor` stacked on `batch-2` (PR #5). Local commits only — not
pushed, no PR, main/production untouched.

## 1. Service-layer UUID IDOR

Helper: `backend/src/utils/tenant-scope.js`
(`assertOwned` / `isOwned` / `fetchOwned` / `outletScopeWhere` /
`actorFromOutletArg`). Cross-tenant id → **404** (indistinguishable from
missing), never 403. Owner = any outlet in their **own head office only**;
staff = assigned outlet; super_admin = platform; `actor=null` = trusted
internal call (webhook/job/parent-derived id) — client-supplied ids must
always pass `req.user`.

### Coverage (static audit, `backend/scripts/idor-audit.js`)

456 findUnique/findFirst calls in `backend/src`; 264 are entity-id fetches:

| kind | count | meaning |
|---|---|---|
| scoped-in-where | 93 | outlet_id/head_office_id constrained in the query |
| assert-after-fetch | 74 | ownership assert immediately after fetch |
| internal-refetch | 37 | id from verified parent / route-guarded order / signed webhook / job (per-file reasons in the script) |
| outlet-or-ho-lookup | 33 | the outlet/head-office row itself; id is scope-verified, own HO, signed-token payload, or internal |
| platform-superadmin | 16 | superadmin module + monitoring (role-gated) |
| user-self-or-internal | 5 | self-lookup / outlet.owner_id / staff-name resolution |
| auth-self-or-platform | 5 | auth/onboarding |
| platform-catalogue | 1 | billing plan (platform) |
| **UNSCOPED** | **0** | |

Remaining 192 calls are non-id / natural-key lookups (phone, email, token,
code, transaction_id…). Static heuristic, not proof — runtime sampling in
`tests/batch3a-idor-refund-recipe.test.js` covers menu, tables, KOT,
aggregator, procurement, ONDC, customers, inventory recipes, billing.

### Real holes closed (owner bypass = any chain)

The recurring pattern was `['owner','super_admin']` bypass or
`outletId=null` for owners, letting one chain's owner touch another
chain's rows by UUID:

- expenses PATCH/DELETE, reservations PATCH/DELETE (403→404)
- KOT mark-ready/served/complete/serve-order + KDS status route
- tables (assertTableAccess, bulk status, areas, QR)
- menu variant/addon/schedule guards (HO-only owner falsy-outlet bypass);
  createAddon/createSchedule/setOutletOverride/createCombo parent checks
- aggregator accept/reject/ready (no actor at all before)
- procurement getPurchaseOrder (owner `undefined` scope), ONDC
  accept/reject/status (owner `undefined` scope)
- tyro transaction GET (owner bypass) + mock-complete (no guard)
- order void route (missing assertOrderOwnership), order controller
  discount/notes/void-item/assign-staff/assign-customer defence-in-depth
- refund, Razorpay create-order, WhatsApp bill, GST invoice: 403→404
- customer addAddress (no tenant check), billing invoice ownership
  fail-closed without head office, audit-log entity history owner scope
- inventory recipe create/cost (no tenant check)

## 2. Pending-gateway refund reconciliation

`reconcilePendingRefunds({actor, limit, olderThanMinutes})` in
`refund.service.js`; endpoint `POST /api/orders/refunds/reconcile`
(MANAGE_PAYMENTS, tenant-scoped); cron every 15 min
(`refund-reconcile.cron.js`, skipped in test env).

- Polls Razorpay `GET /v1/refunds/:id` (new `fetchRazorpayRefund`), or
  `GET /v1/payments/:id/refunds` when the local row has no
  gateway_refund_id (lost response): adopts the single amount-matching
  unrecorded refund; fails the reservation when Razorpay holds none
  (call never landed); ambiguous matches stay pending for manual review.
- processed → finalise (negative payment, loyalty, audit, full-refund
  status); failed → reservation rolled back (refunded_amount restored).
  Both idempotent via conditional `pending_gateway` flip.
- Unconfigured keys → honest **503** before any DB write; no mock success.
- Default age gate 5 min so in-flight refunds are not raced.

## 3. Variant/addon recipe deduction

Schema additive: `recipes.variant_id` / `recipes.addon_id` (unique,
nullable), `menu_item_id` nullable; boot-ensure in `app.js` drift fixes +
unique indexes. **Prisma regen + migration required before/with deploy**
(engine download blocked in VM, same as Batch 2).

Semantics: variant recipe = **delta** components on top of the base recipe
(e.g. Large = extra dough/cheese); addon recipe = per addon unit, scaled
by addon quantity × item quantity. All components aggregate into the same
needs map and deduct under the existing per-order-item claim row —
exactly-once and reversal behaviour unchanged.

Endpoints: `POST /api/inventory/recipes/variant/:variantId`,
`POST /api/inventory/recipes/addon/:addonId` (MANAGE_MENU, tenant-guarded).

## Tests

- New: `tests/batch3a-idor-refund-recipe.test.js` — 25 tests (helper,
  per-module cross-tenant 404 sampling, reconciliation incl. mock HTTP
  and 503, variant/addon deduction exactly-once).
- Existing tests updated to the 404 contract: gst-exports,
  money-tenant-p0, refund, qr-guest-whatsapp-bill.
- Full backend Jest: **790/791 tests, 58/59 suites**; the 1 failure is
  the pre-existing `api.test.js` GET /health 500 (no DB in VM), same as
  Batch 2. (Local run used a copied Prisma client from wt-backend;
  `npm ci --ignore-scripts` + `npm rebuild bcrypt`.)

## Deferred / decisions

- Variant recipe delta-vs-replacement semantics: delta chosen; confirm
  with Sunny before recipes are entered for variants.
- Recipe list endpoint still lists base recipes only; variant/addon
  recipe UI not built.
- `updateMany`/`update`-by-id writes were not statically audited; the
  fetch-then-assert pattern covers the sampled modules, but a write-side
  audit is a sensible Batch 3B item.
- Reservations list: super_admin without head_office_id spans all
  (intended platform view); owner path is HO-scoped.
- Prisma regen/migration for recipes columns before deploy.
