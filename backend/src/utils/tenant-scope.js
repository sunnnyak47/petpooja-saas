/**
 * @fileoverview Service-layer tenant ownership (Batch 3A, entity-id IDOR).
 *
 * Route middleware (outlet-scope.middleware) verifies a client-supplied
 * outlet_id, but it cannot stop a caller fetching ANOTHER tenant's row by
 * UUID. Every fetch-by-id of a tenant-owned entity must therefore verify
 * ownership in the service layer. This helper is the single implementation:
 *
 *   const order = await fetchOwned(prisma.order, id, req.user, { label: 'Order' });
 *   // or, when the row is already loaded:
 *   await assertOwned(order, req.user, { label: 'Order' });
 *
 * Rules:
 *  - super_admin: platform operator, cross-tenant by design.
 *  - owner: any outlet in their OWN head office (never another chain —
 *    the old `['owner','super_admin']` bypass leaked across chains).
 *  - staff: only their assigned outlet; head-office-owned rows (customers)
 *    only when the row's head_office_id matches the staff member's chain.
 *  - actor === null: trusted internal call (webhook/cron/job that derived
 *    the id from a verified parent row). Callers must pass req.user
 *    whenever the id came from the client.
 *  - Cross-tenant and missing rows are indistinguishable: both throw
 *    NotFoundError (404), never 403, so ids cannot be probed.
 *
 * Entity ownership is read from, in order: opts.outletId / opts.headOfficeId
 * (explicit), entity.outlet_id, entity.head_office_id,
 * entity.outlet.head_office_id, and known parent relations
 * (menu_item/addon_group/order/table/category .outlet_id). When only an
 * outlet_id is known and the caller is an owner of a different outlet, the
 * outlet's head office is looked up (60s cache in outlet-scope middleware)
 * to decide same-chain access.
 *
 * @module utils/tenant-scope
 */

const { NotFoundError } = require('./errors');

const PARENT_OUTLET_PATHS = [
  ['menu_item', 'outlet_id'],
  ['addon_group', 'outlet_id'],
  ['order', 'outlet_id'],
  ['table', 'outlet_id'],
  ['category', 'outlet_id'],
  ['customer', 'head_office_id'],
];

function entityOutletId(entity, opts = {}) {
  if (opts.outletId) return opts.outletId;
  if (!entity) return null;
  if (entity.outlet_id) return entity.outlet_id;
  for (const [rel, field] of PARENT_OUTLET_PATHS) {
    if (field === 'outlet_id' && entity[rel]?.outlet_id) return entity[rel].outlet_id;
  }
  return null;
}

function entityHeadOfficeId(entity, opts = {}) {
  if (opts.headOfficeId) return opts.headOfficeId;
  if (!entity) return null;
  if (entity.head_office_id) return entity.head_office_id;
  if (entity.outlet?.head_office_id) return entity.outlet.head_office_id;
  if (entity.customer?.head_office_id) return entity.customer.head_office_id;
  return null;
}

async function lookupOutletHo(outletId, opts = {}) {
  if (opts.lookupOutletHeadOffice) return opts.lookupOutletHeadOffice(outletId);
  // Lazy require: avoids a load cycle (middleware -> errors only) and lets
  // unit tests inject a lookup instead of touching the DB.
  const { lookupOutletHeadOffice } = require('../middleware/outlet-scope.middleware');
  return lookupOutletHeadOffice(outletId);
}

async function actorHeadOfficeId(actor, opts = {}) {
  if (actor.head_office_id) return actor.head_office_id;
  if (actor.outlet_id) return lookupOutletHo(actor.outlet_id, opts);
  return null;
}

/**
 * Decide ownership. Returns true/false.
 * @param {?object} entity
 * @param {?object} actor - req.user ({role, outlet_id, head_office_id}) or null (internal)
 * @param {object} [opts] - {outletId, headOfficeId, lookupOutletHeadOffice}
 */
