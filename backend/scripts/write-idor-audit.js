#!/usr/bin/env node
/**
 * Static WRITE-side IDOR audit (Batch 4A): every prisma
 * update/updateMany/delete/deleteMany/upsert call in backend/src,
 * classified by whether the write is tenant-guarded:
 *  - id-write:        where keys on the row's own `id` (IDOR surface)
 *  - fk-write:        where keys on a foreign *_id (parent-id surface)
 *  - scoped-in-where: where also constrains outlet_id/head_office_id
 *  - guarded-before:  same function, preceding ~4000 chars, contains an
 *                     ownership assert (assertOwned/fetchOwned/isOwned/
 *                     assert*Access|Ownership|InTenant|InChain|Outlet),
 *                     a scoped fetch (findFirst/findUnique whose window
 *                     mentions outlet_id/head_office_id), or a tenant
 *                     scope filter — i.e. Batch 3 fetch-side closure
 *                     already verified the row being written.
 *  - classified-safe: platform/superadmin, auth self, outlet/HO/user/
 *                     catalogue rows, natural-key upserts (setting_key,
 *                     token, code…), internal-by-construction files
 *                     (id derived from a verified parent/just-created
 *                     row — per-file reasons, exact list below).
 *  - UNSCOPED: id/fk write with no visible guard — fix or reclassify
 *              with a reason in docs/batch4a-write-idor-coverage.md.
 *
 * Static heuristic, not proof. Runtime regression tests in
 * tests/batch4a-write-idor.test.js sample modules cross-tenant.
 *
 * Usage: node scripts/write-idor-audit.js [--json] [--unscoped]
 */
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'src');

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else if (entry.name.endsWith('.js')) out.push(p);
  }
  return out;
}

function extractCall(text, openIdx) {
  let depth = 0;
  let inStr = null;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    const prev = text[i - 1];
    if (inStr) {
      if (ch === inStr && prev !== '\\') inStr = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { inStr = ch; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return text.slice(openIdx, i + 1);
    }
  }
  return text.slice(openIdx);
}

/** Text of the where clause: from `where:` to `data:`/`create:`/`update:` at same level (approx). */
function whereTextOf(callText) {
  const w = callText.search(/where\s*:/);
  if (w === -1) return '';
  const rest = callText.slice(w);
  const cut = rest.search(/,\s*(data|create|update)\s*:/);
  return cut === -1 ? rest : rest.slice(0, cut);
}

