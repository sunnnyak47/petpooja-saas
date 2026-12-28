/**
 * @fileoverview Audit log routes — admin-only endpoint for viewing audit trail entries.
 * @module modules/audit/audit.routes
 */

const express = require('express');
const router = express.Router();
const { authenticate } = require('../../middleware/auth.middleware');
const { hasRole, enforceOutletScope } = require('../../middleware/rbac.middleware');
const { getDbClient } = require('../../config/database');
const { sendPaginated, sendError, sendSuccess } = require('../../utils/response');
const logger = require('../../config/logger');

/**
 * GET /api/audit-logs
 * Returns paginated audit log entries scoped to the user's outlet.
 * Supports filtering by entity_type, action, user_id, entity_id, and date range.
 *
 * Query params:
 *   page       - Page number (default: 1)
 *   limit      - Items per page (default: 50, max: 200)
 *   entity_type - Filter by entity type (e.g. 'order', 'menu', 'inventory')
 *   action     - Filter by action (e.g. 'create', 'update', 'delete')
 *   user_id    - Filter by user who performed the action
 *   entity_id  - Filter by specific entity ID
 *   start_date - Filter entries from this date (ISO 8601)
 *   end_date   - Filter entries until this date (ISO 8601)
 */
// WHY: Audit trail is admin-only. enforceOutletScope only forces outlet_id — it does no
// role check — so without a role guard any authenticated outlet user (cashier, kitchen
// staff, etc.) could read the full audit trail. Restrict to admin-level roles.
router.get('/', authenticate, hasRole('super_admin', 'owner', 'manager'), enforceOutletScope, async (req, res) => {
  try {
    const prisma = getDbClient();

    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const skip = (page - 1) * limit;

    // Build filter conditions
    const where = {
      is_deleted: false,
    };

    // Tenant scope: staff own outlet, owner own head office (an owner token
    // has no outlet_id and previously saw EVERY tenant's audit trail),
    // super_admin unrestricted, no scope = fail closed.
    const { outletScopeWhere } = require('../../utils/tenant-scope');
    Object.assign(where, outletScopeWhere(req.user));
    if (req.query.outlet_id && req.user.role === 'super_admin') where.outlet_id = req.query.outlet_id;
    if (req.query.search) {
      where.OR = [
        { entity_type: { contains: req.query.search, mode: 'insensitive' } },
        { action: { contains: req.query.search, mode: 'insensitive' } },
      ];
    }

    if (req.query.entity_type) {
      where.entity_type = req.query.entity_type;
    }
    if (req.query.action) {
      where.action = req.query.action;
    }
    if (req.query.user_id) {
      where.user_id = req.query.user_id;
    }
    if (req.query.entity_id) {
      where.entity_id = req.query.entity_id;
    }

    // Date range filtering
    if (req.query.start_date || req.query.end_date) {
      where.created_at = {};
      if (req.query.start_date) {
        where.created_at.gte = new Date(req.query.start_date);
      }
      if (req.query.end_date) {
        // Date-only end = inclusive whole day (was midnight, excluding the day).
        const end = new Date(req.query.end_date);
        if (/^\d{4}-\d{2}-\d{2}$/.test(req.query.end_date)) end.setUTCHours(23, 59, 59, 999);
        where.created_at.lte = end;
      }
    }

    const [logs, total] = await Promise.all([
      prisma.auditLog.findMany({
        where,
        orderBy: req.query.sort === 'oldest' ? { created_at: 'asc' } : { created_at: 'desc' },
        skip,
        take: limit,
        include: {
          user: {
            select: {
              id: true,
              full_name: true,
              email: true,
              phone: true,
            },
          },
        },
      }),
      prisma.auditLog.count({ where }),
    ]);

    sendPaginated(res, logs, total, page, limit, 'Audit logs retrieved');
  } catch (err) {
    logger.error('Failed to fetch audit logs', { error: err.message });
    sendError(res, 500, 'Failed to fetch audit logs');
  }
});

/**
 * GET /api/audit-logs/entity/:entityType/:entityId
 * Returns all audit entries for a specific entity (e.g. a particular order).
 * Useful for viewing the complete change history of a single record.
 */
// WHY: Same admin-only guard as the list route — entity history is part of the audit trail.
router.get('/entity/:entityType/:entityId', authenticate, hasRole('super_admin', 'owner', 'manager'), enforceOutletScope, async (req, res) => {
  try {
    const prisma = getDbClient();
    const { entityType, entityId } = req.params;

    const where = {
      entity_type: entityType,
      entity_id: entityId,
      is_deleted: false,
    };

    // Scope to the caller's tenant (Batch 3A): staff own outlet, owner own
    // head office, super_admin unrestricted. Fail closed with no scope.
    const { outletScopeWhere } = require('../../utils/tenant-scope');
    Object.assign(where, outletScopeWhere(req.user));

    const logs = await prisma.auditLog.findMany({
      where,
      orderBy: { created_at: 'desc' },
      include: {
        user: {
          select: {
            id: true,
            full_name: true,
            email: true,
          },
        },
      },
    });

    sendSuccess(res, logs, `Audit history for ${entityType} ${entityId}`);
  } catch (err) {
    logger.error('Failed to fetch entity audit history', { error: err.message });
    sendError(res, 500, 'Failed to fetch entity audit history');
  }
});

module.exports = router;