async function isOwned(entity, actor, opts = {}) {
  if (!entity) return false;
  if (!actor) return true; // trusted internal path; see header
  if (actor.role === 'super_admin') return true;

  const outletId = entityOutletId(entity, opts);
  const headOfficeId = entityHeadOfficeId(entity, opts);

  // Same outlet: always owned (staff and owner alike).
  if (outletId && actor.outlet_id && outletId === actor.outlet_id) return true;

  if (actor.role === 'owner') {
    const actorHo = await actorHeadOfficeId(actor, opts);
    if (!actorHo) return false; // fail closed: owner with no resolvable chain
    if (headOfficeId) return headOfficeId === actorHo;
    if (outletId) {
      const outletHo = await lookupOutletHo(outletId, opts);
      return Boolean(outletHo) && outletHo === actorHo;
    }
    return false;
  }

  // Staff: pinned to their outlet. Head-office-owned rows (no outlet_id,
  // e.g. customers) are owned only within the staff member's own chain.
  if (outletId) return false; // different outlet (same-outlet handled above)
  if (headOfficeId) {
    const actorHo = await actorHeadOfficeId(actor, opts);
    return Boolean(actorHo) && headOfficeId === actorHo;
  }
  // Row carries no tenant stamp at all (global catalogue etc.): not owned
  // by anyone in particular; callers classify these explicitly.
  return opts.allowUnstamped === true;
}

/**
 * Throw NotFoundError (404) when the entity is missing or cross-tenant.
 * Returns the entity for chaining.
 */
async function assertOwned(entity, actor, opts = {}) {
  if (!(await isOwned(entity, actor, opts))) {
    throw new NotFoundError(`${opts.label || 'Resource'} not found`);
  }
  return entity;
}

/**
 * Fetch a tenant-owned row by id and verify ownership in one step.
 * @param {object} delegate - prisma model delegate (findFirst)
 * @param {string} id
 * @param {?object} actor
 * @param {object} [opts] - {label, include, select, where (extra), softDelete=true}
 */
async function fetchOwned(delegate, id, actor, opts = {}) {
  const where = { id, ...(opts.where || {}) };
  if (opts.softDelete !== false && where.is_deleted === undefined) where.is_deleted = false;
  const entity = await delegate.findFirst({
    where,
    ...(opts.include ? { include: opts.include } : {}),
    ...(opts.select ? { select: opts.select } : {}),
  });
  return assertOwned(entity, actor, opts);
}

/**
 * Prisma where-fragment scoping a list/fetch to the actor, for models with
 * an outlet_id column and an `outlet` relation. Staff: own outlet. Owner:
 * own head office (all its outlets). super_admin/internal: unrestricted.
 * Owner without a resolvable head office falls back to their outlet;
 * staff without an outlet get an impossible filter (fail closed).
 */
function outletScopeWhere(actor) {
  if (!actor || actor.role === 'super_admin') return {};
  if (actor.role === 'owner') {
    if (actor.head_office_id) return { outlet: { head_office_id: actor.head_office_id } };
    if (actor.outlet_id) return { outlet_id: actor.outlet_id };
    return { outlet_id: '__no_scope__' };
  }
  if (actor.outlet_id) return { outlet_id: actor.outlet_id };
  return { outlet_id: '__no_scope__' };
}

/**
 * Normalise the legacy "outletId-or-actor" argument several services take:
 * a string pins to that outlet (staff semantics), an object is req.user,
 * falsy means internal/legacy (no check) — new callers must pass req.user.
 */
function actorFromOutletArg(arg) {
  if (!arg) return null;
  if (typeof arg === 'string') return { role: 'staff', outlet_id: arg };
  return arg;
}

module.exports = {
  isOwned,
  assertOwned,
  fetchOwned,
  outletScopeWhere,
  actorFromOutletArg,
  entityOutletId,
  entityHeadOfficeId,
};
