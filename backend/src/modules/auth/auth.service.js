/**
 * @fileoverview Authentication service — handles registration, login, JWT, OTP, and password management.
 * @module modules/auth/auth.service
 */

const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const crypto = require('crypto');
const { getDbClient } = require('../../config/database');
const { getRedisClient } = require('../../config/redis');
const mailService = require('../../utils/mail.service');
const smsService = require('../../utils/sms.service');
const sessionService = require('./session.service');

/** SHA-256 hex — reset tokens/OTPs are stored hashed, never plaintext (T-P1-6). */
function hashSecret(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}
const appConfig = require('../../config/app');
const logger = require('../../config/logger');
const { canonicalizePhone } = require('../../utils/validators');
const {
  BadRequestError,
  UnauthorizedError,
  NotFoundError,
  ConflictError,
  ForbiddenError,
} = require('../../utils/errors');

/**
 * Registers a new user with hashed password and assigns role.
 * @param {object} userData - Registration data
 * @param {string} userData.full_name - User's full name
 * @param {string} userData.email - User email
 * @param {string} userData.phone - User phone (Indian 10-digit)
 * @param {string} userData.password - Plain text password
 * @param {string} [userData.role='cashier'] - Role to assign
 * @param {string} [userData.outlet_id] - Outlet assignment
 * @param {object} [auditInfo] - Audit metadata (ip, user_agent, performed_by)
 * @returns {Promise<object>} Created user profile (without password_hash)
 */
async function register(userData, auditInfo = {}) {
  const prisma = getDbClient();

  try {
    // Privilege-escalation guard (C3): never trust the client-supplied role for
    // elevation. Elevated roles may only be granted by an already-authenticated
    // elevated user. 'owner' specifically requires a super_admin; 'manager'
    // requires super_admin or owner. Anonymous/low-privilege callers requesting
    // any elevated role are rejected (not silently downgraded, so attempts are
    // visible rather than masked).
    const requestedRole = userData.role || 'cashier';
    const ELEVATED_ROLES = ['owner', 'manager'];
    if (ELEVATED_ROLES.includes(requestedRole)) {
      const callerRole = auditInfo.performed_by_role || null;
      const isSuperAdmin = callerRole === 'super_admin';
      const isOwner = callerRole === 'owner';
      const allowed =
        (requestedRole === 'owner' && isSuperAdmin) ||
        (requestedRole === 'manager' && (isSuperAdmin || isOwner));
      if (!allowed) {
        throw new ForbiddenError(`You are not authorized to create a user with role '${requestedRole}'`);
      }
    }

    // Cross-tenant escalation guard: a client-supplied outlet_id scopes the new
    // user's POS token into that tenant. register() is optionalAuth and the C3
    // guard above only covers owner/manager, so without this an anonymous caller
    // could self-register a cashier/kitchen_staff/delivery_boy against a VICTIM
    // outlet_id and receive a POS-scoped token inside that tenant. Require an
    // authenticated elevated caller and (unless super_admin, who is platform-
    // level) verify the outlet belongs to the caller's OWN head office.
    if (userData.outlet_id) {
      const callerRole = auditInfo.performed_by_role || null;
      const PRIVILEGED_CALLERS = ['super_admin', 'owner', 'manager'];
      if (!PRIVILEGED_CALLERS.includes(callerRole)) {
        throw new ForbiddenError('You are not authorized to assign an outlet to this user');
      }
      const targetOutlet = await prisma.outlet.findFirst({
        where: { id: userData.outlet_id, is_deleted: false },
        select: { id: true, head_office_id: true },
      });
      if (!targetOutlet) {
        throw new BadRequestError('Target outlet not found');
      }
      if (callerRole !== 'super_admin' && targetOutlet.head_office_id !== auditInfo.performed_by_head_office) {
        throw new ForbiddenError('Outlet does not belong to your head office');
      }
    }

    const existingUser = await prisma.user.findFirst({
      where: {
        OR: [
          { email: userData.email },
          { phone: userData.phone },
        ],
        is_deleted: false,
      },
    });

    if (existingUser) {
      if (existingUser.email === userData.email) {
        throw new ConflictError('Email already registered');
      }
      throw new ConflictError('Phone number already registered');
    }

    const password_hash = await bcrypt.hash(userData.password, appConfig.bcrypt.rounds);

    const role = await prisma.role.findFirst({
      where: { name: userData.role || 'cashier', is_deleted: false },
    });

    if (!role) {
      throw new BadRequestError(`Role '${userData.role}' not found`);
    }

    const result = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          full_name: userData.full_name,
          email: userData.email,
          phone: userData.phone,
          password_hash,
          is_active: true,
        },
      });

      await tx.userRole.create({
        data: {
          user_id: user.id,
          role_id: role.id,
          outlet_id: userData.outlet_id || null,
          is_primary: true,
        },
      });

      await tx.auditLog.create({
        data: {
          user_id: auditInfo.performed_by || user.id,
          outlet_id: userData.outlet_id || null,
          action: 'USER_REGISTERED',
          entity_type: 'user',
          entity_id: user.id,
          new_values: { full_name: user.full_name, email: user.email, phone: user.phone, role: role.name },
          ip_address: auditInfo.ip || null,
          user_agent: auditInfo.user_agent || null,
        },
      });

      return user;
    });

    const { password_hash: _, ...userWithoutPassword } = result;
    return userWithoutPassword;
  } catch (error) {
    if (error instanceof ConflictError || error instanceof BadRequestError || error instanceof ForbiddenError) {
      throw error;
    }
    logger.error('Registration failed', { error: error.message });
    throw error;
  }
}

