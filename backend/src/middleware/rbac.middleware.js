/**
 * @fileoverview Role-Based Access Control middleware.
 * Provides middleware factories for role and permission checks.
 * @module middleware/rbac
 */

const { ForbiddenError } = require('../utils/errors');

/**
 * Valid system roles in hierarchical order.
 * @type {string[]}
 */
const VALID_ROLES = ['super_admin', 'owner', 'manager', 'cashier', 'kitchen_staff', 'delivery_boy'];

/**
 * Middleware factory: restricts access to users with specified roles.
 * @param {...string} allowedRoles - Roles allowed to access the endpoint
 * @returns {import('express').RequestHandler}
 * @example
 * router.get('/admin', authenticate, hasRole('super_admin', 'owner'), controller);
 */
function hasRole(...allowedRoles) {
  return (req, res, next) => {
    try {
      if (!req.user || !req.user.role) {
        throw new ForbiddenError('No role assigned to user');
      }

      if (!VALID_ROLES.includes(req.user.role)) {
        return res.status(403).json({ success: false, message: 'Invalid role' });
      }

      if (!allowedRoles.includes(req.user.role)) {
        throw new ForbiddenError(
          `Role '${req.user.role}' does not have access. Required: ${allowedRoles.join(', ')}`
        );
      }

      next();
    } catch (error) {
      next(error);
    }
  };
}

/**
 * Middleware factory: restricts access to users with a specific permission.
 * @param {string} requiredPermission - Permission key to check
 * @returns {import('express').RequestHandler}
 * @example
 * router.post('/void', authenticate, hasPermission('VOID_ORDER'), controller);
 */
function hasPermission(requiredPermission) {
  return (req, res, next) => {
    try {
      if (!req.user) {
        throw new ForbiddenError('Authentication required');
      }

      // Super admins and owners bypass all permission checks
      if (['super_admin', 'owner'].includes(req.user.role)) {
        return next();
      }

      const userPermissions = req.user.permissions || [];
      if (!userPermissions.includes(requiredPermission)) {
        throw new ForbiddenError(
          `Missing required permission: ${requiredPermission}`
        );
      }

      next();
    } catch (error) {
      next(error);
    }
  };
}

/**
 * Middleware: ensures the user can only access data for their own outlet.
 * super_admin bypasses. Owners may access any outlet IN THEIR OWN head
 * office (verified against the DB — previously owner bypassed scope
 * globally, so chain A's owner could reach chain B). Other roles are
 * restricted to their assigned outlet_id. Fail-closed: a caller with no
 * resolvable scope is denied rather than waved through.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
// outlet_id -> { head_office_id, expires } — outlet ownership changes rarely;
// a short cache keeps the owner check off the DB hot path.
const outletHeadOfficeCache = new Map();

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

async function enforceOutletScope(req, res, next) {
  try {
    if (!req.user) {
      throw new ForbiddenError('Authentication required');
    }
    if (req.user.role === 'super_admin') {
      return next();
    }

    const requestedOutletId = req.params?.outletId || req.params?.outlet_id
      || req.query?.outlet_id || req.body?.outlet_id;

    if (req.user.role === 'owner') {
      if (!requestedOutletId) {
        // Default to the owner's own outlet when the token carries one.
        if (req.user.outlet_id) {
          req.query = req.query || {};
          req.query.outlet_id = req.user.outlet_id;
          if (req.body && typeof req.body === 'object') req.body.outlet_id = req.user.outlet_id;
        }
        return next();
      }
      if (requestedOutletId === req.user.outlet_id) return next();
      // Verify the requested outlet belongs to the owner's head office.
      // Legacy owner tokens may lack head_office_id — derive it from the
      // owner's own outlet; if neither resolves, fail closed.
      let ownerHeadOfficeId = req.user.head_office_id || null;
      if (!ownerHeadOfficeId && req.user.outlet_id) {
        ownerHeadOfficeId = await lookupOutletHeadOffice(req.user.outlet_id);
      }
      const outletHeadOfficeId = await lookupOutletHeadOffice(requestedOutletId);
      if (!ownerHeadOfficeId || !outletHeadOfficeId
          || outletHeadOfficeId !== ownerHeadOfficeId) {
        throw new ForbiddenError('Access denied: cannot access data from another outlet');
      }
      return next();
    }

    // Staff roles: pinned to their assigned outlet, fail-closed without one.
    if (!req.user.outlet_id) {
      throw new ForbiddenError('Access denied: no outlet assigned to this session');
    }
    if (requestedOutletId && requestedOutletId !== req.user.outlet_id) {
      throw new ForbiddenError('Access denied: cannot access data from another outlet');
    }
    if (!requestedOutletId) {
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

/**
 * Middleware: Checks if the restaurant's subscription allows POS writes.
 * Mounted on order-mutation routes only — login/reads stay open so an
 * expired-trial owner can still see their data and upgrade.
 * Super Admins are always exempt. Fails OPEN on DB errors (never lock a
 * trading outlet out because of an infrastructure blip).
 *
 * State rules live in planLimit.evaluateSubscription: suspended/cancelled
 * block; trial blocks only after trial_ends_at (self-serve signups set it;
 * legacy superadmin-onboarded trials without it keep working); past_due
 * blocks after the dunning grace window; no subscription row = legacy, allow.
 */
function checkLicense(req, res, next) {
  const { getDbClient } = require('../config/database');
  const { evaluateSubscription } = require('./planLimit.middleware');
  const logger = require('../config/logger');
  const prisma = getDbClient();

  try {
    if (!req.user) return next();
    if (req.user.role === 'super_admin') return next();

    const hoId = req.user.head_office_id;
    if (!hoId) return next(); // Not a SaaS user yet (legacy)

    prisma.headOffice.findFirst({
        where: { id: hoId, is_deleted: false },
        select: {
          id: true,
          is_active: true,
          subscriptions: {
            where: { is_deleted: false },
            orderBy: { created_at: 'desc' },
            take: 1,
            select: { status: true, trial_ends_at: true, grace_until: true, expires_at: true },
          },
        },
    }).then(ho => {
        if (!ho) return next();
        if (!ho.is_active) {
            return res.status(403).json({ success: false, message: 'Account suspended. Contact support.', code: 'ACCOUNT_SUSPENDED' });
        }

        const verdict = evaluateSubscription(ho.subscriptions?.[0] || null);
        if (verdict.blocked) {
            return res.status(403).json({
              success: false,
              message: verdict.message,
              code: verdict.code,
            });
        }

        next();
    }).catch((err) => {
        logger.warn('checkLicense failed open', { error: err.message });
        next();
    });
  } catch (error) { next(error); }
}

module.exports = { hasRole, hasPermission, enforceOutletScope, checkLicense, VALID_ROLES };
