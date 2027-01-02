# Self-serve signup, trial & plan limits (Add Batch 1A)

## Flow
`POST /api/auth/signup` (public, 5/hour/IP default, Joi-validated) atomically
creates HeadOffice + first Outlet + owner User/Role + trial Subscription +
audit log in one transaction. Returns 201 with trial window and limits; no
tokens — the owner logs in next. Frontend: `/signup` page.

## Trial
- 14 days, `Subscription.status='trial'`, `trial_ends_at` = `expires_at` =
  start + 14d, amount 0. **No card is collected** — never claim otherwise.
- Limits live on the `IN_TRIAL` / `AU_TRIAL` BillingPlan row (upserted at
  signup if the seed hasn't run; tunable as data): **1 outlet, 5 users,
  20 tables** (defaults — confirm before launch marketing).
- After expiry: guarded **writes** return 403 `TRIAL_EXPIRED` (order punching
  via `rbac.checkLicense`; outlet/user/table creation via
  `requireActiveSubscription`). Login and reads keep working; data is never
  deleted or hidden. Upgrade = assign a paid plan/subscription (superadmin
  or billing flow).
- Legacy safety: expiry is enforced only when `trial_ends_at` is set.
  Superadmin-onboarded trials (no `trial_ends_at`) and tenants with no
  subscription row are never locked. Backfill `trial_ends_at` to opt them in.

## Plan limits
`planLimit.middleware` guards create endpoints: `POST /api/ho/outlets`
(new owner endpoint), `POST /api/staff`, `POST /api/auth/register`,
`POST /api/orders/tables`, `POST /api/kitchen/tables[/bulk]` (bulk counts
the whole batch). Over-limit → 403 `PLAN_LIMIT_REACHED` with
`{limit, current, resource}` and an upgrade message. Null limit = unlimited
(usage plans). All guards fail open on DB errors so a blip never locks a
trading outlet; super_admin bypasses.

## Verification (not yet)
No email/SMS verification is sent at signup — do not claim it in copy.
`User.is_email_verified` / `is_phone_verified` stay `false`. When a real
sender is wired (MSG91/Meta/email), issue token/OTP in
`signup.service.js`, flip flags on confirm, then gate sensitive actions.

## Deploy notes
- Schema change is additive only: `BillingPlan.max_tables Int?`.
  **Needs migration / `prisma db push` + client regeneration before deploy**
  (no prod push done in this batch). Until the column exists, table-limit
  checks fail open; signup's trial-plan upsert writes `max_tables`, so the
  migration must land before/with this code.
- Env knobs: `SIGNUP_RATE_LIMIT_MAX`, `SIGNUP_RATE_LIMIT_WINDOW_MS`.
- Seed note: `prisma/seed.js` upserts plans with `update: plan`, so
  re-running the seed resets trial limits to the seed defaults.
