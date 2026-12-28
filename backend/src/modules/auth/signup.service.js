/**
 * @fileoverview Self-serve signup — public restaurant registration with a
 * 14-day trial. Atomically provisions, in ONE transaction:
 *   HeadOffice + first Outlet + owner User + owner UserRole
 *   + trial Subscription (linked to a trial BillingPlan) + audit log.
 * Either everything exists or nothing does.
 *
 * Design decisions (Add Batch 1, 28 Dec 2026):
 * - Trial length: 14 days (`TRIAL_DAYS`), stored on
 *   `Subscription.trial_ends_at` AND `expires_at`; status 'trial',
 *   amount 0. No card is collected — copy must never claim otherwise.
 * - Trial limits live on a BillingPlan row (code `IN_TRIAL` / `AU_TRIAL`),
 *   upserted inside the transaction so signup works even before the seed
 *   has run, and tunable later as data (superadmin billing plans UI)
 *   without a code change. Defaults: 1 outlet, 5 users, 20 tables.
 *   Enforcement: middleware/planLimit.middleware.js.
 * - Trial expiry: after `trial_ends_at`, writes are blocked (order punching
 *   via rbac.checkLicense, outlet/user/table creation via
 *   requireActiveSubscription) with 403 TRIAL_EXPIRED; login and reads keep
 *   working so the owner can see their data and upgrade. Nothing is deleted.
 * - Email/phone verification: NOT performed (no fake "we sent a code").
 *   `User.is_email_verified` / `is_phone_verified` already exist and stay
 *   false. When a real sender (MSG91/Meta/email) is wired, add token/OTP
 *   issuance here and flip the flags on confirm; gate sensitive actions
 *   (password reset already uses OTP/email token) on the flags then.
 * - Abuse controls: strict per-IP signup rate limit (rateLimit.middleware
 *   `signupLimiter`), Joi validation, global email/phone uniqueness, and
 *   the trial caps above. No CAPTCHA yet — add one if signup spam appears.
 * @module modules/auth/signup.service
 */

const crypto = require('crypto');
const bcrypt = require('bcrypt');
const { getDbClient } = require('../../config/database');
const appConfig = require('../../config/app');
const logger = require('../../config/logger');
const { ConflictError } = require('../../utils/errors');

const TRIAL_DAYS = 14;

/** Trial plan defaults per region. Data, not enforcement logic — see header. */
const TRIAL_PLANS = {
  IN: {
    code: 'IN_TRIAL',
    name: 'India — 14-day Trial',
    description: 'Self-serve 14-day trial. 1 outlet, 5 users, 20 tables. No card collected.',
    region: 'IN',
    currency: 'INR',
    country: 'India',
    timezone: 'Asia/Kolkata',
    regulations_profile: 'INDIA',
    max_outlets: 1,
    max_users: 5,
    max_tables: 20,
  },
  AU: {
    code: 'AU_TRIAL',
    name: 'Australia — 14-day Trial',
    description: 'Self-serve 14-day trial. 1 outlet, 5 users, 20 tables. No card collected.',
    region: 'AU',
    currency: 'AUD',
    country: 'Australia',
    timezone: 'Australia/Sydney',
    regulations_profile: 'AUSTRALIA',
    max_outlets: 1,
    max_users: 5,
    max_tables: 20,
  },
};

/**
 * Generates a globally-unique outlet code (Outlet.code is @unique).
 * @param {string} name - Restaurant name
 * @returns {string} e.g. "QA-8F3K2A"
 */
function generateOutletCode(name) {
  const prefix = String(name || 'OUT').replace(/[^a-zA-Z0-9]/g, '').slice(0, 3).toUpperCase() || 'OUT';
  const suffix = crypto.randomBytes(4).toString('hex').toUpperCase().slice(0, 6);
  return `${prefix}-${suffix}`.slice(0, 20);
}

/**
 * Maps a Prisma P2002 unique-violation to an honest conflict error, or
 * returns null when the violation is retryable (outlet code / role race).
 * @param {object} error - Prisma error
 * @returns {ConflictError|null|'retry'}
 */
function classifyUniqueViolation(error) {
  if (!error || error.code !== 'P2002') return null;
  const target = JSON.stringify(error.meta?.target || '');
  if (target.includes('code') || target.includes('name')) return 'retry';
  if (target.includes('email')) {
    return new ConflictError('An account with this email already exists. Try logging in instead.');
  }
  if (target.includes('phone')) {
    return new ConflictError('An account with this phone number already exists. Try logging in instead.');
  }
  return new ConflictError('An account with these details already exists. Try logging in instead.');
}

/**
 * Registers a new restaurant (self-serve) and starts its 14-day trial.
 * Input is Joi-validated by the route (signupSchema) before this runs.
 *
 * @param {object} data
 * @param {string} data.restaurant_name
 * @param {string} data.owner_name
 * @param {string} data.email - normalised lowercase by Joi
 * @param {string} data.phone - canonicalised by Joi phoneRequired
 * @param {string} data.password - plain text, policy enforced by Joi
 * @param {string} [data.city]
 * @param {string} [data.country_code='IN'] - 'IN' | 'AU'
 * @param {object} [auditInfo] - { ip, user_agent }
 * @returns {Promise<object>} Provisioned ids + trial window + plan limits.
 *   No tokens: the owner logs in next (registration never auto-authenticates,
 *   matching /auth/register).
 * @throws {ConflictError} email/phone already registered (409)
 */
