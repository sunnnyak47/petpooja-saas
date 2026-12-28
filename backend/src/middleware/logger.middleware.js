/**
 * @fileoverview HTTP request/response logging middleware using Morgan + Winston.
 *
 * Production logs are structured (one JSON object per request via Winston).
 * Only the URL *path* is logged — never the query string, headers, or body —
 * so tokens passed as query params (e.g. /metrics?token=...) or credentials
 * can never leak into log files/aggregators.
 * @module middleware/logger
 */

const morgan = require('morgan');
const logger = require('../config/logger');

/**
 * Custom Morgan token for response time with color coding.
 */
morgan.token('colored-status', (req, res) => {
  const status = res.statusCode;
  if (status >= 500) return `\x1b[31m${status}\x1b[0m`;
  if (status >= 400) return `\x1b[33m${status}\x1b[0m`;
  if (status >= 300) return `\x1b[36m${status}\x1b[0m`;
  return `\x1b[32m${status}\x1b[0m`;
});

/**
 * Correlation id token — mirrors the X-Request-Id assigned by the requestId
 * middleware so access logs and error responses can be joined on one id.
 */
morgan.token('request-id', (req) => req.id || '-');

/** URL path only — query string deliberately excluded (secret hygiene). */
morgan.token('path-only', (req) => req.path || (req.url || '').split('?')[0]);

/**
 * Morgan stream that writes to Winston logger.
 */
const stream = {
  write: (message) => {
    logger.info(message.trim(), { source: 'http' });
  },
};

/**
 * Development HTTP logger — colorized, concise format.
 */
const devLogger = morgan(':method :path-only :colored-status :response-time ms - :res[content-length]', {
  stream,
  skip: (req) => req.path === '/health',
});

/**
 * Production HTTP logger — structured JSON fields, path only.
 * Emitted through Winston's JSON format as the message payload.
 */
const prodLogger = morgan(
  (tokens, req, res) => JSON.stringify({
    type: 'http_request',
    method: tokens.method(req, res),
    path: tokens['path-only'](req, res),
    status: Number(tokens.status(req, res)) || res.statusCode,
    response_ms: Number(tokens['response-time'](req, res)) || null,
    content_length: tokens.res(req, res, 'content-length') || null,
    request_id: tokens['request-id'](req, res),
    ip: req.ip || null,
    user_id: req.user?.id || null,
    outlet_id: req.user?.outlet_id || null,
  }),
  {
    stream,
    skip: (req) => req.path === '/health',
  }
);

/**
 * Returns the appropriate HTTP logger middleware based on NODE_ENV.
 * @returns {import('express').RequestHandler} Morgan middleware instance
 */
function httpLogger() {
  if (process.env.NODE_ENV === 'production') {
    return prodLogger;
  }
  return devLogger;
}

module.exports = { httpLogger };
