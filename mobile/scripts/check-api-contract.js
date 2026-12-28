#!/usr/bin/env node
/**
 * check-api-contract — every mobile API call site vs the backend route table.
 *
 * Static, offline, no deps:  node mobile/scripts/check-api-contract.js
 * Exit 1 if any mobile call has no matching backend route (method + path).
 *
 * Backend routes are read from backend/src/app.js mounts + each routes file
 * (including `router.get(['/a','/b'])` array paths and `:id(regex)` params).
 * Mobile calls are `api.get/post/put/patch/delete('<path>')` under mobile/app
 * and mobile/src, plus the three variable-url call sites resolved manually
 * below (keep that list honest when adding another dynamic url).
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (p) => fs.readFileSync(p, 'utf8');
function walk(dir, exts, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p, exts, out); }
    else if (exts.includes(path.extname(e.name))) out.push(p);
  }
  return out;
}

// ── Backend route table ──────────────────────────────────────────────────────
const appSrc = read(path.join(ROOT, 'backend/src/app.js'));
const var2file = {};
for (const m of appSrc.matchAll(/const\s+(\w+)\s*=\s*require\('(\.\/modules\/[^']+)'\)/g)) var2file[m[1]] = m[2];
const mounts = [];
for (const m of appSrc.matchAll(/app\.use\('([^']+)',\s*require\('(\.\/modules\/[^']+)'\)\)/g)) mounts.push([m[1], m[2]]);
for (const m of appSrc.matchAll(/app\.use\('([^']+)',\s*(\w+)\)/g)) if (var2file[m[2]]) mounts.push([m[1], var2file[m[2]]]);

const routes = []; // [method, fullPath]
for (const m of appSrc.matchAll(/app\.(get|post|put|patch|delete)\('([^']+)'/g)) routes.push([m[1].toUpperCase(), m[2]]);

function routesInFile(rel, prefix, depth = 0) {
  const file = path.join(ROOT, 'backend/src', rel.slice(2) + (rel.endsWith('.js') ? '' : '.js'));
  if (!fs.existsSync(file)) { console.error('MISSING route file', rel); return; }
  const src = read(file);
  const join = (p) => (prefix.replace(/\/$/, '') + (p === '/' ? '' : '/' + p.replace(/^\//, ''))).replace(/\/$/, '') || '/';
  for (const m of src.matchAll(/(?:router|app)\.(get|post|put|patch|delete|all)\(\s*(\[[^\]]*\]|['"`][^'"`]+['"`])/g)) {
    const paths = m[2].startsWith('[')
      ? [...m[2].matchAll(/['"`]([^'"`]+)['"`]/g)].map((x) => x[1])
      : [m[2].slice(1, -1)];
    for (const p of paths) routes.push([m[1].toUpperCase(), join(p)]);
  }
  if (depth < 3) {
    const localVars = {};
    for (const m of src.matchAll(/const\s+(\w+)\s*=\s*require\('([^']+)'\)/g)) localVars[m[1]] = m[2];
    for (const m of src.matchAll(/(?:router|app)\.use\(\s*['"`]([^'"`]+)['"`]\s*,\s*(?:require\('([^']+)'\)|(\w+))/g)) {
      const sub = m[2] || localVars[m[3]];
      if (sub && (sub.startsWith('./') || sub.startsWith('../'))) {
        let resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), sub));
        if (!resolved.startsWith('./')) resolved = './' + resolved;
        routesInFile(resolved, prefix.replace(/\/$/, '') + m[1], depth + 1);
      }
    }
  }
}
for (const [prefix, rel] of mounts) routesInFile(rel, prefix);

const toRe = (p) => new RegExp('^' + p
  .replace(/:\w+\([^)]*\)\??/g, '[^/]+')   // :id([0-9a-f-]{36})
  .replace(/:\w+\??/g, '[^/]+')           // :id
  .replace(/\/\*$/, '(/.*)?').replace(/\*/g, '.*') + '/?$');
const compiled = routes.map(([m, p]) => [m, p, toRe(p)]);

// ── Mobile call sites ────────────────────────────────────────────────────────
const calls = [];
for (const f of [...walk(path.join(ROOT, 'mobile/app'), ['.js', '.jsx']),
                 ...walk(path.join(ROOT, 'mobile/src'), ['.js', '.jsx'])]) {
  const src = read(f);
  const rel = path.relative(ROOT, f);
  for (const m of src.matchAll(/\bapi\.(get|post|put|patch|delete)\(\s*([`'"])(.*?)\2/gs)) {
    calls.push([m[1].toUpperCase(), m[3], rel, src.slice(0, m.index).split('\n').length]);
  }
}
// Variable-url call sites, resolved by reading the code (2026-12-28):
const dynamic = [
  ['GET', '/reports/eod/preview', 'mobile/src/hooks/useApi.js (useEOD today)'],
  ['GET', '/reports/eod/PARAM', 'mobile/src/hooks/useApi.js (useEOD past date)'],
  ['POST', '/aggregators/menu/push/PARAM', 'mobile/src/hooks/useIntegrations.js (usePushMenu)'],
  ['POST', '/aggregators/menu/push-all', 'mobile/src/hooks/useIntegrations.js (usePushMenu)'],
  // useGstReports fetchPayload(url): callers pass these (see useGstReports.js)
  ...[...read(path.join(ROOT, 'mobile/src/hooks/useGstReports.js'))
    .matchAll(/fetchPayload\(\s*([`'"])(.*?)\1/g)]
    .map((m) => ['GET', m[2], 'mobile/src/hooks/useGstReports.js (fetchPayload)']),
];
for (const [m, p, where] of dynamic) calls.push([m, p, where, 0]);

let ok = 0; const bad = [];
for (const [meth, raw, rel, line] of calls) {
  const p = '/api' + ('/' + raw.split('?')[0].replace(/^\//, '')).replace(/\$\{[^}]*\}/g, 'PARAM');
  const probe = p.replace(/PARAM/g, 'X');
  const hit = compiled.some(([m, , rx]) => (m === meth || m === 'ALL') && rx.test(probe));
  if (hit) ok += 1;
  else {
    const other = compiled.filter(([, , rx]) => rx.test(probe)).map(([m, rp]) => `${m} ${rp}`);
    bad.push(`${meth} ${p}  ${rel}:${line}${other.length ? '  (path exists as: ' + other.join(', ') + ')' : ''}`);
  }
}
console.log(`backend mounts=${mounts.length} routes=${routes.length}`);
console.log(`mobile call sites=${calls.length} ok=${ok} mismatch=${bad.length}`);
for (const b of bad) console.log('MISMATCH', b);
process.exit(bad.length ? 1 : 0);
