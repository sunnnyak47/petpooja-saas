/**
 * @fileoverview Plan-limit & subscription gating middleware (usage-based billing).
 *
 * Opt-in guards applied to specific create/write routes. They enforce the head
 * office's active {@link BillingPlan} limits (outlets / users / tables) and
 * block writes when the subscription is suspended, cancelled, or the
 * self-serve trial has expired.
 *
 * Trial-expiry behaviour (chosen, Add Batch 1): after
 * `Subscription.trial_ends_at`, WRITES guarded by this middleware (and order
 * punching via rbac.checkLicense) return 403 TRIAL_EXPIRED with an upgrade
 * message. Login and all reads keep working — the owner can see/export
 * their data and upgrade; nothing is deleted or hidden.
 *
 * Legacy safety: trial expiry is enforced ONLY when `trial_ends_at` is set
 * (self-serve signups set it). Tenants onboarded by superadmin before this
 * feature have trial subscriptions without `trial_ends_at` and are NOT
 * suddenly locked; backfill `trial_ends_at` to opt them in. A missing
 * subscription row likewise never blocks (legacy tenants).
 *
 * Philosophy (matches auth.middleware's suspended-chain check): FAIL OPEN on
 * infrastructure problems. Any DB error, missing subscription, missing plan,
 * or null limit lets the request through — gating must never lock out a
 * paying pilot customer because of a blip. Only a *confirmed* blocked
 * subscription state or *confirmed* over-limit count blocks.
 *
 * @module middleware/planLimit.middleware
 */

const { getDbClient } = require('../config/database');
const logger = require('../config/logger');

/**
 * Pure subscription-state evaluation, shared with rbac.checkLicense.
 * @param {object|null} subscription - latest Subscription row (or null)
 * @param {Date} [now]
 * @returns {{blocked:boolean, code?:string, message?:string}}
 */
function evaluateSubscription(subscription, now = new Date()) {
  if (!subscription) return { blocked: false }; // legacy tenant, no sub row
  const status = String(subscription.status || '').toLowerCase();

  if (status === 'suspended') {
    return {
      blocked: true,
      code: 'SUBSCRIPTION_SUSPENDED',
      message: 'Your subscription is suspended for non-payment. Please clear the outstanding invoice to continue.',
    };
  }
  if (status === 'cancelled' || status === 'canceled' || status === 'expired') {
    return {
      blocked: true,
      code: 'SUBSCRIPTION_EXPIRED',
      message: 'Your subscription has ended. Please renew your plan to continue making changes. Your data is safe and remains visible.',
    };
  }
  if (status === 'trial' && subscription.trial_ends_at) {
    if (new Date(subscription.trial_ends_at).getTime() <= now.getTime()) {
      return {
        blocked: true,
        code: 'TRIAL_EXPIRED',
        message: 'Your 14-day free trial has ended. Upgrade to a paid plan to continue making changes. Your data is safe and remains visible.',
      };
    }
    return { blocked: false };
  }
  if (status === 'past_due' || status === 'grace') {
    // Dunning grace window: writes continue until grace_until passes, then
    // block (reads/login stay open — this middleware guards writes only).
    // 'grace' is the dunning final-warning state; it must block once the
    // window elapses even if the dunning cron has not run yet.
    if (subscription.grace_until && new Date(subscription.grace_until).getTime() > now.getTime()) {
      return { blocked: false };
    }
    return {
      blocked: true,
      code: 'SUBSCRIPTION_PAST_DUE',
      message: 'Your subscription payment is overdue. Please clear the outstanding invoice to continue making changes.',
    };
  }
  // 'active', legacy 'trial' without trial_ends_at, and unknown statuses
  // never block (fail-open for existing tenants).
  return { blocked: false };
}

/**
 * Loads the latest subscription (+plan) for the request's head office.
 * @param {object} req
 * @returns {Promise<{subscription:object, plan:object|null}|null>}
 */
async function loadSubscription(req) {
  const headOfficeId = req.user?.head_office_id;
  if (!headOfficeId) return null;
  const prisma = getDbClient();
  const subscription = await prisma.subscription.findFirst({
    where: { head_office_id: headOfficeId, is_deleted: false },
    orderBy: { created_at: 'desc' },
    include: { plan: true },
  });
  if (!subscription) return null;
  return { subscription, plan: subscription.plan || null };
}