/**
 * Authenticates a user and returns JWT access + refresh token pair.
 * Checks lockout status and increments failed attempts on failure.
 * @param {string} login - Email or phone number
 * @param {string} password - Plain text password
 * @param {object} [auditInfo] - Audit metadata
 * @returns {Promise<{user: object, accessToken: string, refreshToken: string}>}
 */
async function login(login, password, auditInfo = {}) {
  const prisma = getDbClient();
  const redis = getRedisClient();

  try {
    // Normalise the identifier BEFORE keying the lockout counter. Otherwise
    // casing/format variants of the same account (e.g. "Owner@x.com" vs
    // "owner@x.com", or +91…/0…/spaced phones) each get a FRESH maxAttempts
    // budget, defeating both the Redis pre-check and the locked_until DB write.
    // Canonicalise phone logins to the bare form stored at registration so
    // login-by-phone matches regardless of how it was typed.
    const isEmail = login.includes('@');
    const loginIdentifier = isEmail ? login.toLowerCase() : canonicalizePhone(login);

    const lockoutKey = `${appConfig.redisKeys.loginAttempts}${loginIdentifier}`;
    const attemptsVal = await redis.get(lockoutKey);
    const attempts = attemptsVal ? parseInt(attemptsVal, 10) : 0;

    if (attempts >= appConfig.lockout.maxAttempts) {
      throw new ForbiddenError(
        `Account locked due to too many failed attempts. Try again in ${appConfig.lockout.durationMinutes} minutes.`
      );
    }

    const startDb = Date.now();
    const user = await prisma.user.findFirst({
      where: {
        // Email is matched case-insensitively so logins work regardless of the
        // casing typed OR the casing stored at registration (e.g. "Owner@x.com").
        ...(isEmail ? { email: { equals: loginIdentifier, mode: 'insensitive' } } : { phone: loginIdentifier }),
        is_deleted: false,
      },
      include: {
        user_roles: {
          where: { is_deleted: false },
          include: {
            role: {
              include: {
                role_permissions: {
                  where: { is_deleted: false },
                  include: { permission: true },
                },
              },
            },
            outlet: { select: { id: true, name: true, code: true, primary_color: true, country: true, currency: true, timezone: true, head_office_id: true } },
          },
        },
        head_office: { select: { id: true, name: true, primary_color: true, logo_url: true, setup_completed: true, metadata: true, region: true, currency: true, timezone: true } }
      },
    });
    logger.debug(`Prisma user lookup took ${Date.now() - startDb}ms`);

    if (!user) {
      await incrementLoginAttempts(redis, lockoutKey);
      throw new UnauthorizedError('Invalid credentials');
    }

    if (!user.is_active) {
      throw new ForbiddenError('Account is deactivated. Contact administrator.');
    }

    if (user.locked_until && new Date(user.locked_until) > new Date()) {
      throw new ForbiddenError('Account is temporarily locked. Try again later.');
    }

    const isPasswordValid = await bcrypt.compare(password, user.password_hash);

    if (!isPasswordValid) {
      await incrementLoginAttempts(redis, lockoutKey);
      await prisma.auditLog.create({
        data: {
          user_id: user.id,
          action: 'USER_LOGIN_FAILED',
          entity_type: 'user',
          entity_id: user.id,
          ip_address: auditInfo.ip || null,
          user_agent: auditInfo.user_agent || null,
        },
      }).catch(() => null);

      const currentAttemptsVal = await redis.get(lockoutKey);
      const currentAttempts = currentAttemptsVal ? parseInt(currentAttemptsVal, 10) : 0;
      
      if (currentAttempts >= appConfig.lockout.maxAttempts) {
        await prisma.user.update({
          where: { id: user.id },
          data: {
            locked_until: new Date(Date.now() + appConfig.lockout.durationMinutes * 60000),
            failed_login_attempts: currentAttempts,
          },
        });
      }

      throw new UnauthorizedError('Invalid credentials');
    }

    await redis.del(lockoutKey);

    const primaryRole = user.user_roles.find((ur) => ur.is_primary) || user.user_roles[0];
    const roleName = primaryRole?.role?.name || 'cashier';
    const outletId = primaryRole?.outlet_id || null;
    const permissions = primaryRole?.role?.role_permissions?.map((rp) => rp.permission.key) || [];
    // Some owners were created without a head_office_id on the user row. Derive it
    // from their outlet's head office so /ho/* tenant checks (settings, branding,
    // etc.) work instead of failing with "No head office linked to this account".
    const headOfficeId = user.head_office_id || primaryRole?.outlet?.head_office_id || null;

    // Session id: identifies THIS device login. Carried in both tokens (and
    // preserved across refresh) so the device can be listed and revoked
    // individually from the Devices & Security page.
    const sid = uuidv4();

    const tokenPayload = {
      id: user.id,
      email: user.email,
      phone: user.phone,
      role: roleName,
      outlet_id: outletId,
      head_office_id: headOfficeId,
      primary_color: primaryRole?.outlet?.primary_color || user.head_office?.primary_color || '#4F46E5',
      logo_url: user.head_office?.logo_url || null,
      permissions,
      sid,
    };

    const accessToken = jwt.sign(tokenPayload, appConfig.jwt.secret, {
      expiresIn: appConfig.jwt.accessExpiry,
      issuer: 'msrm-erp',
    });

    const refreshToken = jwt.sign(
      { id: user.id, type: 'refresh', jti: uuidv4(), sid, head_office_id: headOfficeId },
      appConfig.jwt.refreshSecret,
      { expiresIn: appConfig.jwt.refreshExpiry, issuer: 'msrm-erp' }
    );

    await prisma.user.update({
      where: { id: user.id },
      data: { last_login_at: new Date(), failed_login_attempts: 0, locked_until: null },
    });

    await prisma.auditLog.create({
      data: {
        user_id: user.id,
        outlet_id: outletId,
        action: 'USER_LOGIN',
        entity_type: 'user',
        entity_id: user.id,
        ip_address: auditInfo.ip || null,
        user_agent: auditInfo.user_agent || null,
        metadata: { sid },
      },
    });

    const { password_hash: _, ...userWithoutPassword } = user;
    const features = user.head_office?.metadata?.features ?? {};

    return {
      user: {
        ...userWithoutPassword,
        role: roleName,
        outlet_id: outletId,
        outlet: primaryRole?.outlet || null,
        permissions,
        features,
      },
      accessToken,
      refreshToken,
    };
  } catch (error) {
    if (error instanceof UnauthorizedError || error instanceof ForbiddenError || error instanceof ConflictError) {
      throw error;
    }
    logger.error('Login failed', { error: error.message, login });
    throw error;
  }
}