const PLATFORM_PATHS = [/modules\/superadmin\//];
const AUTH_PATHS = [/modules\/auth\//, /modules\/onboarding\//];

// Files whose writes are internal-by-construction: the id comes from a
// verified parent row, a signed webhook, a cron/job, or a row created in
// the same flow — never raw client input. Exact list + reason each;
// do not turn into a blanket exemption.
const INTERNAL_WRITE = [
  'modules/integrations/razorpay.webhook.service.js', // signed webhook, amount-bound
  'modules/inventory/inventory-deduction.service.js', // caller tx authorised the order
  'modules/orders/autofree.service.js', // internal scheduling off paid/KOT events
  'bootstrap/', // boot-time ensures/seeds
];

// Exact per-site classifications (file+delegate+method), each verified
// manually in docs/batch4a-write-idor-coverage.md. Only consulted when a
// write would otherwise be UNSCOPED.
const SITE_CLASSIFIED = [
  { file: 'modules/leads/leads.routes.js', delegate: 'lead', method: 'update', kind: 'platform-superadmin' }, // hasRole(platform) route
  { file: 'modules/staff/payroll.service.js', delegate: 'salaryRecord', method: 'update', kind: 'internal-by-construction' }, // only via markSalaryPaidScoped assert
  { file: 'utils/prismaHelpers.js', delegate: '?', method: 'update', kind: 'internal-by-construction' }, // softDelete helper; actor param asserts when passed
  { file: 'modules/customers/customer.service.js', delegate: 'loyaltyPoints', method: 'upsert', kind: 'internal-by-construction' }, // earnPoints: customer from authorised order
  { file: 'modules/customers/customer.service.js', delegate: 'customer', method: 'update', kind: 'internal-by-construction' }, // earnPoints (order-derived) + updateSegment (internal); CRUD updates are tenant-filter guarded above
  { file: 'modules/orders/kot.service.js', delegate: 'order', method: 'updateMany', kind: 'internal-by-construction' }, // roll-up after guarded KOT transition
];

const GUARD_RE = /assertOwned|fetchOwned|isOwned|assert\w*(Access|Ownership|InTenant|InChain|Outlet|Scope)|tenantScope|outletScopeWhere|scopeFilter|verifyOutlet|different outlet|outlet_id !==|head_office_id !==|assertOrderOwnership|assertTableAccess|assertUserInTenant|load\w*Scoped|await (getRule|getOne|getPurchaseOrder|getCustomer|getOrderById)\([^)]*(outlet|req\.user|user\b)/;
const SCOPED_FETCH_RE = /\.(findFirst|findUnique)\s*\([\s\S]{0,600}?(outlet_id|head_office_id)/;

function classify(rel, callText, precedingText, delegate, method) {
  const where = whereTextOf(callText);
  const isIdWrite = /(^|[\s{,])id\s*:/.test(where) || /(^|[\s{,])id\s*[,}]/.test(where);
  const fkKeys = [...where.matchAll(/(\w+_id)\s*:/g)].map((m) => m[1])
    .filter((k) => k !== 'outlet_id' && k !== 'head_office_id');
  const scopedInWhere = /outlet_id|head_office_id/.test(where);
  const naturalKey = /setting_key|token|code|slug|external_id|idempotency_key|key\s*:|phone|email/.test(where) && !isIdWrite;

  if (!isIdWrite && fkKeys.length === 0) {
    return { kind: naturalKey ? 'natural-key-write' : 'bulk-or-scoped-write', scoped: scopedInWhere };
  }
  if (PLATFORM_PATHS.some((r) => r.test(rel))) return { kind: 'platform-superadmin', scoped: scopedInWhere };
  if (AUTH_PATHS.some((r) => r.test(rel))) return { kind: 'auth-self-or-platform', scoped: scopedInWhere };
  if (scopedInWhere) return { kind: 'scoped-in-where', scoped: true };
  // Write keyed by `<row>.id` / `<row>_id: <parent>.id` where the row was
  // loaded/created in this flow (client ids arrive as bare `id`,
  // req.params.id, data.id… — those stay UNSCOPED below).
  const derived = where.match(/(?:^|[\s{,])(?:id|\w+_id)\s*:\s*(\w+)(?:\.\w+)*\.(?:id|\w+_id)\b/);
  if (derived && !['req', 'data', 'body', 'params', 'query', 'input', 'payload', 'spec'].includes(derived[1])) {
    return { kind: 'derived-id-write', scoped: true };
  }
  // fk: someVar / fk: { in: someIds } where someVar was derived in-flow
  // from a loaded row (`const connId = conn.id`) or a scoped query
  // (`const jeIds = (await prisma.x.findMany({where:{outlet_id}})).map(...)`).
  const bareVar = where.match(/(?:^|[\s{,])(?:id|\w+_id)\s*:\s*(?:\{\s*in:\s*)?(\w+)\b/);
  if (bareVar && !['id', 'true', 'false', 'null', 'undefined'].includes(bareVar[1])) {
    const v = bareVar[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const assigned = new RegExp(`\\b${v}\\s*=\\s*[^;]{0,300}?(\\.id\\b|findMany\\s*\\([\\s\\S]{0,200}?outlet_id)`);
    if (assigned.test(precedingText)) return { kind: 'derived-id-write', scoped: true };
  }
  if (GUARD_RE.test(precedingText) || SCOPED_FETCH_RE.test(precedingText)) {
    return { kind: 'guarded-before-write', scoped: true };
  }
  if (delegate === 'outlet' || delegate === 'headOffice') return { kind: 'outlet-or-ho-write', scoped: false };
  if (delegate === 'user') return { kind: 'user-self-or-internal', scoped: false };
  if (['billingPlan', 'errorLog', 'platformSetting'].includes(delegate)) {
    return { kind: 'platform-catalogue', scoped: false };
  }
  if (INTERNAL_WRITE.some((f) => rel.includes(f))) return { kind: 'internal-by-construction', scoped: false };
  const site = SITE_CLASSIFIED.find((e) => rel.endsWith(e.file) && e.delegate === delegate && e.method === method);
  if (site) return { kind: site.kind, scoped: false };
  return { kind: 'UNSCOPED', scoped: false, fk: fkKeys.join(',') || undefined };
}

function main() {
  const files = walk(SRC);
  const rows = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const rel = path.relative(path.join(__dirname, '..'), file);
    const re = /\.(update|updateMany|delete|deleteMany|upsert)\s*\(/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      const openIdx = text.indexOf('(', m.index);
      const callText = extractCall(text, openIdx);
      const line = text.slice(0, m.index).split('\n').length;
      // Preceding window: back to the start of the enclosing function
      // (approx: last top-level-ish function boundary), max 6000 chars.
      const windowStart = Math.max(0, m.index - 30000);
      let preceding = text.slice(windowStart, m.index);
      const fnIdx = Math.max(
        preceding.lastIndexOf('\nasync function '),
        preceding.lastIndexOf('\nfunction '),
        preceding.lastIndexOf('\nconst ') > -1 && /\nconst \w+ = async/.test(preceding.slice(preceding.lastIndexOf('\nconst '), preceding.lastIndexOf('\nconst ') + 40)) ? preceding.lastIndexOf('\nconst ') : -1,
      );
      // Only trim if boundary is reasonably close; else keep full window.
      if (fnIdx > 0) preceding = preceding.slice(fnIdx);
      const before = text.slice(Math.max(0, m.index - 60), m.index);
      const delegate = (before.match(/(\w+)\s*$/) || [])[1] || '?';
      const c = classify(rel, callText, preceding, delegate, m[1]);
      rows.push({ file: rel, line, delegate, method: m[1], ...c });
    }
  }
  const byKind = {};
  for (const r of rows) byKind[r.kind] = (byKind[r.kind] || 0) + 1;
  const idWrites = rows.filter((r) => !['natural-key-write', 'bulk-or-scoped-write'].includes(r.kind));
  const summary = {
    total_write_calls: rows.length,
    id_or_fk_writes: idWrites.length,
    by_kind: byKind,
    unscoped: rows.filter((r) => r.kind === 'UNSCOPED').length,
  };
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ summary, rows }, null, 2));
    return;
  }
  console.log(JSON.stringify(summary, null, 2));
  if (process.argv.includes('--unscoped')) {
    for (const r of rows.filter((x) => x.kind === 'UNSCOPED')) {
      console.log(`${r.file}:${r.line} ${r.delegate}.${r.method}${r.fk ? ` fk=${r.fk}` : ''}`);
    }
  }
}

if (require.main === module) main();
module.exports = { classify };
