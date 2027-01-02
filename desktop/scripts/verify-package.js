#!/usr/bin/env node
/**
 * verify-package.js — static pre-flight for the Electron package.
 * Runs after sync-frontend and before electron-builder in every build
 * script; exits non-zero on the first category of failure so a broken
 * or stale package is never produced silently.
 */
const fs = require('fs')
const path = require('path')

const DESKTOP = path.resolve(__dirname, '..')
const pkg = JSON.parse(fs.readFileSync(path.join(DESKTOP, 'package.json'), 'utf8'))
const build = pkg.build || {}
let failures = 0

function check(label, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures += 1
}

// Identity / branding
check('productName is MSRM', build.productName === 'MSRM', build.productName)
check('appId unchanged (installed-base continuity)', build.appId === 'com.petpoojaerp.app', build.appId)
check('artifactName is MSRM-branded', /^MSRM-/.test(build.artifactName || ''), build.artifactName)

// Every entry point must sync the frontend first (the stale-dist bug was
// `pack` skipping the sync that prebuild:win/mac had).
for (const name of ['pack', 'pack:linux', 'build:win', 'build:mac', 'build:all']) {
  const cmd = (pkg.scripts || {})[name] || ''
  check(`script "${name}" syncs frontend first`, cmd.includes('sync-frontend'), cmd || 'missing')
}

// asar + native module unpacking (better-sqlite3 .node cannot load from asar)
check('asar enabled', build.asar === true)
for (const mod of ['better-sqlite3', 'bindings', 'file-uri-to-path']) {
  check(
    `asarUnpack covers ${mod}`,
    (build.asarUnpack || []).some((p) => p.includes(`node_modules/${mod}/`))
  )
}
check(
  'files does not bundle frontend-dist into asar (extraResources owns it)',
  !(build.files || []).some((p) => p.includes('frontend-dist'))
)
check(
  'files does not force all node_modules (builder collects prod deps)',
  !(build.files || []).some((p) => p.startsWith('node_modules'))
)

// Frontend payload: extraResources frontend-dist -> resources/frontend,
// which is exactly where src/main.js looks (process.resourcesPath/frontend).
const extra = (build.extraResources || []).find((e) => e.from === 'frontend-dist')
check('extraResources maps frontend-dist -> frontend', !!extra && extra.to === 'frontend')
const distIndex = path.join(DESKTOP, 'frontend-dist', 'index.html')
check('frontend-dist/index.html exists (run sync-frontend)', fs.existsSync(distIndex))
if (fs.existsSync(distIndex)) {
  const html = fs.readFileSync(distIndex, 'utf8')
  const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)]
    .map((m) => m[1])
    .filter((r) => !/^(https?:|data:|#)/.test(r))
  check('frontend assets referenced relatively (BUILD_TARGET=electron)',
    refs.length > 0 && refs.every((r) => !r.startsWith('/')), refs.join(', '))
  check('all referenced frontend assets exist',
    refs.every((r) => fs.existsSync(path.join(DESKTOP, 'frontend-dist', r.replace(/^\.\//, '')))))
  check('frontend-dist build provenance present',
    fs.existsSync(path.join(DESKTOP, 'frontend-dist', '.msrm-build-info.json')))
}

// frontend-dist is build output: it must be gitignored, never committed stale.
const gitignore = fs.readFileSync(path.join(DESKTOP, '.gitignore'), 'utf8')
check('desktop/.gitignore ignores frontend-dist/', /^frontend-dist\/?$/m.test(gitignore))

// Windows NSIS
const winTargets = (build.win && build.win.target) || []
check('win target includes nsis', winTargets.some((t) => (t.target || t) === 'nsis'))
check('nsis keeps user data on uninstall (offline DB survives)',
  build.nsis && build.nsis.deleteAppDataOnUninstall === false)
check('nsis is assisted installer (oneClick false, dir choice)',
  build.nsis && build.nsis.oneClick === false &&
  build.nsis.allowToChangeInstallationDirectory === true)

// Icons: real files, sane formats/sizes
function pngSize(file) {
  const d = fs.readFileSync(file)
  if (d.length < 24 || d.readUInt32BE(0) !== 0x89504e47) return null
  return [d.readUInt32BE(16), d.readUInt32BE(20)]
}
const iconPng = path.join(DESKTOP, 'assets', 'icon.png')
const size = fs.existsSync(iconPng) ? pngSize(iconPng) : null
check('assets/icon.png is >=512x512 PNG', !!size && size[0] >= 512 && size[1] >= 512,
  size ? size.join('x') : 'missing/invalid')
const icoPath = path.join(DESKTOP, 'assets', 'icon.ico')
let icoHas256 = false
if (fs.existsSync(icoPath)) {
  const d = fs.readFileSync(icoPath)
  const count = d.readUInt16LE(4)
  for (let i = 0; i < count; i += 1) {
    if ((d[6 + i * 16] || 256) === 256) icoHas256 = true
  }
}
check('assets/icon.ico contains a 256px entry', icoHas256)
const icnsPath = path.join(DESKTOP, 'assets', 'icon.icns')
check('assets/icon.icns has icns magic',
  fs.existsSync(icnsPath) && fs.readFileSync(icnsPath).subarray(0, 4).toString() === 'icns')
check('assets/tray-icon.png exists', fs.existsSync(path.join(DESKTOP, 'assets', 'tray-icon.png')))

// Auto-update honesty: publish config must match the feed src/main.js sets,
// otherwise the updater checks a different repo than releases publish to.
const mainJs = fs.readFileSync(path.join(DESKTOP, 'src', 'main.js'), 'utf8')
const feedOwner = (mainJs.match(/owner:\s*'([^']+)'/) || [])[1]
const feedRepo = (mainJs.match(/repo:\s*'([^']+)'/) || [])[1]
check('publish provider is github', build.publish && build.publish.provider === 'github')
check('publish owner/repo matches main.js autoUpdater feed',
  build.publish && build.publish.owner === feedOwner && build.publish.repo === feedRepo,
  `publish=${build.publish && build.publish.owner}/${build.publish && build.publish.repo} feed=${feedOwner}/${feedRepo}`)

if (failures > 0) {
  console.error(`\n[verify-package] ${failures} check(s) FAILED — not packaging.`)
  process.exit(1)
}
console.log('\n[verify-package] All checks passed.')