/**
 * Blocks write requests when the subscription is suspended / cancelled /
 * past due beyond grace / trial-expired. Super admins bypass; anonymous
 * and head-office-less callers pass (nothing to gate). Reads are never
 * gated by this middleware — mount it on create/write routes only.
 * @returns {import('express').RequestHandler}
 */
function requireActiveSubscription() {
  return async (req, res, next) => {
    try {
      if (req.user?.role === 'super_admin') return next();
      const ctx = await loadSubscription(req);
      const verdict = evaluateSubscription(ctx?.subscription || null);
      if (verdict.blocked) {
        return res.status(403).json({
          success: false,
          message: verdict.message,
          code: verdict.code,
        });
      }
      return next();
    } catch (err) {
      logger.warn('requireActiveSubscription failed open', { error: err.message });
      return next();
    }
  };
}

/**
 * Enforces a plan numeric limit (e.g. max_outlets) by comparing against a live
 * count. Fail-open if the plan, limit, or count can't be determined.
 * Over-limit is an honest 403 with the limit, current usage and an upgrade
 * message — never a silent failure or a fake success.
 *
 * @param {object} opts
 * @param {'max_outlets'|'max_users'|'max_tables'} opts.limitKey
 * @param {(prisma:object, headOfficeId:string)=>Promise<number>} opts.count - current usage counter
 * @param {string} opts.resource - human label for the error message
 * @param {(req:object)=>number} [opts.requested] - how many the request would
 *   add (bulk creates); defaults to 1
 * @returns {import('express').RequestHandler}
 */
function enforceLimit({ limitKey, count, resource, requested }) {
  return async (req, res, next) => {
    try {
      if (req.user?.role === 'super_admin') return next();
      const ctx = await loadSubscription(req);
      const limit = ctx?.plan?.[limitKey];
      if (limit == null) return next(); // unlimited / unknown → allow

      const prisma = getDbClient();
      const current = await count(prisma, req.user.head_office_id);
      const adding = Math.max(1, Number(requested ? requested(req) : 1) || 1);
      if (current + adding > Number(limit)) {
        return res.status(403).json({
          success: false,
          message: `Your plan allows up to ${limit} ${resource} (currently ${current}). Upgrade your plan to add more.`,
          code: 'PLAN_LIMIT_REACHED',
          limit: Number(limit),
          current,
          resource,
        });
      }
      return next();
    } catch (err) {
      logger.warn('enforceLimit failed open', { limitKey, error: err.message });
      return next();
    }
  };
}

/** Guard for outlet creation. @returns {import('express').RequestHandler} */
function enforceOutletLimit() {
  return enforceLimit({
    limitKey: 'max_outlets',
    resource: 'outlets',
    count: (prisma, headOfficeId) =>
      prisma.outlet.count({ where: { head_office_id: headOfficeId, is_deleted: false } }),
  });
}

/** Guard for user/staff creation. @returns {import('express').RequestHandler} */
function enforceUserLimit() {
  return enforceLimit({
    limitKey: 'max_users',
    resource: 'users',
    count: (prisma, headOfficeId) =>
      prisma.user.count({ where: { head_office_id: headOfficeId, is_deleted: false } }),
  });
}

/**
 * Guard for table creation. Tables are counted across ALL outlets of the
 * head office (the plan limit is per-restaurant-chain, not per-outlet).
 * Bulk creates pass `requested` so a batch cannot jump over the limit.
 * @param {(req:object)=>number} [requested]
 * @returns {import('express').RequestHandler}
 */
function enforceTableLimit(requested) {
  return enforceLimit({
    limitKey: 'max_tables',
    resource: 'tables',
    requested,
    count: (prisma, headOfficeId) =>
      prisma.table.count({
        where: { is_deleted: false, outlet: { head_office_id: headOfficeId, is_deleted: false } },
      }),
  });
}

module.exports = {
  evaluateSubscription,
  loadSubscription,
  requireActiveSubscription,
  enforceLimit,
  enforceOutletLimit,
  enforceUserLimit,
  enforceTableLimit,
};
