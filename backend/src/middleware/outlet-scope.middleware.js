/**
 * @fileoverview Outlet / tenant scope enforcement (Batch 2A, T-P0-2 remainder).
 *
 * Two layers, deliberately:
 *
 *  1. `verifyOutletScope(req)` — run by `authenticate` on EVERY authenticated
 *     request. If the client supplied an outlet_id (params/query/body) it must
 *     belong to the caller's scope: staff are pinned to their assigned outlet,
 *     owners (and outlet-less head-office staff) are verified against their
 *     head office in the DB. Verify-only: it never mutates req.body/query, so
 *     it is safe on routes whose handlers/validators never expected an
 *     injected outlet_id. Platform roles / super_admin bypass (they operate
 *     across tenants by design). This closes the "client-supplied outlet_id
 *     trusted" hole systemically instead of per-route.
 *
 *  2. `enforceOutletScope` — explicit per-route middleware for tenant-data
 *     routes. Stricter: staff with no assigned outlet are denied outright
 *     (fail-closed), and when no outlet was requested the caller's outlet is
 *     injected into query/body so services that read `req.query.outlet_id`
 *     default to the caller's outlet instead of "all outlets".
 *
 * Neither layer stops entity-id IDOR inside a service (e.g. fetching another
 * outlet's order by UUID); services must still scope by outlet/head_office.
 * Coverage is measured by scripts/route-scope-audit.js.
 *
 * @module middleware/outlet-scope
 */

const { ForbiddenError } = require('../utils/errors');

// outlet_id -> { head_office_id, expires } — outlet ownership changes rarely;
// a short cache keeps the owner check off the DB hot path.
const outletHeadOfficeCache = new Map();

/**
 * Resolves an outlet's head_office_id (60s cache). Null when the outlet does
 * not exist / is deleted.
 * @param {string} outletId
 * @returns {Promise<string|null>}
 */
async function lookupOutletHeadOffice(outletId) {
  const cached = outletHeadOfficeCache.get(outletId);
  if (cached && cached.expires > Date.now()) return cached.head_office_id;
  const { getDbClient } = require('../config/database');
  const outlet = await getDbClient().outlet.findFirst({
    where: { id: outletId, is_deleted: false },
    select: { head_office_id: true },
  });
  const headOfficeId = outlet ? outlet.head_office_id : null;
  outletHeadOfficeCache.set(outletId, { head_office_id: headOfficeId, expires: Date.now() + 60000 });
  return headOfficeId;
}

/**
 * The outlet the client asked for, from params/query/body (in that order).
 * @param {import('express').Request} req
 * @returns {string|undefined}
 */
function requestedOutletId(req) {
  return req.params?.outletId || req.params?.outlet_id
    || req.query?.outlet_id || req.body?.outlet_id || undefined;
}

/**
 * Caller's head office, deriving it from their own outlet for legacy tokens
 * that lack head_office_id. Null when neither resolves.
 * @param {object} user - req.user
 * @returns {Promise<string|null>}
 */
async function callerHeadOfficeId(user) {
  if (user.head_office_id) return user.head_office_id;
  if (user.outlet_id) return lookupOutletHeadOffice(user.outlet_id);
  return null;
}

/**
 * Verify-only scope check for the authenticate layer. Throws ForbiddenError
 * when a client-supplied outlet_id is outside the caller's scope.
 * No requested outlet → pass (service-layer head-office scoping applies;
 * explicit enforceOutletScope routes inject the default). Platform roles
 * are exempted by the caller (authenticate), super_admin here too.
 * @param {import('express').Request} req
 * @returns {Promise<void>}
 */
// Routes that are chain-scoped BY DESIGN in their service layer (within-chain
// cross-outlet access is the feature, cross-chain is rejected there):
// central kitchen indents move stock between outlets of one chain, with
// role gates on approve/dispatch. Staff-pin would break that flow, so the
// authenticate layer defers to ck.service's assertOutletInChain checks.
const CHAIN_SCOPED_PREFIXES = ['/api/ck/'];

async function verifyOutletScope(req) {
  const user = req.user;
  if (!user || user.role === 'super_admin') return;
  const url = req.originalUrl || req.url || '';
  if (CHAIN_SCOPED_PREFIXES.some((p) => url.startsWith(p))) return;

  const requested = requestedOutletId(req);
  if (!requested) return;
  if (requested === user.outlet_id) return;

  // Staff pinned to an outlet may not name any other outlet.
  if (user.role !== 'owner' && user.outlet_id) {
    throw new ForbiddenError('Access denied: cannot access data from another outlet');
  }

  // Owner, or outlet-less head-office staff: the requested outlet must belong
  // to the caller's head office. Fail closed when either side is unknown.
  const [callerHo, outletHo] = await Promise.all([
    callerHeadOfficeId(user),
    lookupOutletHeadOffice(requested),
  ]);
  if (!callerHo || !outletHo || outletHo !== callerHo) {
    throw new ForbiddenError('Access denied: cannot access data from another outlet');
  }
}

/**
 * Explicit per-route scope middleware (strict + defaulting).
 * super_admin bypasses. Owners may access any outlet IN THEIR OWN head
 * office (verified against the DB). Other roles are restricted to their
 * assigned outlet_id. Fail-closed: a caller with no resolvable scope is
 * denied rather than waved through.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
async function enforceOutletScope(req, res, next) {
  try {
    if (!req.user) {
      throw new ForbiddenError('Authentication required');
    }
    if (req.user.role === 'super_admin') {
      return next();
    }

    const requested = requestedOutletId(req);

    if (req.user.role === 'owner') {
      if (!requested) {
        // Default to the owner's own outlet when the token carries one.
        if (req.user.outlet_id) {
          req.query = req.query || {};
          req.query.outlet_id = req.user.outlet_id;
          if (req.body && typeof req.body === 'object') req.body.outlet_id = req.user.outlet_id;
        }
        return next();
      }
      await verifyOutletScope(req);
      return next();
    }

    // Staff roles: pinned to their assigned outlet, fail-closed without one.
    if (!req.user.outlet_id) {
      throw new ForbiddenError('Access denied: no outlet assigned to this session');
    }
    if (requested && requested !== req.user.outlet_id) {
      throw new ForbiddenError('Access denied: cannot access data from another outlet');
    }
    if (!requested) {
      req.query = req.query || {};
      req.query.outlet_id = req.user.outlet_id;
      if (req.body && typeof req.body === 'object') {
        req.body.outlet_id = req.user.outlet_id;
      }
    }
    next();
  } catch (error) {
    next(error);
  }
}

module.exports = {
  enforceOutletScope,
  verifyOutletScope,
  requestedOutletId,
  lookupOutletHeadOffice,
  _clearOutletCache: () => outletHeadOfficeCache.clear(),
};
