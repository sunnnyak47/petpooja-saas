# MSRM — Deploy runbook

Batch 4B, 28 Dec 2026. Backend: Render web service (`render.yaml`, rootDir
`backend`). Database: Supabase Postgres (session pooler). Frontend/admin:
Vercel. Desktop: Electron (see `desktop/README.md`).

## ⚠️ Render autoDeploy warning — read first

`render.yaml` has `autoDeploy: true` on the backend service. **Merging to the
deploy branch (main) deploys to production automatically** — there is no
separate "promote" step, and the build runs `npm install && npx prisma generate`
only (it does **not** run migrations; the old
`prisma db push --accept-data-loss` + seed build step was removed in the P0
fixes and must never come back).

Consequences:

- Never merge a PR to main until the sequence below is ready to run.
- Schema changes must be migrated **before** (or be backward-compatible with)
  the code that auto-deploys on merge. Additive migrations first, code second.
- If a bad deploy ships, rollback = revert the merge commit on main (which
  auto-deploys the revert) or use Render's manual rollback to the previous
  deploy. Database changes are **not** rolled back by either — see Rollback.

## Safe deploy sequence

### 0. Preconditions

- [ ] PR reviewed; backend Jest + frontend build green locally/CI.
- [ ] Migration SQL in the PR reviewed by a human (no `DROP`, no
      `--accept-data-loss`, additive-first).
- [ ] Env checklist below verified in Render (values set, not just keys).
- [ ] Quiet window chosen if the migration locks tables (plain
      `CREATE INDEX`, column type changes).

### 1. Backup

```bash
# From a trusted shell with prod DATABASE_URL exported (never commit it):
DATABASE_URL="$PROD_DATABASE_URL" BACKUP_DIR=./backups ./scripts/backup-db.sh
ls -lh backups/   # dump exists, non-empty, timestamp is now
```

Or the Node variant with optional S3 offsite upload:
`cd backend && npm run backup:db` (see `backend/scripts/backup-db.js`).
A backup you have not test-restored is a hope, not a backup — restore-test
into a scratch DB at least monthly (see Restore below).

### 2. Migrate

```bash
cd backend
DATABASE_URL="$PROD_DATABASE_URL" npx prisma migrate status   # what will apply?
DATABASE_URL="$PROD_DATABASE_URL" npx prisma migrate deploy   # apply pending only
```

First time only (existing prod, no migration history): follow
`backend/prisma/migrations/README.md` — drift check, then
`migrate resolve --applied 0_baseline`, then `migrate deploy`.
**Never run the baseline SQL against prod.**

### 3. Deploy

Merge the PR to main → Render auto-deploys. Watch the Render deploy log until
the new instance is live. Frontend (Vercel) deploys from its own merge/push;
deploy backend first when the API contract changed additively, frontend first
never when it depends on new API fields.

### 4. Verify (5 minutes, every deploy)

```bash
curl -s https://<backend-host>/health          # {"success":true,...,"database":"healthy"}
curl -s "https://<backend-host>/health?deep=1" # DB ping ms + redis mode
curl -s https://<backend-host>/health/ready    # 200 ready / 503 not_ready
```

- [ ] `/health` 200, `database: healthy`.
- [ ] Login as owner + one staff role; open POS, punch a test KOT on a test
      outlet/table if available, check KDS updates (socket).
- [ ] Render logs: no repeating errors, no "in-process" Redis warning if
      REDIS_URL is supposed to be set.
- [ ] One real bill/payment path if payments changed (small amount, refund after).

### 5. Rollback

- **Code:** revert merge on main (auto-deploys) or Render → service →
  Deploys → rollback to previous. 
- **Database:** migrations are forward-only. Additive changes (new
  tables/columns/indexes) are safe to leave in place during a code rollback.
  If data was corrupted, restore from the step-1 backup into a **new**
  database, verify, then point `DATABASE_URL` at it — never restore over the
  live DB in place without a fresh backup of its current state first.
- Announce in the team channel what was rolled back and why; open a fix PR
  instead of hot-patching prod.

## Environment checklist (Render → backend service → Environment)

Required — app refuses/degrades without these:

| Var | Notes |
|---|---|
| `DATABASE_URL` | Supabase session-pooler URL; include `?connection_limit=5` (see `backend/.env.example`). Rotate if ever exposed. |
| `NODE_ENV=production` | Enables HSTS/CSP, restrictive CORS, prod logging. |
| `FRONTEND_URL` | Exact frontend origin; app exits in prod if unset. |
| `CORS_WHITELIST` | Comma-separated exact origins allowed in prod (frontend, admin, customer UI). `*` is ignored in prod. Localhost/preview origins are **not** allowed in prod unless listed here (or `CORS_ALLOW_VERCEL_PREVIEWS=true`, not recommended). |
| `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` | ≥256-bit (`openssl rand -hex 32`). Rotating logs everyone out. |
| `SUPERADMIN_EMAIL`, `SUPERADMIN_PASSWORD`, `SUPERADMIN_PHONE` | Seed/sync of platform superadmin. Strong password, stored only in Render env. |
| `SECRETS_ENC_KEY` | 64-hex AES key for stored OAuth tokens; required in prod. Losing it = stored tokens unreadable. |
| `REDIS_URL` | Real Redis. Without it: in-process fallback — logout revocation/lockout/OTP work **single-instance only** and sockets don't cross instances. Required before scaling beyond 1 instance. |

Feature-gated — set before enabling the feature, app stays honest-off without:

| Var | Feature |
|---|---|
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | Online payments/refunds. Missing keys → 503, no mock. |
| `WHATSAPP_META_TOKEN` (or `WHATSAPP_TOKEN`), `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_BILL_TEMPLATE`, `WHATSAPP_TEMPLATE_LANG` | Server-sent WhatsApp bills via Meta Cloud API. Without: honest `wa.me` fallback. |
| `SENTRY_DSN` (+ optional `SENTRY_ENVIRONMENT`, `SENTRY_TRACES_SAMPLE_RATE`) | Error reporting. Requires `@sentry/node` installed. Unset = off, logged once at boot. |
| `PLATFORM_GSTIN`, `PLATFORM_NAME` | SaaS billing invoices. |
| `GEMINI_API_KEY` / `GROQ_API_KEY` | AI assistant; `/health/llm` reports presence only. |
| `METRICS_TOKEN` | Guards `/metrics` in prod (404 without match). |
| `SENDGRID_API_KEY`/`MAIL_FROM`, SMS provider vars | Email/SMS sending. |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`, S3 bucket vars | Uploads/backups offsite (`BACKUP_S3_BUCKET`). |
| `ALLOW_SIMULATION_ENDPOINTS` | Must stay unset/`false` in prod (aggregator/ONDC simulations). |
| `ONDC_WEBHOOK_ENABLED`, aggregator/GSP/Square/Xero vars | Only with real partner credentials. |

Never commit real values. `.env.example` holds placeholders only.

## Backup & restore

- **Backup (shell):** `scripts/backup-db.sh` — `pg_dump` custom format via
  `DATABASE_URL`, timestamped `msrm-YYYYMMDD-HHMMSS.dump.gz`, retention via
  `BACKUP_RETAIN` (default 7), `--dry-run` to preview. Needs `pg_dump` on PATH
  (postgresql-client). Schedule nightly (cron/GitHub Actions) and ship
  offsite (S3/R2) — a dump on the same disk as the DB is not a backup.
- **Backup (Node, S3-aware):** `cd backend && npm run backup:db`.
- **Restore:** `cd backend && node scripts/restore-db.js <dump> --confirm`
  (prints target host/db first; `--from-s3` for latest offsite). Restore is
  destructive to the target — restore into a scratch/new DB first, verify
  row counts + login, then cut over. For `.dump.gz` from the shell script:
  `gunzip -k file.dump.gz` then restore the `.dump`, or
  `pg_restore --dbname "$DATABASE_URL" --no-owner --no-privileges file.dump`.
- Supabase also keeps its own backups/PITR depending on plan — check the
  Supabase dashboard; do not rely on it as the only copy.

## Desktop app

See `desktop/README.md` (rebuild: frontend build → `sync-frontend` →
electron-builder). Desktop talks to the prod API URL baked in
`desktop/src/main.js` / stored config; a backend URL change needs a desktop
release.
