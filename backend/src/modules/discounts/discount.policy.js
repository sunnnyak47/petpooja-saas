/**
 * @fileoverview Discount caps by role + coupon evaluation/consumption.
 *
 * Batch 2 (money, M-P1-4): before this module any MANAGE_ORDERS user could
 * apply a 100% manual discount and coupon codes were never validated or
 * consumed on the order path (discount_usages was never written).
 *
 * Rules enforced here, server-side, on every discount path (order create,
 * punch-KOT, apply-discount, assistant action):
 *  - Manual discounts are capped by the caller's role. Defaults below are
 *    configurable per outlet via OutletSetting `discount_caps` (JSON, e.g.
 *    {"cashier":{"max_percent":10,"max_amount":500},"manager":{"max_percent":30}}).
 *  - Exceeding your own cap requires an override authorised by a higher
 *    role: either the caller already holds that role, or a manager/owner PIN
 *    (verified against this outlet's staff) is supplied. The override is
 *    audit-logged by the caller of this module.
 *  - Coupon discounts are computed from the Discount row in the DB (never
 *    from client-supplied type/value) and are exempt from role caps — the
 *    owner configured the promotion. Expiry, start date, minimum order,
 *    outlet scope, channel, global usage limit and per-customer usage limit
 *    are all checked; consumption happens inside the order transaction
 *    under a row lock on the discount so a single-use coupon cannot be
 *    redeemed twice by concurrent requests.
 *
 * @module modules/discounts/discount.policy
 */

const { BadRequestError, ForbiddenError } = require('../../utils/errors');
const { round2 } = require('../../utils/money');
const logger = require('../../config/logger');

/** Default manual-discount caps (percent of subtotal). Sunny to confirm. */
const DEFAULT_CAPS = {
  super_admin: { max_percent: 100, max_amount: null },
  owner: { max_percent: 100, max_amount: null },
  manager: { max_percent: 30, max_amount: null },
  cashier: { max_percent: 10, max_amount: null },
  waiter: { max_percent: 5, max_amount: null },
};

/** Role seniority for override checks (higher wins). */
const ROLE_RANK = { super_admin: 100, owner: 90, manager: 50, cashier: 20, waiter: 10 };

function roleRank(role) {
  return ROLE_RANK[String(role || '').toLowerCase()] || 0;
}

/**
 * Loads the effective caps for an outlet: defaults merged with the outlet's
 * `discount_caps` setting (JSON) when present and parseable. A malformed
 * setting never widens caps — it is ignored with a warning.
 * @param {object} prisma - Prisma client or tx
 * @param {string} outletId
 * @returns {Promise<object>} caps by role
 */
async function loadDiscountCaps(prisma, outletId) {
  const caps = JSON.parse(JSON.stringify(DEFAULT_CAPS));
  try {
    const setting = await prisma.outletSetting.findFirst({
      where: { outlet_id: outletId, setting_key: 'discount_caps' },
      select: { setting_value: true },
    });
    if (setting?.setting_value) {
      const parsed = JSON.parse(setting.setting_value);
      for (const [role, cfg] of Object.entries(parsed || {})) {
        if (!cfg || typeof cfg !== 'object') continue;
        const maxPercent = Number(cfg.max_percent);
        const maxAmount = cfg.max_amount === null || cfg.max_amount === undefined
          ? null : Number(cfg.max_amount);
        caps[String(role).toLowerCase()] = {
          max_percent: Number.isFinite(maxPercent) ? Math.min(Math.max(maxPercent, 0), 100) : 0,
          max_amount: Number.isFinite(maxAmount) ? Math.max(maxAmount, 0) : null,
        };
      }
    }
  } catch (err) {
    logger.warn('discount_caps setting unreadable — using defaults', { error: err.message });
  }
  return caps;
}

/** Cap for one role; unknown roles may not discount manually at all. */
function capForRole(caps, role) {
  return caps[String(role || '').toLowerCase()] || { max_percent: 0, max_amount: 0 };
}

/**
 * Asserts a manual discount amount is within the effective cap.
 * @param {object} args
 * @param {object} args.caps - from loadDiscountCaps
 * @param {string} args.actorRole - caller's role
 * @param {string} [args.authorizerRole] - role of the PIN authorizer, if any
 * @param {number} args.discountAmount
 * @param {number} args.subtotal
 * @returns {{effectiveRole: string, cap: object, override: boolean}}
 * @throws {ForbiddenError} when over cap (message names the cap + remedy)
 */
