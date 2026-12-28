# Prisma migrations — MSRM backend

Created Batch 4B, 28 Dec 2026. Before this, the database was created/patched by
`prisma db push` (old Render build, removed in P0 fixes) plus boot-time
"ensure" DDL in `src/app.js`. There was **no migration history**. This folder
starts one safely.

## Contents

| Migration | What |
|---|---|
| `0_baseline/` | Full schema snapshot generated with `prisma migrate diff --from-empty --to-schema-datamodel prisma/schema.prisma --script` (129 tables, 192 indexes, batch-3 schema + Batch 4B hot indexes). For **fresh** databases only. |
| `20261228180000_batch4b_hot_indexes/` | 13 additive hot-path indexes (`CREATE INDEX IF NOT EXISTS`). No-op on a fresh DB (baseline already has them); creates them on existing prod. |

Verified locally 28 Dec 2026: `prisma migrate deploy` against a fresh local
PostgreSQL 16 applied both migrations cleanly.

## Existing production DB — DO NOT re-run the baseline

Prod already has the tables. Running `0_baseline` against it would fail
(tables exist) and must never be forced. Instead, once, with prod
`DATABASE_URL` set in a trusted shell (never commit it):

```bash
cd backend
# 1. BACK UP FIRST (see docs/DEPLOY.md + scripts/backup-db.sh). Verify the dump exists and is non-empty.
# 2. Mark the baseline as already applied — this only writes a row to
#    _prisma_migrations, it does NOT touch your tables:
npx prisma migrate resolve --applied 0_baseline
# 3. Apply only genuinely-new migrations (the hot indexes):
npx prisma migrate deploy
# 4. Confirm state:
npx prisma migrate status
```

### Before step 2 — drift check (important)

The baseline is generated from `schema.prisma`, but prod was also patched by
boot-time ensure-DDL in `src/app.js` (~98 `CREATE TABLE IF NOT EXISTS` /
column ensures). Prod may therefore have tables/columns the schema does not
know about (or vice versa). Before marking the baseline applied, compare:

```bash
# Read-only: prints SQL that would change prod to match the schema.
# Review it by hand. Do NOT pipe it into psql blindly.
npx prisma migrate diff --from-url "$DATABASE_URL" --to-schema-datamodel prisma/schema.prisma --script
```

- Extra tables/columns in prod that the schema lacks: harmless for
  `resolve --applied`; note them and fold them into `schema.prisma` in a
  follow-up migration so drift shrinks over time.
- Objects in the schema missing from prod: create them via a new additive
  migration **before** deploying code that needs them.
- Never resolve drift with `prisma db push --accept-data-loss` on prod.

## Rules from now on

1. Every schema change ships as a migration folder in the same PR:
   `npx prisma migrate dev --name <change>` locally, commit the SQL.
2. Prod applies migrations only via `npx prisma migrate deploy`
   (see `docs/DEPLOY.md` for the full backup → migrate → deploy sequence).
3. Additive-first: add nullable columns/tables/indexes, deploy code, backfill,
   then tighten in a later migration. No drops/renames in the same release as
   the code change that stops using them.
4. Large-table indexes: use `CREATE INDEX CONCURRENTLY` manually in a quiet
   window (it cannot run inside Prisma's migration transaction), then
   `migrate resolve --applied <name>`.
5. Boot-time ensure-DDL in `src/app.js` is legacy. Do not add new ensures;
   new DDL goes in migrations. (Removing existing ensures is a separate,
   careful cleanup after prod drift is reconciled.)
