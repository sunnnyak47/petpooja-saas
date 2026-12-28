# Batch 4A — write-side IDOR coverage

Static audit: `backend/scripts/write-idor-audit.js` (companion to Batch 3A
fetch-side `scripts/idor-audit.js`). Every Prisma
`update/updateMany/delete/deleteMany/upsert` in `backend/src` is classified.
Static heuristic, not proof — runtime sampling in
`backend/tests/batch4a-write-idor-guest-recipe.test.js`.

## Counts (same final classifier, before = batch-3 HEAD, after = Batch 4A)

| | Before | After |
|---|---|---|
| Total write calls | 447 | 450 (new void/recipe writes) |
| Id/FK-keyed writes | 330 | 333 |
| Scoped-in-where | 42 | 42 |
| Guarded-before-write (assert/scoped fetch in same function) | 136 | 141 |
| Derived-id write (`row.id` from loaded/created row) | 105 | 113 |
| Classified safe (platform 18, auth-self 10, catalogue 2, internal 8→7) | 38 | 37 |
| **UNSCOPED** | **9** | **0** |

Remaining 117 writes are bulk/natural-key (outlet-scoped `updateMany`,
setting-key/token upserts) — not entity-id surface.

Fetch-side audit remains 0 unscoped (272 id-fetches; `assertOrderAccess`
added to its guard regex).

## Real holes closed

1. **Tyro finalise** (`PATCH /integrations/tyro/transactions/:id`): money-state
   write by UUID with no ownership check (GET/mock routes had one).
   `finaliseTransaction(id, raw, user)` now `assertOwned` → cross-tenant 404.
2. **Loyalty redeem** (`POST /customers/:id/loyalty/redeem`): bare controller
   passed no caller; any tenant could redeem another tenant's points.
   Service now tenant-filters the customer (same filter as adjust/history).
3. **Procurement supplier/preset/PO update/approve/delete**: scoped by
   `req.user.outlet_id`; an owner with no `outlet_id` produced
   `outlet_id: undefined` (Prisma ignores it) = any tenant's row. Controllers
   now pass `req.user`; services `assertOwned` (owner = own chain only).
4. **Order status/KOT/tip**: route guard existed; services now also verify
   when passed the actor (defence in depth), writes keyed by `order.id`.
5. **Accounting reset**: explicit `assertOwned` on the target outlet before
   the destructive deleteMany set (middleware already verified outlet_id).
6. **`softDelete` helper**: optional actor param asserts ownership; callers
   with client-supplied ids must pass `req.user` (currently no callers).
7. **Guest-invoice loader**: `assertOrderAccess` was **not awaited** — the
   tenant check was a no-op and rejections were unhandled. Now awaited.
8. **Order notes**: `isOwned` was called on a row selected without
   `outlet_id` (always 404). Select fixed.
9. **Variant/addon recipe ingredients**: ingredient ids must belong to the
   parent menu item's outlet, else 404.

## Classified-safe reasons (exact sites in the audit script)

- Platform/superadmin + leads PATCH (platform-role route): cross-tenant by design.
- Auth/onboarding self-service writes.
- Internal-by-construction: signed Razorpay webhook, inventory deduction
  (caller tx authorised the order), autofree scheduling, boot ensures,
  salary-pay (only via `markSalaryPaidScoped` assert), loyalty earn/segment
  (customer derived from authorised order / internal), KOT order roll-up
  (after guarded KOT transition), `softDelete` helper.
- Derived-id writes: id taken from a row loaded/created in the same flow
  (client ids arrive as bare `id`/`req.params.id`/`data.id` and stay
  UNSCOPED in the classifier until guarded).

## Caveats

- Guarded-before-write is a same-function heuristic; a guard for a
  *different* entity in the same function could false-positive. Spot-checked
  samples (menu addon, auto-86, budget, CK indent, order notes) were real.
- Route-only guards (e.g. `assertOrderOwnership`) are not visible to the
  audit; services sampled now verify independently where touched.