/**
 * Increments failed login attempts in Redis with TTL.
 * @param {import('ioredis').Redis} redis - Redis client
 * @param {string} key - Redis lockout key
 * @returns {Promise<void>}
 */
async function incrementLoginAttempts(redis, key) {
  const current = await redis.incr(key);
  if (current === 1) {
    await redis.expire(key, appConfig.lockout.durationMinutes * 60);
  }
}

/**
 * Validates a refresh token and issues a new access + refresh token pair.
 * @param {string} refreshToken - Current refresh token
 * @returns {Promise<{accessToken: string, refreshToken: string}>}
 */
async function refreshTokens(refreshToken, auditInfo = {}) {
  const prisma = getDbClient();
  const redis = getRedisClient();

  try {
    const isBlacklisted = await redis.get(`${appConfig.redisKeys.tokenBlacklist}${refreshToken}`);
    if (isBlacklisted) throw new UnauthorizedError('Refresh token has been revoked');
    const decoded = jwt.verify(refreshToken, appConfig.jwt.refreshSecret);

    // Preserve the device session id across rotation. A device that was signed
    // out (revoked) must not be able to refresh back to life.
    let sid = decoded.sid || null;
    if (sid) {
      const revoked = await redis.get(`${appConfig.redisKeys.revokedSession}${sid}`);
      if (revoked) throw new UnauthorizedError('Session has been signed out');
    }

    const user = await prisma.user.findFirst({
      where: { id: decoded.id, is_deleted: false, is_active: true },
      include: {
        user_roles: {
          where: { is_deleted: false },
          include: {
            role: { include: { role_permissions: { include: { permission: true } } } },
            outlet: { select: { head_office_id: true, primary_color: true } },
          },
        },
        head_office: { select: { id: true, name: true, setup_completed: true, logo_url: true, primary_color: true } }
      },
    });

    if (!user) {
      throw new UnauthorizedError('User not found or deactivated');
    }

    await redis.setex(
      `${appConfig.redisKeys.tokenBlacklist}${refreshToken}`,
      7 * 24 * 3600,
      'revoked'
    );

    const primaryRole = user.user_roles.find((ur) => ur.is_primary) || user.user_roles[0];
    const roleName = primaryRole?.role?.name || 'cashier';
    const outletId = primaryRole?.outlet_id || null;
    const permissions = primaryRole?.role?.role_permissions?.map((rp) => rp.permission.key) || [];

    // Legacy tokens issued before session tracking carry no sid. Mint one on the
    // first refresh and record a login row so the session becomes visible on the
    // Devices & Security page (a one-time upgrade — the sid then persists).
    const isNewSession = !sid;
    if (isNewSession) sid = uuidv4();

    // head_office_id MUST survive refresh (T-P0-5): without it every guard
    // that scopes by head office saw a scope-less session after 15 minutes.
    const headOfficeId = user.head_office_id
      || primaryRole?.outlet?.head_office_id
      || user.head_office?.id
      || null;

    const newAccessToken = jwt.sign(
      {
        id: user.id, email: user.email, phone: user.phone, role: roleName,
        outlet_id: outletId, head_office_id: headOfficeId,
        primary_color: primaryRole?.outlet?.primary_color || user.head_office?.primary_color || '#4F46E5',
        logo_url: user.head_office?.logo_url || null,
        permissions, sid,
      },
      appConfig.jwt.secret,
      { expiresIn: appConfig.jwt.accessExpiry, issuer: 'msrm-erp' }
    );

    const newRefreshToken = jwt.sign(
      { id: user.id, type: 'refresh', jti: uuidv4(), sid, head_office_id: headOfficeId },
      appConfig.jwt.refreshSecret,
      { expiresIn: appConfig.jwt.refreshExpiry, issuer: 'msrm-erp' }
    );

    if (isNewSession) {
      await prisma.auditLog.create({
        data: {
          user_id: user.id,
          outlet_id: outletId,
          action: 'USER_LOGIN',
          entity_type: 'user',
          entity_id: user.id,
          ip_address: auditInfo.ip || null,
          user_agent: auditInfo.user_agent || null,
          metadata: { sid, via: 'refresh' },
        },
      }).catch(() => null);
    }

    return { accessToken: newAccessToken, refreshToken: newRefreshToken };
  } catch (error) {
    if (error instanceof jwt.TokenExpiredError) {
      throw new UnauthorizedError('Refresh token expired. Please login again.');
    }
    if (error instanceof jwt.JsonWebTokenError) {
      throw new UnauthorizedError('Invalid refresh token');
    }
    throw error;
  }
}