function assertManualDiscountAllowed({ caps, actorRole, authorizerRole, discountAmount, subtotal }) {
  const amount = round2(Math.max(Number(discountAmount) || 0, 0));
  if (amount <= 0) return { effectiveRole: actorRole, cap: capForRole(caps, actorRole), override: false };

  // The higher of caller / PIN authorizer governs; an authorizer who is not
  // senior to the caller adds nothing.
  const useAuthorizer = authorizerRole && roleRank(authorizerRole) > roleRank(actorRole);
  const effectiveRole = useAuthorizer ? authorizerRole : actorRole;
  const cap = capForRole(caps, effectiveRole);
  const pct = subtotal > 0 ? (amount / subtotal) * 100 : 100;

  if (pct > cap.max_percent + 0.001) {
    throw new ForbiddenError(
      `Discount of ${round2(pct)}% exceeds the ${cap.max_percent}% cap for role '${effectiveRole || 'unknown'}'. `
      + 'A manager/owner PIN override (or a higher role) is required.',
    );
  }
  if (cap.max_amount !== null && cap.max_amount !== undefined && amount > cap.max_amount + 0.001) {
    throw new ForbiddenError(
      `Discount amount ${amount} exceeds the ${cap.max_amount} cap for role '${effectiveRole || 'unknown'}'. `
      + 'A manager/owner PIN override (or a higher role) is required.',
    );
  }
  return { effectiveRole, cap, override: Boolean(useAuthorizer) };
}

/**
 * Pure coupon evaluation against a Discount row. Usage-limit counts are
 * passed in so the same logic serves the validate endpoint (read-only) and
 * the transactional consumption path (counts read under lock).
 * @param {object} discount - Discount row
 * @param {object} args - { outletId, orderTotal, channel, usageCount, customerUsageCount, now }
 * @returns {{valid: boolean, message?: string, discountAmount?: number}}
 */
function evaluateCoupon(discount, { outletId, orderTotal, channel = 'pos', usageCount = 0, customerUsageCount = 0, now = new Date() } = {}) {
  if (!discount || discount.is_deleted || !discount.is_active) {
    return { valid: false, message: 'Invalid coupon code' };
  }
  // Outlet scope: a coupon minted for another outlet is simply invalid here
  // (do not leak that it exists elsewhere).
  if (outletId && discount.outlet_id !== outletId) {
    return { valid: false, message: 'Invalid coupon code' };
  }
  if (discount.start_date && now < new Date(discount.start_date)) {
    return { valid: false, message: 'Coupon not yet active' };
  }
  if (discount.end_date && now > new Date(discount.end_date)) {
    return { valid: false, message: 'Coupon has expired' };
  }
  const total = round2(Number(orderTotal) || 0);
  if (discount.min_order_value && total < Number(discount.min_order_value)) {
    return { valid: false, message: `Minimum order ${discount.min_order_value} required` };
  }
  const channels = Array.isArray(discount.channels) ? discount.channels : [];
  if (channels.length > 0 && channel && !channels.includes(channel)) {
    return { valid: false, message: 'Coupon is not valid on this channel' };
  }
  if (discount.max_uses !== null && discount.max_uses !== undefined
      && usageCount >= Number(discount.max_uses)) {
    return { valid: false, message: 'Coupon usage limit reached' };
  }
  if (discount.max_uses_per_customer !== null && discount.max_uses_per_customer !== undefined
      && customerUsageCount >= Number(discount.max_uses_per_customer)) {
    return { valid: false, message: 'Coupon usage limit reached for this customer' };
  }

  let discountAmount;
  if (discount.type === 'percentage') {
    discountAmount = round2((total * Math.min(Number(discount.value) || 0, 100)) / 100);
    if (discount.max_discount) {
      discountAmount = Math.min(discountAmount, Number(discount.max_discount));
    }
  } else if (discount.type === 'flat') {
    discountAmount = round2(Number(discount.value) || 0);
  } else {
    // bogo / buy_x_get_y need cart composition; never silently discount 0
    // or an invented amount from a bare code.
    return { valid: false, message: `Coupon type '${discount.type}' cannot be applied by code` };
  }
  discountAmount = round2(Math.min(Math.max(discountAmount, 0), total));
  return { valid: true, discountAmount };
}

