/**
 * @fileoverview Auth routes — maps HTTP endpoints to controllers with middleware.
 * @module modules/auth/auth.routes
 */

const express = require('express');
const router = express.Router();
const authController = require('./auth.controller');
const { validate } = require('../../middleware/validate.middleware');
const { authenticate, optionalAuth } = require('../../middleware/auth.middleware');
const { authLimiter, signupLimiter } = require('../../middleware/rateLimit.middleware');
const { enforceUserLimit, requireActiveSubscription } = require('../../middleware/planLimit.middleware');
const {
  registerSchema,
  signupSchema,
  loginSchema,
  refreshTokenSchema,
  forgotPasswordSchema,
  verifyOtpSchema,
  resetPasswordSchema,
  forgotPasswordEmailSchema,
  resetPasswordTokenSchema,
  changePasswordSchema,
} = require('./auth.validation');

/**
 * GET /api/auth/branding
 * Public — Fetch platform branding
 */
router.get('/branding', authController.getBranding);

/**
 * POST /api/auth/register
 * Public (first run) or requires super_admin/owner role
 */
router.post('/register', authLimiter, optionalAuth, validate(registerSchema), requireActiveSubscription(), enforceUserLimit(), authController.register);

/**
 * POST /api/auth/signup
 * Public self-serve restaurant signup — 14-day trial, no card collected.
 * Strict per-IP limiter (trial-farming guard) + Joi validation.
 */
router.post('/signup', signupLimiter, validate(signupSchema), authController.signup);

/**
 * POST /api/auth/login
 * Public — rate limited to 5/min
 */
router.post('/login', authLimiter, validate(loginSchema), authController.login);

/**
 * POST /api/auth/refresh-token
 * Public — requires valid refresh token in body
 */
router.post('/refresh-token', authLimiter, validate(refreshTokenSchema), authController.refreshToken);

/**
 * POST /api/auth/logout
 * Requires authentication
 */
router.post('/logout', authenticate, authController.logout);

/**
 * POST /api/auth/forgot-password
 * Public — sends OTP to phone
 */
router.post('/forgot-password', authLimiter, validate(forgotPasswordSchema), authController.forgotPassword);

/**
 * POST /api/auth/verify-otp
 * Public — verifies OTP
 */
router.post('/verify-otp', authLimiter, validate(verifyOtpSchema), authController.verifyOtp);

/**
 * POST /api/auth/reset-password
 * Public — resets password with valid OTP
 */
router.post('/reset-password', authLimiter, validate(resetPasswordSchema), authController.resetPassword);

/**
 * POST /api/auth/forgot-password-email
 * Public — sends reset link to email
 */
router.post('/forgot-password-email', authLimiter, validate(forgotPasswordEmailSchema), authController.forgotPasswordEmail);

/**
 * POST /api/auth/reset-password-token
 * Public — resets password with valid email token
 */
router.post('/reset-password-token', authLimiter, validate(resetPasswordTokenSchema), authController.resetPasswordToken);

/**
 * GET /api/auth/me
 * Requires authentication — returns current user profile
 */
router.get('/me', authenticate, authController.getMe);

/**
 * Change own password (authenticated). Requires the current password.
 */
router.post('/change-password', authenticate, authLimiter, validate(changePasswordSchema), authController.changePassword);

/**
 * Devices & Security (authenticated, self-service).
 * GET  /api/auth/sessions               — active device sessions + last-login summary
 * GET  /api/auth/login-history          — paginated login/logout history
 * POST /api/auth/sessions/logout-others — sign out all other devices
 * POST /api/auth/sessions/:sid/revoke   — sign out one device
 */
router.get('/sessions', authenticate, authController.getSessions);
router.get('/login-history', authenticate, authController.getLoginHistory);
router.post('/sessions/logout-others', authenticate, authController.logoutOtherDevices);
router.post('/sessions/:sid/revoke', authenticate, authController.revokeSession);

module.exports = router;
