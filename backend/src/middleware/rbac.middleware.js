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
const VALID_ROLES = ['super_admin', 'owner', 'manager', 'cashier', 'waiter', 'kitchen_staff', 'delivery_boy'];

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
function hasPermission(...requiredPermissions) {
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
      // Any-of: hasPermission('VIEW_REPORTS', 'MANAGE_PAYMENTS') lets a
      // cashier (payments, no reports) download a GST invoice at the counter.
      if (!requiredPermissions.some((p) => userPermissions.includes(p))) {
        throw new ForbiddenError(
          `Missing required permission: ${requiredPermissions.join(' or ')}`
        );
      }

      next();
    } catch (error) {
      next(error);
    }
  };
}

/**
 * Outlet-scope enforcement lives in outlet-scope.middleware.js (Batch 2A):
 * `verifyOutletScope` runs inside authenticate on every authenticated
 * request; `enforceOutletScope` is the strict per-route variant. Re-exported
 * here so existing route imports keep working.
 */
const { enforceOutletScope } = require('./outlet-scope.middleware');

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