/**
 * Blacklists the current access token in Redis to invalidate the session.
 * @param {string} token - JWT access token to blacklist
 * @param {string} userId - User ID for audit logging
 * @param {object} [auditInfo] - Audit metadata
 * @returns {Promise<void>}
 */
async function logout(token, userId, auditInfo = {}) {
  const prisma = getDbClient();
  const redis = getRedisClient();

  try {
    let ttl = 900;
    let sid = null;
    try {
      const decoded = jwt.verify(token, appConfig.jwt.secret, { ignoreExpiration: true });
      if (decoded?.exp) ttl = Math.max(decoded.exp - Math.floor(Date.now() / 1000), 1);
      sid = decoded?.sid || null;
    } catch (_) { /* use default ttl */ }

    await redis.setex(`${appConfig.redisKeys.tokenBlacklist}${token}`, ttl, 'revoked');

    // Drop this device from the active-sessions list immediately: stamp the sid
    // on the logout audit row (so it reads as "ended") and flag it revoked so it
    // can't be refreshed back to life within the 7-day window.
    if (sid) {
      await redis.setex(`${appConfig.redisKeys.revokedSession}${sid}`, 7 * 24 * 3600, 'revoked');
    }

    await prisma.auditLog.create({
      data: {
        user_id: userId,
        action: 'USER_LOGOUT',
        entity_type: 'user',
        entity_id: userId,
        ip_address: auditInfo.ip || null,
        user_agent: auditInfo.user_agent || null,
        metadata: sid ? { sid } : undefined,
      },
    });

    logger.info('User logged out', { userId, sid });
  } catch (error) {
    logger.error('Logout failed', { error: error.message, userId });
    throw error;
  }
}

