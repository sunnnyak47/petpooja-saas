#!/usr/bin/env bash
# MSRM database backup — pg_dump (custom format) + gzip, timestamped, retention.
#
# Usage:
#   DATABASE_URL=postgresql://... ./scripts/backup-db.sh [--dry-run]
#
# Env:
#   DATABASE_URL   (required) Postgres connection string. Never hardcode/commit.
#   BACKUP_DIR     Output directory. Default: ./backups (relative to CWD).
#   BACKUP_RETAIN  Number of newest dumps to keep. Default: 7.
#
# Restore: see docs/DEPLOY.md (gunzip, then backend/scripts/restore-db.js
# or pg_restore). Test-restore into a scratch DB regularly.
# Node/S3-aware alternative: cd backend && npm run backup:db
set -euo pipefail

DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "[backup-db] ERROR: unknown argument: $arg" >&2; exit 2 ;;
  esac
done

if [ -z "${DATABASE_URL:-}" ]; then
  echo "[backup-db] ERROR: DATABASE_URL is not set." >&2
  exit 1
fi

BACKUP_DIR="${BACKUP_DIR:-./backups}"
BACKUP_RETAIN="${BACKUP_RETAIN:-7}"
case "$BACKUP_RETAIN" in
  ''|*[!0-9]*) echo "[backup-db] ERROR: BACKUP_RETAIN must be a positive integer." >&2; exit 2 ;;
esac

STAMP="$(date -u +%Y%m%d-%H%M%S)"
FILENAME="msrm-${STAMP}.dump.gz"
OUT_PATH="${BACKUP_DIR}/${FILENAME}"

# Redacted target for logs: scheme://host:port/dbname (no credentials).
TARGET="$(printf '%s' "$DATABASE_URL" | sed -E 's#^([a-zA-Z][a-zA-Z0-9+.-]*)://([^/@]*@)?#\1://#; s#[?].*$##')"

if [ "$DRY_RUN" -eq 1 ]; then
  echo "[backup-db] dry-run: would pg_dump ${TARGET} -> ${OUT_PATH} (gzip, retain ${BACKUP_RETAIN})"
  command -v pg_dump >/dev/null 2>&1 \
    && echo "[backup-db] dry-run: pg_dump found: $(command -v pg_dump)" \
    || echo "[backup-db] dry-run: WARNING pg_dump not on PATH (install postgresql-client)"
  exit 0
fi

if ! command -v pg_dump >/dev/null 2>&1; then
  echo "[backup-db] ERROR: pg_dump not found on PATH. Install the postgresql-client package." >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"
TMP_PATH="${OUT_PATH}.partial"
trap 'rm -f "$TMP_PATH"' EXIT

echo "[backup-db] starting pg_dump ${TARGET} -> ${OUT_PATH}"
START="$(date +%s)"
# --no-owner/--no-privileges: restores cleanly across differing roles.
# pipefail (set above) makes a pg_dump failure fail the pipeline.
pg_dump --dbname "$DATABASE_URL" -Fc --no-owner --no-privileges | gzip -c > "$TMP_PATH"

if [ ! -s "$TMP_PATH" ]; then
  echo "[backup-db] ERROR: pg_dump produced an empty file — aborting." >&2
  exit 1
fi
# Integrity: gzip stream must verify before we call it a backup.
gzip -t "$TMP_PATH"
mv "$TMP_PATH" "$OUT_PATH"
trap - EXIT

SIZE_MB="$(awk -v b="$(stat -c%s "$OUT_PATH" 2>/dev/null || stat -f%z "$OUT_PATH")" 'BEGIN{printf "%.2f", b/1048576}')"
echo "[backup-db] dump complete: ${SIZE_MB} MB in $(( $(date +%s) - START ))s"

# Retention: keep newest BACKUP_RETAIN dumps, prune older msrm-*.dump.gz.
# shellcheck disable=SC2012
ls -1t "${BACKUP_DIR}"/msrm-*.dump.gz 2>/dev/null | tail -n "+$((BACKUP_RETAIN + 1))" | while IFS= read -r old; do
  echo "[backup-db] pruned old backup: ${old}"
  rm -f "$old"
done

echo "[backup-db] done. Ship this file offsite (S3/R2) — same-disk is not a backup."
