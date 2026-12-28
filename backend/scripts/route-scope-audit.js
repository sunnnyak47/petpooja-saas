#!/usr/bin/env node
/**
 * Route coverage audit (Batch 2A methodology).
 * Parses every src/modules/**\/*.routes.js (+ mock excluded), extracts each
 * router.<method>('path', ...middleware, handler) definition (multi-line
 * aware by paren balancing), and classifies:
 *   - public        : no authenticate in chain and no router.use(authenticate) before it
 *   - superadmin    : chain/file guard mentions isSuperAdmin / platform role guard
 *   - scoped        : enforceOutletScope in chain or router.use before it
 *   - auth-unscoped : authenticated but no enforceOutletScope
 * Caveat: static text analysis. A route can still be tenant-safe via
 * service-layer scoping (head_office_id filters) — "auth-unscoped" means
 * "no outlet-scope middleware", not "proven leak". Conversely scoped routes
 * still depend on services honouring req outlet. Counts are for coverage
 * tracking, not a proof of isolation.
 */
const fs = require('fs');
const path = require('path');
const root = process.argv[2] || path.join(__dirname, '../src/modules');
// Usage: node scripts/route-scope-audit.js [--list]
// Batch 2A (28 Dec 2026): before 684 routes / 279 scoped / 304 auth-unscoped;
// after 519 scoped / 64 auth-unscoped, all 64 classified (auth self-service,
// central-kitchen chain-scoped, head-office/billing/onboarding/support,
// platform leads, static capabilities/master/languages, push-token self).
// Every authenticated route additionally passes verifyOutletScope inside
// authenticate (client outlet_id checked vs caller outlet/head office),
// except super_admin/platform roles and chain-scoped /api/ck/*.
const verbose = process.argv.includes('--list');

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return walk(p);
    return e.name.endsWith('.routes.js') ? [p] : [];
  });
}

const files = walk(root).sort();
let totals = { routes: 0, public: 0, superadmin: 0, scoped: 0, authUnscoped: 0 };
const perFile = [];
const unscopedList = [];

for (const file of files) {
  const src = fs.readFileSync(file, 'utf8');
  const rel = path.relative(root, file);
  // positions of router.use(...) guards
  const useGuards = [];
  for (const m of src.matchAll(/router\.use\(([^;]*?)\)\s*;/gs)) {
    useGuards.push({ idx: m.index, text: m[1] });
  }
  const stats = { file: rel, routes: 0, public: 0, superadmin: 0, scoped: 0, authUnscoped: 0 };

  const re = /router\.(get|post|put|patch|delete|all)\s*\(/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    // paren-balance to end of call
    let i = re.lastIndex, depth = 1;
    while (i < src.length && depth > 0) {
      const c = src[i];
      if (c === '(') depth++;
      else if (c === ')') depth--;
      i++;
    }
    const call = src.slice(m.index, i);
    const pathMatch = call.match(/\(\s*['"`]([^'"`]+)['"`]/);
    const routePath = pathMatch ? pathMatch[1] : '?';
    const before = useGuards.filter((g) => g.idx < m.index).map((g) => g.text).join(' ');
    const chain = before + ' ' + call;
    stats.routes++; totals.routes++;
    const isSuper = /isSuperAdmin|requirePlatform|platformRole/.test(chain);
    const isAuth = /\bauthenticate\b/.test(chain);
    const isScoped = /enforceOutletScope/.test(chain);
    if (isSuper) { stats.superadmin++; totals.superadmin++; }
    else if (!isAuth) { stats.public++; totals.public++; }
    else if (isScoped) { stats.scoped++; totals.scoped++; }
    else {
      stats.authUnscoped++; totals.authUnscoped++;
      unscopedList.push(`${rel} ${m[1].toUpperCase()} ${routePath}`);
    }
  }
  perFile.push(stats);
}

console.log(JSON.stringify(totals, null, 2));
console.log('\nfile routes public superadmin scoped auth-unscoped');
for (const s of perFile) {
  if (s.routes) console.log(`${s.file} ${s.routes} ${s.public} ${s.superadmin} ${s.scoped} ${s.authUnscoped}`);
}
if (verbose) {
  console.log('\n--- auth-unscoped routes ---');
  unscopedList.forEach((l) => console.log(l));
}