/**
 * Generates a 6-digit OTP for phone-based password reset, stores in Redis with 5-minute TTL.
 * @param {string} phone - User's phone number
 * @returns {Promise<{message: string}>}
 */
async function forgotPassword(phone) {
  const prisma = getDbClient();
  const redis = getRedisClient();

  try {
    // Honest not-configured answer, identical whether or not the phone is
    // registered (no account enumeration): without an SMS provider no OTP
    // can be delivered, so do not pretend one was sent.
    if (!smsService.isSmsConfigured() && process.env.NODE_ENV === 'production') {
      return {
        message: 'OTP delivery is not configured on this server. Contact support to reset your password.',
        delivery: 'not_configured',
      };
    }

    const user = await prisma.user.findFirst({
      where: { phone, is_deleted: false },
    });

    if (!user) {
      return { message: 'If this phone is registered, you will receive an OTP shortly', delivery: 'sms' };
    }

    const otp = String(crypto.randomInt(100000, 1000000));
    // Store only the hash — a Redis leak must not hand out live OTPs.
    await redis.setex(`${appConfig.redisKeys.otpPrefix}${phone}`, 300, hashSecret(`${phone}:${otp}`));

    const sms = await smsService.sendOtpSms(phone, otp);
    if (!sms.sent && process.env.NODE_ENV === 'production') {
      logger.error('Password-reset OTP could not be delivered', { reason: sms.reason });
    }
    logger.info('OTP generated for password reset', { phone, delivered: sms.sent });

    const response = { message: 'If this phone is registered, you will receive an OTP shortly', delivery: 'sms' };
    if (process.env.NODE_ENV !== 'production') response.dev_otp = otp;
    return response;
  } catch (error) {
    logger.error('Forgot password failed', { error: error.message, phone });
    throw error;
  }
}

/**
 * Returns the Redis key tracking OTP verification attempts for a phone.
 * @param {string} phone - User's phone number
 * @returns {string}
 */
function otpAttemptsKey(phone) {
  return `${appConfig.redisKeys.loginAttempts}otp:${phone}`;
}

/**
 * Throws if the phone is currently locked out from OTP verification.
 * Mirrors the login lockout (appConfig.lockout). Fails safe (no-op) if Redis
 * is unavailable so the reset flow is never blocked by an infra outage.
 * @param {import('ioredis').Redis} redis - Redis client
 * @param {string} phone - User's phone number
 * @returns {Promise<void>}
 */
async function assertOtpNotLocked(redis, phone) {
  try {
    const val = await redis.get(otpAttemptsKey(phone));
    const attempts = val ? parseInt(val, 10) : 0;
    if (attempts >= appConfig.lockout.maxAttempts) {
      throw new ForbiddenError(
        `Too many invalid OTP attempts. Try again in ${appConfig.lockout.durationMinutes} minutes.`
      );
    }
  } catch (error) {
    if (error instanceof ForbiddenError) throw error;
    logger.warn('Redis unavailable for OTP lockout check; failing open', { error: error.message });
  }
}

