#!/usr/bin/env node
/**
 * sync-frontend.js — guarantee desktop/frontend-dist/ is the LATEST frontend.
 *
 * Root cause this fixes: the old sync was a bare copy of ../frontend/dist.
 * If nobody had rebuilt the frontend, it faithfully copied a stale build;
 * `npm run pack` did not even run the copy, so the stale frontend-dist/
 * committed to git shipped as-is. The copy also used a web build
 * (base '/'), whose absolute /assets/... URLs break under the app://
 * fallback in src/main.js — vite.config.js only emits relative './' asset
 * URLs when BUILD_TARGET=electron.
 *
 * Behaviour:
 *   node scripts/sync-frontend.js             build frontend (BUILD_TARGET=
 *                                             electron), then sync + verify
 *   node scripts/sync-frontend.js --no-build  sync existing ../frontend/dist,
 *                                             but FAIL if it is older than
 *                                             the frontend sources (stale)
 *
 * The sync is validated before anything is replaced: index.html must exist,
 * every asset it references must exist and be referenced relatively.
 * frontend-dist/ is gitignored build output — never commit it.
 */
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { spawnSync } = require('child_process')

const DESKTOP_DIR = path.resolve(__dirname, '..')
const FRONTEND_DIR = path.resolve(DESKTOP_DIR, '..', 'frontend')
const SRC_DIST = path.join(FRONTEND_DIR, 'dist')
const DEST = path.join(DESKTOP_DIR, 'frontend-dist')
const noBuild = process.argv.includes('--no-build')

function fail(msg) {
  console.error(`\n[sync-frontend] ERROR: ${msg}\n`)
  process.exit(1)
}

function newestMtime(target) {
  let newest = 0
  const stat = fs.statSync(target)
  if (!stat.isDirectory()) return stat.mtimeMs
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue
    newest = Math.max(newest, newestMtime(path.join(target, entry.name)))
  }
  return newest
}

function buildFrontend() {
  const viteBin = path.join(FRONTEND_DIR, 'node_modules', '.bin', 'vite')
  if (!fs.existsSync(viteBin) && !fs.existsSync(`${viteBin}.cmd`)) {
    fail(
      `frontend dependencies are not installed (${viteBin} missing).\n` +
      `  Run once:  cd ../frontend && npm ci\n` +
      `  Then re-run the desktop build. Refusing to ship whatever stale ` +
      `dist happens to be on disk.`
    )
  }
  console.log('[sync-frontend] Building frontend with BUILD_TARGET=electron ...')
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const res = spawnSync(npm, ['run', 'build'], {
    cwd: FRONTEND_DIR,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: { ...process.env, BUILD_TARGET: 'electron' },
  })
  if (res.status !== 0) fail(`frontend build failed (exit ${res.status}). Desktop build aborted.`)
}

function checkFreshness() {
  // Only meaningful for --no-build: a just-built dist is fresh by definition.
  const distIndex = path.join(SRC_DIST, 'index.html')
  const distMtime = fs.statSync(distIndex).mtimeMs
  const sources = ['src', 'index.html', 'vite.config.js', 'package.json']
    .map((p) => path.join(FRONTEND_DIR, p))
    .filter((p) => fs.existsSync(p))
  const srcMtime = Math.max(...sources.map(newestMtime))
  if (srcMtime > distMtime) {
    fail(
      `../frontend/dist is STALE: frontend sources changed ` +
      `${new Date(srcMtime).toISOString()} but dist/index.html is from ` +
      `${new Date(distMtime).toISOString()}.\n` +
      `  Run without --no-build so the frontend is rebuilt first.`
    )
  }
}

function validateDist(dir, label) {
  const indexPath = path.join(dir, 'index.html')
  if (!fs.existsSync(indexPath)) fail(`${label} has no index.html (${indexPath}).`)
  const html = fs.readFileSync(indexPath, 'utf8')
  const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)]
    .map((m) => m[1])
    .filter((r) => !/^(https?:|data:|#)/.test(r))
  if (refs.length === 0) fail(`${label}/index.html references no local assets — not a real build.`)
  for (const ref of refs) {
    if (ref.startsWith('/')) {
      fail(
        `${label}/index.html references absolute path "${ref}". That is a web ` +
        `build (vite base '/'); Electron needs relative './' URLs.\n` +
        `  Rebuild with BUILD_TARGET=electron (the default mode of this script does).`
      )
    }
    const file = path.join(dir, ref.replace(/^\.\//, ''))
    if (!fs.existsSync(file)) fail(`${label}/index.html references missing file "${ref}".`)
  }
  return { html, refs }
}

function dirStats(dir) {
  let files = 0
  let bytes = 0
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      const s = dirStats(p)
      files += s.files
      bytes += s.bytes
    } else {
      files += 1
      bytes += fs.statSync(p).size
    }
  }
  return { files, bytes }
}

if (!noBuild) buildFrontend()
if (!fs.existsSync(SRC_DIST)) {
  fail(`../frontend/dist does not exist. Build the frontend first (drop --no-build).`)
}
if (noBuild) checkFreshness()
const { html, refs } = validateDist(SRC_DIST, '../frontend/dist')

// Copy to a temp sibling first; only swap once the copy validates, so a
// failed sync never leaves a half-deleted frontend-dist behind.
const tmp = `${DEST}.tmp-${process.pid}`
fs.rmSync(tmp, { recursive: true, force: true })
fs.cpSync(SRC_DIST, tmp, { recursive: true })

const info = {
  builtAt: new Date().toISOString(),
  buildTarget: 'electron',
  rebuiltFrontend: !noBuild,
  indexSha256: crypto.createHash('sha256').update(html).digest('hex'),
  assets: refs,
}
fs.writeFileSync(path.join(tmp, '.msrm-build-info.json'), JSON.stringify(info, null, 2) + '\n')
validateDist(tmp, 'frontend-dist (staged)')

fs.rmSync(DEST, { recursive: true, force: true })
fs.renameSync(tmp, DEST)

const { files, bytes } = dirStats(DEST)
console.log(
  `[sync-frontend] OK: frontend-dist synced (${files} files, ` +
  `${(bytes / 1024 / 1024).toFixed(2)} MB, index sha256 ${info.indexSha256.slice(0, 12)}…, ` +
  `assets: ${refs.join(', ')})`
)