async function signupRestaurant(data, auditInfo = {}) {
  const prisma = getDbClient();
  const region = TRIAL_PLANS[data.country_code] ? data.country_code : 'IN';
  const trialPlan = TRIAL_PLANS[region];
  const email = String(data.email).trim().toLowerCase();
  const phone = data.phone;

  // Fast, honest conflict checks (the DB unique constraints + P2002 mapping
  // below remain the race-proof backstop).
  const [existingUser, existingHeadOffice] = await Promise.all([
    prisma.user.findFirst({
      where: {
        OR: [
          { email: { equals: email, mode: 'insensitive' } },
          { phone },
        ],
        is_deleted: false,
      },
      select: { email: true, phone: true },
    }),
    prisma.headOffice.findFirst({
      where: { contact_email: { equals: email, mode: 'insensitive' }, is_deleted: false },
      select: { id: true },
    }),
  ]);
  if (existingUser) {
    if (existingUser.email && existingUser.email.toLowerCase() === email) {
      throw new ConflictError('An account with this email already exists. Try logging in instead.');
    }
    throw new ConflictError('An account with this phone number already exists. Try logging in instead.');
  }
  if (existingHeadOffice) {
    throw new ConflictError('A restaurant with this email already exists. Try logging in instead.');
  }

  const password_hash = await bcrypt.hash(data.password, appConfig.bcrypt.rounds);
  const now = new Date();
  const trialEndsAt = new Date(now.getTime() + TRIAL_DAYS * 24 * 60 * 60 * 1000);

  // Retry the whole transaction only on retryable unique races (outlet code
  // collision, two signups creating the 'owner' role / trial plan at once).
  // Any other failure rolls everything back — no half-provisioned tenant.
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      return await prisma.$transaction(async (tx) => {
        const plan = await tx.billingPlan.upsert({
          where: { code: trialPlan.code },
          // Never overwrite tuned limits on an existing trial plan row.
          update: {},
          create: {
            code: trialPlan.code,
            name: trialPlan.name,
            description: trialPlan.description,
            region: trialPlan.region,
            currency: trialPlan.currency,
            base_monthly_fee: 0,
            monthly_min_fee: 0,
            max_outlets: trialPlan.max_outlets,
            max_users: trialPlan.max_users,
            max_tables: trialPlan.max_tables,
            features: { trial: true, trial_days: TRIAL_DAYS },
            sort_order: 1,
          },
        });

        const headOffice = await tx.headOffice.create({
          data: {
            name: data.restaurant_name,
            legal_name: data.restaurant_name,
            contact_email: email,
            contact_phone: phone,
            whatsapp_number: phone,
            is_active: true,
            plan: 'TRIAL',
            setup_completed: false,
            country_code: region,
            currency: trialPlan.currency,
            region: trialPlan.region,
            regulations_profile: trialPlan.regulations_profile,
            timezone: trialPlan.timezone,
            metadata: { signup_source: 'self_serve', trial_started_at: now.toISOString() },
          },
        });

        const outlet = await tx.outlet.create({
          data: {
            head_office_id: headOffice.id,
            name: data.city ? `${data.restaurant_name} - ${data.city}` : data.restaurant_name,
            code: generateOutletCode(data.restaurant_name),
            type: 'restaurant',
            city: data.city || null,
            country: trialPlan.country,
            phone,
            email,
            currency: trialPlan.currency,
            timezone: trialPlan.timezone,
            is_active: true,
          },
        });

        const user = await tx.user.create({
          data: {
            full_name: data.owner_name,
            email,
            phone,
            password_hash,
            head_office_id: headOffice.id,
            is_active: true,
            // Honest flags: no verification message is sent at signup.
            is_email_verified: false,
            is_phone_verified: false,
          },
        });

        let ownerRole = await tx.role.findFirst({ where: { name: 'owner', is_deleted: false } });
        if (!ownerRole) {
          ownerRole = await tx.role.create({
            data: { name: 'owner', display_name: 'Restaurant Owner', is_system: true },
          });
        }

        await tx.userRole.create({
          data: { user_id: user.id, role_id: ownerRole.id, outlet_id: outlet.id, is_primary: true },
        });

        const subscription = await tx.subscription.create({
          data: {
            head_office_id: headOffice.id,
            plan_id: plan.id,
            plan_name: 'TRIAL',
            status: 'trial',
            billing_cycle: 'trial',
            amount: 0,
            region: trialPlan.region,
            currency: trialPlan.currency,
            starts_at: now,
            expires_at: trialEndsAt,
            trial_ends_at: trialEndsAt,
          },
        });

        await tx.auditLog.create({
          data: {
            user_id: user.id,
            outlet_id: outlet.id,
            action: 'SELF_SERVE_SIGNUP',
            entity_type: 'restaurant',
            entity_id: headOffice.id,
            new_values: {
              restaurant_name: data.restaurant_name,
              owner_email: email,
              region,
              trial_ends_at: trialEndsAt.toISOString(),
            },
            ip_address: auditInfo.ip || null,
            user_agent: auditInfo.user_agent || null,
          },
        });

        return {
          head_office_id: headOffice.id,
          outlet_id: outlet.id,
          outlet_code: outlet.code,
          user_id: user.id,
          email,
          plan: 'TRIAL',
          trial_days: TRIAL_DAYS,
          trial_ends_at: trialEndsAt.toISOString(),
          subscription_id: subscription.id,
          limits: {
            max_outlets: plan.max_outlets,
            max_users: plan.max_users,
            max_tables: plan.max_tables,
          },
          email_verified: false,
          phone_verified: false,
          next_step: 'login',
        };
      });
    } catch (error) {
      lastError = error;
      const classified = classifyUniqueViolation(error);
      if (classified === 'retry' && attempt < 3) continue;
      if (classified && classified !== 'retry') throw classified;
      throw error;
    }
  }
  throw lastError;
}

module.exports = { signupRestaurant, TRIAL_DAYS, TRIAL_PLANS, generateOutletCode };