/**
 * Records a failed OTP attempt; sets TTL on first failure. Fails safe on Redis error.
 * @param {import('ioredis').Redis} redis - Redis client
 * @param {string} phone - User's phone number
 * @returns {Promise<void>}
 */
async function recordFailedOtpAttempt(redis, phone) {
  try {
    const current = await redis.incr(otpAttemptsKey(phone));
    if (current === 1) {
      await redis.expire(otpAttemptsKey(phone), appConfig.lockout.durationMinutes * 60);
    }
  } catch (error) {
    logger.warn('Redis unavailable recording OTP attempt; failing open', { error: error.message });
  }
}

/**
 * Clears the OTP attempt counter after a successful verification. Fails safe.
 * @param {import('ioredis').Redis} redis - Redis client
 * @param {string} phone - User's phone number
 * @returns {Promise<void>}
 */
async function clearOtpAttempts(redis, phone) {
  try {
    await redis.del(otpAttemptsKey(phone));
  } catch (error) {
    logger.warn('Redis unavailable clearing OTP attempts', { error: error.message });
  }
}

/**
 * Verifies a 6-digit OTP against Redis store.
 * Enforces a per-phone attempt limit + lockout (mirrors login lockout, M1).
 * @param {string} phone - User's phone number
 * @param {string} otp - 6-digit OTP
 * @returns {Promise<{verified: boolean}>}
 */
async function verifyOTP(phone, otp) {
  const redis = getRedisClient();

  try {
    await assertOtpNotLocked(redis, phone);

    const storedOtpHash = await redis.get(`${appConfig.redisKeys.otpPrefix}${phone}`);

    if (!storedOtpHash) {
      await recordFailedOtpAttempt(redis, phone);
      throw new BadRequestError('OTP expired or not found. Please request a new one.');
    }

    if (storedOtpHash !== hashSecret(`${phone}:${otp}`)) {
      await recordFailedOtpAttempt(redis, phone);
      throw new BadRequestError('Invalid OTP');
    }

    await clearOtpAttempts(redis, phone);
    return { verified: true };
  } catch (error) {
    if (error instanceof BadRequestError || error instanceof ForbiddenError) throw error;
    logger.error('OTP verification failed', { error: error.message, phone });
    throw error;
  }
}

/**
 * Resets user password after OTP verification.
 * @param {string} phone - User's phone number
 * @param {string} otp - 6-digit OTP for verification
 * @param {string} newPassword - New plain text password
 * @returns {Promise<{message: string}>}
 */
async function resetPassword(phone, otp, newPassword) {
  const prisma = getDbClient();
  const redis = getRedisClient();

  try {
    await assertOtpNotLocked(redis, phone);

    const storedOtpHash = await redis.get(`${appConfig.redisKeys.otpPrefix}${phone}`);

    if (!storedOtpHash || storedOtpHash !== hashSecret(`${phone}:${otp}`)) {
      await recordFailedOtpAttempt(redis, phone);
      throw new BadRequestError('Invalid or expired OTP');
    }

    const user = await prisma.user.findFirst({
      where: { phone, is_deleted: false },
    });

    if (!user) {
      throw new NotFoundError('User not found');
    }

    const password_hash = await bcrypt.hash(newPassword, appConfig.bcrypt.rounds);

    await prisma.user.update({
      where: { id: user.id },
      data: { password_hash, failed_login_attempts: 0, locked_until: null },
    });

    await redis.del(`${appConfig.redisKeys.otpPrefix}${phone}`);
    await clearOtpAttempts(redis, phone);

    await prisma.auditLog.create({
      data: {
        user_id: user.id,
        action: 'PASSWORD_RESET',
        entity_type: 'user',
        entity_id: user.id,
      },
    });

    // A reset must kill every existing session (T-P1-6) — whoever held the
    // old password/token loses access immediately.
    await sessionService.revokeAllSessions(user.id, { reason: 'password_reset_otp' })
      .catch((err) => logger.warn('Session revoke after OTP reset failed', { error: err.message }));

    return { message: 'Password reset successfully' };
  } catch (error) {
    if (error instanceof BadRequestError || error instanceof NotFoundError || error instanceof ForbiddenError) throw error;
    logger.error('Password reset failed', { error: error.message, phone });
    throw error;
  }
}

