/**
 * @fileoverview Table routes — maps endpoints to controllers with auth + validation.
 * @module modules/orders/table.routes
 */

const express = require('express');
const router = express.Router();
const tableController = require('./table.controller');
const { authenticate } = require('../../middleware/auth.middleware');
const { hasPermission, enforceOutletScope } = require('../../middleware/rbac.middleware');
const { requireActiveSubscription, enforceTableLimit } = require('../../middleware/planLimit.middleware');
const { validate } = require('../../middleware/validate.middleware');
const {
  createTableSchema,
  updateTableStatusSchema,
  bulkUpdateTableStatusSchema,
  autoFreeActionSchema,
  updateTableSchema,
  createTableAreaSchema,
  updateTableAreaSchema,
  saveFloorPlanSchema,
  updateCoversSchema,
  assignWaiterSchema,
  mergeTableSchema,
} = require('./table.validation');

/* ── Table Areas (must be before /:id routes) ── */
router.get('/areas', authenticate, enforceOutletScope, tableController.listTableAreas);
router.post('/areas', authenticate, enforceOutletScope, hasPermission('MANAGE_POS'), validate(createTableAreaSchema), tableController.createTableArea);
router.patch('/areas/:id', authenticate, enforceOutletScope, hasPermission('MANAGE_POS'), validate(updateTableAreaSchema), tableController.updateTableArea);
router.delete('/areas/:id', authenticate, enforceOutletScope, hasPermission('MANAGE_POS'), tableController.deleteTableArea);

/* ── Floor Plan bulk save ── */
router.post('/floor-plan', authenticate, enforceOutletScope, hasPermission('MANAGE_POS'), validate(saveFloorPlanSchema), tableController.saveFloorPlan);

/* ── Bulk status (tick-select → mark free / change status). Before /:id ── */
router.patch('/bulk-status', authenticate, enforceOutletScope, hasPermission('MANAGE_POS'), validate(bulkUpdateTableStatusSchema), tableController.bulkUpdateTableStatus);

/* ── Tables ── */
router.get('/', authenticate, enforceOutletScope, tableController.listTables);
router.post('/', authenticate, enforceOutletScope, hasPermission('MANAGE_POS'), validate(createTableSchema), requireActiveSubscription(), enforceTableLimit(), tableController.createTable);
router.patch('/:id/auto-free', authenticate, enforceOutletScope, validate(autoFreeActionSchema), tableController.autoFreeAction);
router.patch('/:id/covers', authenticate, enforceOutletScope, hasPermission('MANAGE_ORDERS'), validate(updateCoversSchema), tableController.updateCovers);
router.patch('/:id/waiter', authenticate, enforceOutletScope, hasPermission('MANAGE_ORDERS'), validate(assignWaiterSchema), tableController.assignWaiter);
router.post('/:id/merge', authenticate, enforceOutletScope, hasPermission('MANAGE_ORDERS'), validate(mergeTableSchema), tableController.mergeTables);
router.post('/:id/unmerge', authenticate, enforceOutletScope, hasPermission('MANAGE_ORDERS'), tableController.unmergeTable);
router.patch('/:id/status', authenticate, enforceOutletScope, hasPermission('MANAGE_POS'), validate(updateTableStatusSchema), tableController.updateTableStatus);
router.patch('/:id', authenticate, enforceOutletScope, hasPermission('MANAGE_POS'), validate(updateTableSchema), tableController.updateTable);
router.delete('/:id', authenticate, enforceOutletScope, hasPermission('MANAGE_POS'), tableController.deleteTable);

module.exports = router;
