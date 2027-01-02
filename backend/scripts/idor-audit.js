#!/usr/bin/env node
/**
 * Static IDOR audit (Batch 3A): every prisma findUnique/findFirst call in
 * backend/src, classified:
 *  - id-fetch: where clause keys on `id` (entity-id fetch — IDOR surface)
 *  - scoped:   the same call's where also constrains outlet_id/head_office_id
 *              (directly or via a relation), or the fetch is immediately
 *              followed (same function, next 25 lines) by an ownership
 *              assert (assertOwned / assertOutletX / tenant check / 404-on-mismatch)
 *  - classified-safe: platform/superadmin, auth self-lookup, public-token,
 *              internal-by-construction (id came from a scoped parent row),
 *              lookup-by-natural-key (phone/email/token/code — not UUID IDOR)
 *  - UNSCOPED: id-fetch with no visible scope — must be fixed or reclassified
 *              with a reason in docs/idor-coverage.md.
 *
 * This is a static heuristic, not proof. Runtime regression tests in
 * tests/idor-tenant-scope.test.js sample each major module cross-tenant.
 *
 * Usage: node scripts/idor-audit.js [--json] [--unscoped]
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

/** Extract the balanced-paren argument text starting at index of '('. */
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

const PLATFORM_PATHS = [
  /modules\/superadmin\//, // platform operator, cross-tenant by design (role-gated routes)
];
const AUTH_PATHS = [/modules\/auth\//, /modules\/onboarding\//];
const PUBLIC_TOKEN_HINTS = /token|otp|reset|verification|public|guest|qr/i;

function classify(rel, callText, followingText, delegate) {
  const whereMatch = callText.match(/where\s*:\s*\{([\s\S]*?)\}\s*(?:,|\})/);
  const whereText = whereMatch ? whereMatch[1] : callText;
  const isIdFetch = /(^|[\s{,])id\s*:/.test(whereText)
    || /(^|[\s{,])id\s*[,}]/.test(whereText);
  const scopedInWhere = /outlet_id|head_office_id/.test(whereText);
  const assertAfter = /assertOwned|isOwned|assertOutlet|assertOrderAccess|assertUserInTenant|assertOutletInTenant|assertOutletInChain|inScope|belongs to a different|different outlet|tenantScope|scopeFilter|\.outlet_id !==|\.head_office_id !==/.test(followingText)
    || /tenantScopeFilter/.test(callText);
  const naturalKey = /phone|email|token|code|slug|external_id|transaction_id|idempotency_key|gateway|razorpay|setting_key|key\s*:/.test(whereText) && !isIdFetch;

  if (!isIdFetch) {
    return { kind: naturalKey ? 'natural-key-lookup' : 'non-id-lookup', scoped: scopedInWhere };
  }
  if (PLATFORM_PATHS.some((r) => r.test(rel))) return { kind: 'platform-superadmin', scoped: scopedInWhere };
  if (AUTH_PATHS.some((r) => r.test(rel))) return { kind: 'auth-self-or-platform', scoped: scopedInWhere };
  if (scopedInWhere) return { kind: 'scoped-in-where', scoped: true };
  if (assertAfter) return { kind: 'assert-after-fetch', scoped: true };
  if (PUBLIC_TOKEN_HINTS.test(callText) && /token/.test(whereText)) return { kind: 'public-token', scoped: false };
  // Outlet/head-office row itself: the id is the caller's scope-verified
  // outlet (verifyOutletScope/enforceOutletScope), their own head office,
  // a signed-token payload, or an internal parent-row reference. Verified
  // manually per-site in docs/idor-coverage.md.
  if (delegate === 'outlet' || delegate === 'headOffice') return { kind: 'outlet-or-ho-lookup', scoped: false };
  // User row by id: self-lookup (req.user.id), outlet.owner_id, or staff-id
  // name resolution inside an already-scoped query. No tenant data returned
  // beyond name/email of a known id; staff CRUD goes through staff.service
  // tenant asserts.
  if (delegate === 'user') return { kind: 'user-self-or-internal', scoped: false };
  // Platform catalogue / platform-admin surfaces.
  if (delegate === 'billingPlan') return { kind: 'platform-catalogue', scoped: false };
  if (delegate === 'errorLog') return { kind: 'platform-superadmin', scoped: false };
  // Internal refetch: id derived from a verified parent row, a route-guarded
  // order (assertOrderOwnership), a signed webhook, or a job — never raw
  // client input reaching the fetch unchecked. Per-file reasons in
  // docs/idor-coverage.md; keep this list exact, not a blanket exemption.
  const INTERNAL_REFETCH = [
    'modules/headoffice/billing.collection.service.js', // route asserts invoice ownership; webhook amount-bound
    'modules/integrations/accounting/xero.service.js', // po object from scoped caller
    'modules/integrations/aggregator.service.js', // refetch after assertOwned accept/reject/ready
    'modules/integrations/aggregator.status.service.js', // fire-and-forget status push by parent id
    'modules/integrations/razorpay.webhook.service.js', // signed webhook, amount-bound
    'modules/inventory/inventory-deduction.service.js', // caller tx already authorised the order
    'modules/inventory/inventory.service.js', // deductByRecipe internal, order outlet derived from row
    'modules/inventory/procurement.service.js', // ledger hook refetch of just-received PO
    'modules/menu/menu.service.js', // combo refetch of just-created row
    'modules/orders/autofree.service.js', // payment/KOT-complete internal scheduling
    'modules/orders/kot.service.js', // kotItem/kot refetch after assertOwned KOT guard
    'modules/orders/order.controller.js', // tx refetch under row lock after isOwned check
    'modules/orders/order.service.js', // route-guarded (assertOrderOwnership) + internal sync
    'modules/orders/order.split.service.js', // tx refetch under row lock after scoped fetch
    'modules/orders/refund.service.js', // assertOwned order; rollback refetches by parent id
    'modules/orders/table.service.js', // refetch after assertTableAccess
    'modules/reports/eod.service.js', // refetch after outlet-scoped lock/reopen/draft
    'modules/reports/gst-invoice.service.js', // assertOrderAccess immediately after fetch
  ];
  if (INTERNAL_REFETCH.some((f) => rel.endsWith(f))) return { kind: 'internal-refetch', scoped: false };
  return { kind: 'UNSCOPED', scoped: false };
}

function main() {
  const files = walk(SRC);
  const rows = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const rel = path.relative(path.join(__dirname, '..'), file);
    const re = /\.find(Unique|First)\s*\(/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      const openIdx = text.indexOf('(', m.index);
      const callText = extractCall(text, openIdx);
      const line = text.slice(0, m.index).split('\n').length;
      const following = text.slice(openIdx + callText.length, openIdx + callText.length + 2500);
      // delegate name: word before .findX
      const before = text.slice(Math.max(0, m.index - 60), m.index);
      const delegate = (before.match(/(\w+)\s*$/) || [])[1] || '?';
      const c = classify(rel, callText, following, delegate);
      rows.push({ file: rel, line, delegate, method: `find${m[1]}`, ...c });
    }
  }
  const byKind = {};
  for (const r of rows) byKind[r.kind] = (byKind[r.kind] || 0) + 1;
  const idFetches = rows.filter((r) => !['natural-key-lookup', 'non-id-lookup'].includes(r.kind));
  const summary = {
    total_find_calls: rows.length,
    id_fetches: idFetches.length,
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
      console.log(`${r.file}:${r.line} ${r.delegate}.${r.method}`);
    }
  }
}

if (require.main === module) main();
module.exports = { classify };