/**
 * Returns the current authenticated user's full profile.
 * @param {string} userId - User UUID
 * @returns {Promise<object>} User profile with role and outlet info
 */
async function getCurrentUser(userId) {
  const prisma = getDbClient();

  try {
    const user = await prisma.user.findFirst({
      where: { id: userId, is_deleted: false },
      include: {
        user_roles: {
          where: { is_deleted: false },
          include: {
            role: { select: { name: true, display_name: true } },
            outlet: { select: { id: true, name: true, code: true, city: true } },
          },
        },
        head_office: { select: { id: true, name: true, setup_completed: true, primary_color: true, logo_url: true, metadata: true } }
      },
    });

    if (!user) {
      throw new NotFoundError('User not found');
    }

    const { password_hash: _, ...userWithoutPassword } = user;
    const features = user.head_office?.metadata?.features ?? {};
    return { ...userWithoutPassword, features };
  } catch (error) {
    if (error instanceof NotFoundError) throw error;
    logger.error('Get current user failed', { error: error.message, userId });
    throw error;
  }
}

/**
 * Billing identity of the signed-in outlet: what a terminal needs to print a
 * correct bill with no internet (address, tax registration, region, rate).
 * @param {string|null} outletId - Outlet the session is scoped to
 * @returns {Promise<object|null>} Outlet details, or null when there is none
 */
async function getSessionOutlet(outletId) {
  if (!outletId) return null;
  try {
    const outlet = await getDbClient().outlet.findFirst({
      where: { id: outletId, is_deleted: false },
      select: {
        id: true, name: true, code: true, address_line1: true, address_line2: true,
        city: true, state: true, pincode: true, country: true, phone: true,
        gstin: true, fssai_number: true, abn: true, currency: true, timezone: true, logo_url: true,
        head_office: {
          select: {
            country_code: true, region: true, currency: true, gstin: true, abn: true,
            gst_inclusive: true, default_gst_slab: true, logo_url: true,
          },
        },
      },
    });
    if (!outlet) return null;
    const { head_office: ho, ...rest } = outlet;
    const slab = ho?.default_gst_slab == null ? NaN : Number.parseFloat(ho.default_gst_slab);
    const isAU = rest.country === 'Australia' || rest.currency === 'AUD' || ho?.region === 'AU';
    return {
      ...rest,
      address: [rest.address_line1, rest.address_line2].filter(Boolean).join(', ') || null,
      gstin: rest.gstin || ho?.gstin || null,
      abn: rest.abn || ho?.abn || null,
      logo_url: rest.logo_url || ho?.logo_url || null,
      country_code: isAU ? 'AU' : (ho?.country_code || 'IN'),
      region: isAU ? 'AU' : (ho?.region || 'IN'),
      gst_inclusive: isAU ? true : Boolean(ho?.gst_inclusive),
      gst_rate: isAU ? 10 : (Number.isFinite(slab) ? slab : 5),
    };
  } catch (error) {
    logger.error('Get session outlet failed', { error: error.message, outletId });
    throw error;
  }
}

/**
 * Initiates a password reset flow via email.
 * @param {string} email - User email
 * @returns {Promise<{message: string}>}
 */
async function initiateEmailReset(email) {
  const prisma = getDbClient();

  try {
    // Honest not-configured answer before any user lookup (no enumeration,
    // never fake-sent): without SMTP/SendGrid the link cannot be delivered.
    if (!mailService.isEmailConfigured()) {
      return {
        message: 'Password reset email is not configured on this server. Contact support to reset your password.',
        delivery: 'not_configured',
      };
    }

    const user = await prisma.user.findFirst({
      where: { email, is_deleted: false },
    });

    if (!user) {
      // For security, do not disclose if user exists
      return { message: 'If this email is registered, you will receive a reset link shortly', delivery: 'email' };
    }

    const token = crypto.randomBytes(32).toString('hex');
    const expires = new Date(Date.now() + 3600000); // 1 hour from now

    // Store only the SHA-256 hash (T-P1-6): a DB leak must not yield usable
    // reset links. The plaintext token exists only in the emailed link.
    await prisma.user.update({
      where: { id: user.id },
      data: {
        reset_password_token: hashSecret(token),
        reset_password_expires: expires,
      },
    });

    // HashRouter — must include `/#/` so the SPA picks up the route
    const baseUrl = process.env.FRONTEND_URL || 'http://localhost:3001';
    const resetLink = `${baseUrl}/#/reset-password?token=${token}`;

    // Fetch current branding for email
    const superadminService = require('../superadmin/superadmin.service');
    const branding = await superadminService.getBranding();

    const mailResult = await mailService.sendPasswordResetEmail(email, resetLink, branding.platform_name);

    const response = { message: 'If this email is registered, you will receive a reset link shortly', delivery: 'email' };

    // Dev-only: expose Ethereal preview URL & raw link so testing doesn't require a real inbox
    if (process.env.NODE_ENV !== 'production') {
      if (mailResult?.previewUrl) response.dev_preview_url = mailResult.previewUrl;
      if (mailResult?.transport) response.dev_transport = mailResult.transport;
      response.dev_reset_link = resetLink;
    }

    return response;
  } catch (error) {
    logger.error('Initiate email reset failed', { error: error.message, email });
    throw error;
  }
}

