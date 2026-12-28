# MSRM Desktop

Electron wrapper for the MSRM restaurant POS (offline-first: local SQLite +
sync engine). Window title, tray, installer name and dialogs already say
**MSRM** (`productName: MSRM` in `package.json`).

## Development
```bash
npm install
npm run dev        # frontend dev server + Electron
```

## Rebuild (release) — required after any frontend change

`frontend-dist/` in this folder is a **stale copy** of the web build (it still
contains pre-rename "petpooja" strings from Batch 3). Every release must
re-sync it from a fresh frontend build; the `prebuild:*` scripts do this
automatically:

```bash
# 1. Build the web frontend
cd ../frontend && npm install && npm run build

# 2. Build desktop (prebuild syncs ../frontend/dist -> frontend-dist/)
cd ../desktop && npm install
npm run pack        # unpacked build for smoke test (dist/)
npm run build:win   # Windows NSIS installer (x64 + ia32)
npm run build:mac   # macOS DMG + zip (x64 + arm64)
# npm run build:all # both
```

Notes:
- Bump `version` in `package.json` before a release; electron-updater
  publishes to GitHub Releases of `sunnnyak47/petpooja-saas` (repo name is
  infra, unchanged by the MSRM rename).
- Windows build is best run on Windows, macOS build on macOS (signing/
  notarization: `identity: null` currently — unsigned; Gatekeeper will warn).
- Smoke test the unpacked build: login, punch KOT offline, go online,
  confirm sync, print bill/KOT.

## Do NOT rename (would break installed apps / data)

These still say "petpooja" on purpose — they are storage/infra identifiers,
not user-visible branding:

- `appId: com.petpoojaerp.app` — changing it makes a "new" app; auto-update
  and installed-base continuity break.
- Local DB file `petpooja-local.db` and config store `petpooja-config` —
  renaming orphans offline orders/settings on customer machines. A rename
  needs a migration that copies the old file on first launch.
- API base URL `https://petpooja-saas.onrender.com` and GitHub repo name —
  live infra; change only with the backend/domain migration, plus a desktop
  release that points at the new URL (old installs keep calling the old URL,
  so keep it alive during transition).

## Regenerate Icons
```bash
node scripts/generate-icons.js
```
