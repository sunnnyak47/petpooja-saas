/**
 * @fileoverview Table controller — HTTP handlers for table and floor plan management.
 * @module modules/orders/table.controller
 */

const tableService = require('./table.service');
const { sendSuccess, sendCreated } = require('../../utils/response');

/** GET /api/orders/tables?outlet_id=&area_id=&status= */
async function listTables(req, res, next) {
  try {
    const outletId = req.query.outlet_id || req.user.outlet_id;
    const tables = await tableService.listTables(outletId, req.query);
    sendSuccess(res, tables, 'Tables retrieved successfully');
  } catch (error) { next(error); }
}

/** POST /api/orders/tables */
async function createTable(req, res, next) {
  try {
    const outletId = req.body.outlet_id || req.user.outlet_id;
    const table = await tableService.createTable({ ...req.body, outlet_id: outletId });
    sendCreated(res, table, 'Table created successfully');
  } catch (error) { next(error); }
}

/** PATCH /api/orders/tables/:id */
async function updateTable(req, res, next) {
  try {
    const table = await tableService.updateTable(req.params.id, req.body, req.user);
    sendSuccess(res, table, 'Table updated');
  } catch (error) { next(error); }
}

/** PATCH /api/orders/tables/:id/status */
async function updateTableStatus(req, res, next) {
  try {
    const table = await tableService.updateTableStatus(req.params.id, req.body.status, req.user);
    sendSuccess(res, table, 'Table status updated');
  } catch (error) { next(error); }
}

/** PATCH /api/orders/tables/bulk-status — { table_ids: [], status } */
async function bulkUpdateTableStatus(req, res, next) {
  try {
    const result = await tableService.bulkUpdateTableStatus(req.body.table_ids, req.body.status, req.user);
    sendSuccess(res, result, `${result.updated} table(s) updated`);
  } catch (error) { next(error); }
}

/** DELETE /api/orders/tables/:id */
async function deleteTable(req, res, next) {
  try {
    await tableService.deleteTable(req.params.id, req.user);
    sendSuccess(res, null, 'Table deleted');
  } catch (error) { next(error); }
}

/** PATCH /api/orders/tables/:id/auto-free — { action: 'free'|'cancel'|'reschedule', minutes } */
async function autoFreeAction(req, res, next) {
  try {
    const result = await tableService.autoFreeAction(req.params.id, req.body.action, req.body.minutes, req.user);
    sendSuccess(res, result, 'Auto-free updated');
  } catch (error) { next(error); }
}

/** POST /api/orders/tables/floor-plan — bulk save entire layout */
async function saveFloorPlan(req, res, next) {
  try {
    const outletId = req.body.outlet_id || req.user.outlet_id;
    const tables = await tableService.saveFloorPlan(outletId, req.body.tables, req.body.areas);
    sendSuccess(res, tables, 'Floor plan saved successfully');
  } catch (error) { next(error); }
}

/** GET /api/orders/table-areas?outlet_id= */
async function listTableAreas(req, res, next) {
  try {
    const outletId = req.query.outlet_id || req.user.outlet_id;
    const areas = await tableService.listTableAreas(outletId);
    sendSuccess(res, areas, 'Table areas retrieved');
  } catch (error) { next(error); }
}

/** POST /api/orders/table-areas */
async function createTableArea(req, res, next) {
  try {
    const outletId = req.body.outlet_id || req.user.outlet_id;
    const area = await tableService.createTableArea({ ...req.body, outlet_id: outletId });
    sendCreated(res, area, 'Table area created');
  } catch (error) { next(error); }
}

/** PATCH /api/orders/table-areas/:id */
async function updateTableArea(req, res, next) {
  try {
    const area = await tableService.updateTableArea(req.params.id, req.body, req.user);
    sendSuccess(res, area, 'Table area updated');
  } catch (error) { next(error); }
}

/** DELETE /api/orders/table-areas/:id */
async function deleteTableArea(req, res, next) {
  try {
    await tableService.deleteTableArea(req.params.id, req.user);
    sendSuccess(res, null, 'Table area deleted');
  } catch (error) { next(error); }
}

/** PATCH /api/orders/tables/:id/covers */
async function updateCovers(req, res, next) {
  try {
    const table = await tableService.updateCovers(req.params.id, req.body.covers, req.user);
    sendSuccess(res, table, 'Covers updated');
  } catch (error) { next(error); }
}

/** PATCH /api/orders/tables/:id/waiter */
async function assignWaiter(req, res, next) {
  try {
    const table = await tableService.assignWaiter(req.params.id, req.body.waiter_id, req.user);
    sendSuccess(res, table, 'Waiter assigned');
  } catch (error) { next(error); }
}

/** POST /api/orders/tables/:id/merge */
async function mergeTables(req, res, next) {
  try {
    const result = await tableService.mergeTables(req.params.id, req.body.target_table_id, req.user);
    sendSuccess(res, result, 'Tables merged');
  } catch (error) { next(error); }
}

/** POST /api/orders/tables/:id/unmerge */
async function unmergeTable(req, res, next) {
  try {
    const table = await tableService.unmergeTable(req.params.id, req.user);
    sendSuccess(res, table, 'Table unmerged');
  } catch (error) { next(error); }
}

module.exports = {
  listTables,
  createTable,
  updateTable,
  updateTableStatus,
  bulkUpdateTableStatus,
  deleteTable,
  saveFloorPlan,
  listTableAreas,
  createTableArea,
  updateTableArea,
  deleteTableArea,
  autoFreeAction,
  updateCovers,
  assignWaiter,
  mergeTables,
  unmergeTable,
};