/**
 * Resets user password using a valid email-based reset token.
 * @param {string} token - 32-char hex token
 * @param {string} newPassword - New plain text password
 * @returns {Promise<{message: string}>}
 */
async function resetPasswordByToken(token, newPassword) {
  const prisma = getDbClient();

  try {
    const user = await prisma.user.findFirst({
      where: {
        reset_password_token: hashSecret(token),
        reset_password_expires: { gt: new Date() },
        is_deleted: false,
      },
    });

    if (!user) {
      throw new BadRequestError('Invalid or expired reset token');
    }

    const password_hash = await bcrypt.hash(newPassword, appConfig.bcrypt.rounds);

    await prisma.user.update({
      where: { id: user.id },
      data: {
        password_hash,
        reset_password_token: null,
        reset_password_expires: null,
        failed_login_attempts: 0,
        locked_until: null,
      },
    });

    await prisma.auditLog.create({
      data: {
        user_id: user.id,
        action: 'PASSWORD_RESET_EMAIL',
        entity_type: 'user',
        entity_id: user.id,
      },
    });

    // Single-use (token nulled above) + kill every existing session (T-P1-6).
    await sessionService.revokeAllSessions(user.id, { reason: 'password_reset_email' })
      .catch((err) => logger.warn('Session revoke after email reset failed', { error: err.message }));

    return { message: 'Password reset successfully. You can now login with your new password.' };
  } catch (error) {
    if (error instanceof BadRequestError) throw error;
    logger.error('Password reset by token failed', { error: error.message });
    throw error;
  }
}

/**
 * Authenticated self-service password change. Verifies the user's current
 * password before setting a new one, then audits it.
 * @param {string} userId
 * @param {string} currentPassword
 * @param {string} newPassword
 * @returns {Promise<{message:string}>}
 */
async function changeOwnPassword(userId, currentPassword, newPassword, currentSid = null) {
  const prisma = getDbClient();
  const user = await prisma.user.findFirst({ where: { id: userId, is_deleted: false } });
  if (!user) throw new BadRequestError('Account not found');

  const ok = await bcrypt.compare(currentPassword, user.password_hash);
  if (!ok) throw new UnauthorizedError('Current password is incorrect');

  const sameAsOld = await bcrypt.compare(newPassword, user.password_hash);
  if (sameAsOld) throw new BadRequestError('New password must be different from the current one');

  const password_hash = await bcrypt.hash(newPassword, appConfig.bcrypt.rounds);
  await prisma.user.update({
    where: { id: user.id },
    data: { password_hash, failed_login_attempts: 0, locked_until: null },
  });

  await prisma.auditLog.create({
    data: { user_id: user.id, action: 'PASSWORD_CHANGED', entity_type: 'user', entity_id: user.id },
  }).catch(() => null);

  // Sign out every OTHER device; the current session stays alive.
  await sessionService.revokeAllSessions(user.id, {
    exceptSid: currentSid, reason: 'password_changed',
  }).catch((err) => logger.warn('Session revoke after password change failed', { error: err.message }));

  logger.info('User changed their own password', { userId: user.id });
  return { message: 'Password changed successfully. Other devices have been signed out.' };
}

module.exports = {
  register,
  login,
  refreshTokens,
  logout,
  forgotPassword,
  verifyOTP,
  resetPassword,
  getCurrentUser,
  getSessionOutlet,
  initiateEmailReset,
  resetPasswordByToken,
  changeOwnPassword,
};