/** Counts usages for limit checks. */
async function countCouponUsage(prisma, discountId, customerId) {
  const usageCount = await prisma.discountUsage.count({
    where: { discount_id: discountId, is_deleted: false },
  });
  let customerUsageCount = 0;
  if (customerId) {
    customerUsageCount = await prisma.discountUsage.count({
      where: { discount_id: discountId, customer_id: customerId, is_deleted: false },
    });
  }
  return { usageCount, customerUsageCount };
}

/**
 * Validates a coupon code read-only (validate endpoint + pre-checks).
 * @returns {Promise<{valid:boolean, message?:string, discount?:object, discountAmount?:number}>}
 */
async function validateCouponCode(prisma, { code, outletId, orderTotal, customerId, channel }) {
  const discount = await prisma.discount.findFirst({
    where: {
      code: String(code || '').trim().toUpperCase(),
      outlet_id: outletId,
      is_active: true,
      is_deleted: false,
    },
  });
  if (!discount) return { valid: false, message: 'Invalid coupon code' };
  const counts = await countCouponUsage(prisma, discount.id, customerId);
  const result = evaluateCoupon(discount, { outletId, orderTotal, channel, ...counts });
  if (!result.valid) return result;
  return { ...result, discount };
}

/**
 * Consumes a coupon inside an order transaction: locks the discount row
 * (serialising concurrent redemptions), re-validates every rule against
 * fresh counts, then writes the DiscountUsage row. Must be called with the
 * transaction client that also writes the order, so a failed order never
 * burns a use and a burned use never lacks its order.
 * Re-applying the same coupon to the same order is idempotent (unique
 * discount_id+order_id); switching coupons releases the previous usage.
 *
 * @param {object} tx - Prisma transaction client
 * @param {object} args - { code, outletId, orderId, customerId, orderTotal, channel }
 * @returns {Promise<{discount: object, discountAmount: number}>}
 * @throws {BadRequestError} when the coupon is not valid
 */
async function consumeCoupon(tx, { code, outletId, orderId, customerId, orderTotal, channel }) {
  const discount = await tx.discount.findFirst({
    where: {
      code: String(code || '').trim().toUpperCase(),
      outlet_id: outletId,
      is_active: true,
      is_deleted: false,
    },
  });
  if (!discount) throw new BadRequestError('Invalid coupon code');

  // Row lock: concurrent transactions redeeming this coupon serialise here,
  // so the count-then-insert below cannot both pass a max_uses=1 check.
  // (Guarded: unit-test doubles may not implement raw queries.)
  if (typeof tx.$queryRawUnsafe === 'function') {
    await tx.$queryRawUnsafe('SELECT id FROM discounts WHERE id = $1::uuid FOR UPDATE', discount.id);
  }

  const existingForOrder = orderId
    ? await tx.discountUsage.findFirst({
      where: { discount_id: discount.id, order_id: orderId, is_deleted: false },
    })
    : null;

  const counts = await countCouponUsage(tx, discount.id, customerId);
  // Our own prior usage on this order must not count against re-validation.
  if (existingForOrder) {
    counts.usageCount = Math.max(counts.usageCount - 1, 0);
    if (customerId && existingForOrder.customer_id === customerId) {
      counts.customerUsageCount = Math.max(counts.customerUsageCount - 1, 0);
    }
  }
  const result = evaluateCoupon(discount, { outletId, orderTotal, channel, ...counts });
  if (!result.valid) throw new BadRequestError(result.message);

  if (existingForOrder) {
    await tx.discountUsage.update({
      where: { id: existingForOrder.id },
      data: { amount: result.discountAmount, customer_id: customerId || null },
    });
  } else {
    await tx.discountUsage.create({
      data: {
        discount_id: discount.id,
        order_id: orderId || null,
        customer_id: customerId || null,
        amount: result.discountAmount,
      },
    });
  }
  return { discount, discountAmount: result.discountAmount };
}

/**
 * Releases any coupon usage recorded against an order (discount removed or
 * replaced by a manual discount / different coupon).
 */
async function releaseCouponUsage(tx, orderId, exceptDiscountId = null) {
  if (!orderId) return;
  const where = { order_id: orderId, is_deleted: false };
  if (exceptDiscountId) where.discount_id = { not: exceptDiscountId };
  await tx.discountUsage.updateMany({ where, data: { is_deleted: true } });
}

module.exports = {
  DEFAULT_CAPS,
  ROLE_RANK,
  roleRank,
  loadDiscountCaps,
  capForRole,
  assertManualDiscountAllowed,
  evaluateCoupon,
  validateCouponCode,
  consumeCoupon,
  releaseCouponUsage,
};
