# SECURITY P0 — Dec 2026 fixes

This note records the P0 security fixes applied in Dec 2026 and the manual
steps that must still be done by the account owner. **Never put real
credentials in this repo.** Credentials live only in environment variables /
the hosting secret manager.

## What was fixed in code

- `backend/prisma/seed.js` — removed hardcoded SuperAdmin email/password/phone
  fallbacks. The seed now **fails loudly** unless `SUPERADMIN_EMAIL`,
  `SUPERADMIN_PASSWORD` and `SUPERADMIN_PHONE` are set in the environment.
- `SESSION_HANDOFF.md` — removed the committed "Credentials for Testing"
  values.
- `backend/scripts/create-au-test-account.js` — password is now required from
  `TEST_ACCOUNT_PASSWORD` (or `AU_OWNER_PASSWORD`); no default, no generated
  password, and the password is no longer printed.
- `backend/src/bootstrap/ensureSuperAdmin.js` — boot-time SuperAdmin sync now
  requires `SUPERADMIN_EMAIL` + `SUPERADMIN_PASSWORD` + `SUPERADMIN_PHONE`
  and only ever matches the configured email (legacy hardcoded account
  reference removed). Rotating the password = set env vars and restart.
- `backend/src/database/seed.sql` — removed legacy seeded users that shared a
  known password (and their role grants). No default users are seeded.
- Assistant staff-creation messages and the Staff Management UI no longer
  advertise a default staff password; login-page placeholders/comments no
  longer contain real account emails; docs no longer name the legacy
  SuperAdmin account.
- `debug-onboarding.js` — login credentials and base URL come from
  `DEBUG_BASE_URL` / `DEBUG_EMAIL` / `DEBUG_PASSWORD`; no defaults.
- `backend/src/modules/staff/staff.service.js` — staff created without a
  password no longer get a known default password; a strong random one is
  generated (staff use PIN login / owner-initiated reset).
- `backend/src/modules/onboarding/onboarding.service.js` — staff onboarded
  without an owner-supplied PIN no longer get a predictable default password;
  a strong random one is generated.
- `backend/package.json` — `build` no longer runs
  `prisma db push --accept-data-loss` or the seed; `test:load` requires
  `LOAD_EMAIL` / `LOAD_PASSWORD` from the environment (no defaults).
- `render.yaml` — build command is only `npm install && npx prisma generate`.
  Deploys can no longer drop production data or rewrite the SuperAdmin
  account. `SUPERADMIN_EMAIL` / `SUPERADMIN_PASSWORD` / `SUPERADMIN_PHONE` are
  declared as `sync: false` env vars (set them in the Render dashboard).
- `.github/workflows/migrate-prod.yml` — the manual production schema
  workflow no longer offers `--accept-data-loss`; it applies additive changes
  only and shows a preview first.
- `.github/workflows/secret-scan.yml` + `.gitleaks.toml` — gitleaks runs on
  every push/PR so committed secrets are caught early.
- Generated coverage output (`backend/coverage/`) is gitignored; a stale
  coverage copy of an old default password was redacted. Untrack the folder
  fully with `git rm -r --cached backend/coverage` in a normal git push.

## Owner steps still required (in order)

1. **Rotate every previously committed credential.** Anything that was ever
   committed must be treated as compromised, even after removal — it remains
   in git history and in any fork/clone.
   - In Render → backend service → Environment, set `SUPERADMIN_EMAIL`,
     `SUPERADMIN_PASSWORD` (new strong password) and `SUPERADMIN_PHONE`.
   - Run the seed **once, manually** (Render Shell: `node prisma/seed.js`)
     so the SuperAdmin password in the database is updated in place, then
     verify you can log in with the new password.
   - Change/disable the old test accounts that were listed in
     `SESSION_HANDOFF.md`, and reset the AU test owner password by re-running
     `backend/scripts/create-au-test-account.js` with a new
     `TEST_ACCOUNT_PASSWORD`, or disable that account if unused.
   - **Rotate the production `DATABASE_URL` password and the `GEMINI_API_KEY`**:
     a real-looking `backend/.env` was committed in Apr–Jun 2026 history
     (the file is no longer tracked, but history is public). Other keys in
     that file were placeholders. Change the DB password in the provider,
     update Render env, revoke/reissue the Gemini key, then redeploy.
   - Staff accounts created before this fix without an explicit password may
     have a known default password, and onboarded staff passwords were
     derived from their PIN. Force a password/PIN reset for existing staff.
2. **Make the GitHub repo private** (after these fixes are pushed and the
   Muse GitHub App's repository selection is confirmed, so automation does
   not lose access): GitHub repo → Settings → Danger Zone → Change
   visibility → Private. Private does **not** erase history or forks —
   rotation above is still required.
3. **Verify production env + backups:** confirm `DATABASE_URL`, JWT secrets,
   Redis and `SUPERADMIN_*` are set in Render; confirm the nightly backup
   workflow secrets are configured and test one restore.
4. Optional, coordinated separately: rewrite git history to purge old
   credentials (`git filter-repo`) — this force-pushes and breaks existing
   clones, so only do it deliberately after rotation. Rotation is the real
   fix; history rewrite is hygiene.

## Database schema changes until migrations are adopted

There is no `prisma/migrations/` history yet, so **schema changes are manual
until the baseline below is done**. Do not re-add `db push` (especially
`--accept-data-loss`) or the seed to any deploy/build command.

Interim process for an additive schema change:

1. Take/verify a database backup first.
2. Run the manual **"Migrate production DB"** GitHub Actions workflow, read
   the preview diff, and type the confirmation. It applies additive changes
   only; if the preview shows table/column drops, stop.

Adopting `prisma migrate deploy` with a baseline (do on staging first):

1. Create a staging database and point a staging service at it.
2. Generate the baseline SQL from the current schema:
   `npx prisma migrate diff --from-empty --to-schema-datamodel prisma/schema.prisma --script > prisma/migrations/0_init/migration.sql`
   (create the `prisma/migrations/0_init/` folder first) and review the SQL.
3. On a **fresh** staging DB, run `npx prisma migrate deploy` and verify the
   app boots and core flows work.
4. On an existing DB whose schema already matches (staging copy of prod,
   then prod after a verified backup), mark the baseline as applied instead
   of re-running it: `npx prisma migrate resolve --applied 0_init`.
5. Commit `prisma/migrations/`, then change the deploy/start process to run
   `npx prisma migrate deploy` (never `db push`) and retire the manual
   db-push workflow.
6. From then on, every schema change is created locally with
   `npx prisma migrate dev --name <change>`, committed, and applied by
   `migrate deploy`.
