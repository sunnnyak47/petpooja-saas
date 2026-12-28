/**
 * @fileoverview Rate limiting middleware using express-rate-limit.
 * Provides separate limiters for general API and auth endpoints.
 * @module middleware/rateLimit
 */

const rateLimit = require('express-rate-limit');
const jwt = require('jsonwebtoken');
const appConfig = require('../config/app');
const { sendError } = require('../utils/response');

/**
 * Rate-limit bucket key: user + IP. The general limiter runs BEFORE auth, so
 * req.user is unset — decode (not verify) the bearer token purely to bucket
 * by user id. A forged id only changes the bucket, never grants access, and
 * the IP half of the key still bounds abuse from one address. Without this,
 * every terminal in a busy outlet behind one NAT IP shared a single bucket.
 */
function userIpKey(req) {
  let userId = req.user?.id || null;
  if (!userId && req.headers?.authorization?.startsWith('Bearer ')) {
    try {
      userId = jwt.decode(req.headers.authorization.split(' ')[1])?.id || null;
    } catch (_) { userId = null; }
  }
  return userId ? `${userId}:${req.ip}` : req.ip;
}

/**
 * General API rate limiter: per user+IP (default 600/min, env-tunable).
 * Auth endpoints keep their own strict IP limiter below.
 */
const generalLimiter = rateLimit({
  windowMs: appConfig.rateLimit.windowMs,
  max: appConfig.rateLimit.general,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, data: null, message: 'Too many requests, please try again later' },
  keyGenerator: userIpKey,
  handler: (req, res) => {
    sendError(res, 429, 'Too many requests, please try again later');
  },
});

/**
 * Auth endpoint rate limiter: 5 requests per minute per IP.
 */
const authLimiter = rateLimit({
  windowMs: appConfig.rateLimit.windowMs,
  max: appConfig.rateLimit.auth,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.ip,
  handler: (req, res) => {
    sendError(res, 429, 'Too many authentication attempts, please try again later');
  },
});

/**
 * Webhook endpoint rate limiter: 1000 requests per minute.
 * Higher limit for external service callbacks.
 */
const webhookLimiter = rateLimit({
  windowMs: appConfig.rateLimit.windowMs,
  max: 1000,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.ip,
  handler: (req, res) => {
    sendError(res, 429, 'Webhook rate limit exceeded');
  },
});

/**
 * File upload rate limiter: 10 uploads per minute per user.
 */
const uploadLimiter = rateLimit({
  windowMs: appConfig.rateLimit.windowMs,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userIpKey,
  handler: (req, res) => {
    sendError(res, 429, 'Too many file uploads, please try again later');
  },
});

/**
 * Self-serve signup limiter: account creation is the abuse-sensitive path
 * (trial farming / spam tenants), so it gets a much tighter per-IP budget
 * than login. Default 5 signups/hour/IP, env-tunable.
 */
const signupLimiter = rateLimit({
  windowMs: parseInt(process.env.SIGNUP_RATE_LIMIT_WINDOW_MS, 10) || 60 * 60 * 1000,
  max: parseInt(process.env.SIGNUP_RATE_LIMIT_MAX, 10) || 5,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.ip,
  handler: (req, res) => {
    sendError(res, 429, 'Too many signup attempts from this network. Please try again later.');
  },
});

module.exports = { generalLimiter, authLimiter, signupLimiter, webhookLimiter, uploadLimiter, userIpKey };
