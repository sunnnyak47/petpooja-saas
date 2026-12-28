/**
 * @fileoverview Sentry error reporting — env-gated, honest-off by default.
 *
 * Enabled only when SENTRY_DSN is set AND @sentry/node is installed.
 * The package is intentionally NOT a hard dependency yet (no DSN/account
 * exists); install it when Sentry is adopted:
 *   npm install @sentry/node   (then set SENTRY_DSN in Render env)
 * Until then captureException() is a no-op and boot logs say so plainly —
 * errors still go to Winston + the monitoring module (error_log table).
 * @module config/sentry
 */

const logger = require('./logger');

let sentry = null;
let state = 'off'; // 'off' | 'on' | 'dsn-set-but-package-missing'

if (process.env.SENTRY_DSN) {
  try {
    // Optional dependency: resolved at runtime only when a DSN is configured.
    // eslint-disable-next-line global-require
    sentry = require('@sentry/node');
    sentry.init({
      dsn: process.env.SENTRY_DSN,
      environment: process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV || 'development',
      tracesSampleRate: Number(process.env.SENTRY_TRACES_SAMPLE_RATE || 0),
      // Never attach request bodies/headers (tokens, customer PII) by default.
      sendDefaultPii: false,
    });
    state = 'on';
    logger.info('Sentry error reporting enabled.');
  } catch (err) {
    state = 'dsn-set-but-package-missing';
    logger.warn(
      'SENTRY_DSN is set but @sentry/node is not installed — Sentry is OFF. ' +
      'Run: npm install @sentry/node'
    );
  }
} else {
  logger.info('Sentry error reporting off (SENTRY_DSN not set).');
}

/**
 * Report an exception to Sentry when enabled; no-op otherwise.
 * Only safe context is attached (ids/path/method — never bodies or tokens).
 * @param {Error} err
 * @param {object} [context]
 */
function captureException(err, context = {}) {
  if (!sentry) return;
  try {
    sentry.captureException(err, {
      tags: {
        method: context.method || undefined,
        status_code: context.statusCode || undefined,
      },
      extra: {
        path: context.path,
        request_id: context.requestId,
        user_id: context.userId,
        outlet_id: context.outletId,
      },
    });
  } catch (_) {
    // Reporting must never break request handling.
  }
}

module.exports = { captureException, sentryState: () => state };
