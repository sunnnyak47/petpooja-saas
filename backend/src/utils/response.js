/**
 * @fileoverview Standard API response helpers.
 * All API endpoints MUST use these helpers to ensure consistent response format.
 * Format: { success: boolean, data: any, message: string, meta?: object }
 * @module utils/response
 */

/**
 * Sends a success response with status 200.
 * @param {import('express').Response} res - Express response object
 * @param {*} data - Response payload
 * @param {string} [message='Success'] - Human-readable message
 * @param {object} [meta=null] - Optional metadata (pagination, counts)
 * @returns {void}
 */
/**
 * Deep-strips password_hash from any response payload (safety net — services
 * should already omit it; T-P1-2). Only plain objects/arrays are recursed,
 * so Dates, Decimals and other class instances pass through untouched.
 */
function stripSecrets(value, seen = new WeakSet()) {
  if (Array.isArray(value)) {
    if (seen.has(value)) return value;
    seen.add(value);
    return value.map((v) => stripSecrets(v, seen));
  }
  if (value && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    if (seen.has(value)) return value;
    seen.add(value);
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === 'password_hash') continue;
      out[k] = stripSecrets(v, seen);
    }
    return out;
  }
  return value;
}

function sendSuccess(res, data, message = 'Success', meta = null) {
  const response = { success: true, data: stripSecrets(data), message };
  if (meta) {
    response.meta = meta;
  }
  res.status(200).json(response);
}

/**
 * Sends a created response with status 201.
 * @param {import('express').Response} res - Express response object
 * @param {*} data - Created resource data
 * @param {string} [message='Created successfully'] - Human-readable message
 * @returns {void}
 */
function sendCreated(res, data, message = 'Created successfully') {
  res.status(201).json({ success: true, data: stripSecrets(data), message });
}

/**
 * Sends a paginated list response with meta information.
 * @param {import('express').Response} res - Express response object
 * @param {Array} data - Array of items
 * @param {number} total - Total count of items (before pagination)
 * @param {number} page - Current page number
 * @param {number} limit - Items per page
 * @param {string} [message='Success'] - Human-readable message
 * @returns {void}
 */
function sendPaginated(res, data, total, page, limit, message = 'Success') {
  const totalPages = Math.ceil(total / limit);
  res.status(200).json({
    success: true,
    data: stripSecrets(data),
    message,
    meta: {
      total,
      page,
      limit,
      totalPages,
      hasNextPage: page < totalPages,
      hasPrevPage: page > 1,
    },
  });
}

/**
 * Sends an error response with appropriate HTTP status.
 * @param {import('express').Response} res - Express response object
 * @param {number} statusCode - HTTP status code
 * @param {string} message - Error message
 * @param {*} [errors=null] - Validation errors or additional details
 * @returns {void}
 */
function sendError(res, statusCode, message, errors = null) {
  const response = { success: false, data: null, message };
  if (errors) {
    response.errors = errors;
  }
  res.status(statusCode).json(response);
}

module.exports = { sendSuccess, sendCreated, sendPaginated, sendError, stripSecrets };
