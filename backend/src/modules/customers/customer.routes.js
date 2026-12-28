/**
 * @fileoverview Customer + Loyalty + CRM routes.
 * @module modules/customers/customer.routes
 */

const express = require('express');
const router = express.Router();
const c = require('./customer.controller');
const customerService = require('./customer.service');
const { sendSuccess, sendPaginated } = require('../../utils/response');
const { authenticate } = require('../../middleware/auth.middleware');
const { hasPermission, enforceOutletScope } = require('../../middleware/rbac.middleware');
const { validate } = require('../../middleware/validate.middleware');
const { createCustomerSchema, updateCustomerSchema, addAddressSchema, redeemPointsSchema, adjustPointsSchema, createCampaignSchema, birthdayCampaignSchema } = require('./customer.validation');

/**
 * Tenant-scoped read handlers. These thread the caller's identity
 * (role + head_office_id) from req.user into the service so customer reads
 * are restricted to the caller's tenant (super_admin bypasses). Defined here
 * rather than in the controller because the controller's bare handlers do not
 * pass req.user, which is the root cause of IDOR/PII leakage (H1).
 */
async function getCustomerScoped(req, res, next) {
  try {
    sendSuccess(res, await customerService.getCustomer(req.params.id, req.user), 'Customer retrieved');
  } catch (e) { next(e); }
}

async function findByPhoneScoped(req, res, next) {
  try {
    const found = await customerService.findByPhone(req.params.phone, req.user);
    sendSuccess(res, found, found ? 'Customer found' : 'Customer not found');
  } catch (e) { next(e); }
}

async function listCustomersScoped(req, res, next) {
  try {
    const outletId = req.query.outlet_id || req.user?.outlet_id;
    const { customers, total, page, limit } = await customerService.listCustomers(outletId, req.query, req.user);
    sendPaginated(res, customers, total, page, limit, 'Customers retrieved');
  } catch (e) { next(e); }
}

async function updateCustomerScoped(req, res, next) {
  try {
    sendSuccess(res, await customerService.updateCustomer(req.params.id, req.body, req.user), 'Customer updated');
  } catch (e) { next(e); }
}

async function deleteCustomerScoped(req, res, next) {
  try {
    await customerService.deleteCustomer(req.params.id, req.user);
    sendSuccess(res, null, 'Customer deleted');
  } catch (e) { next(e); }
}

// Loyalty read/mutate must thread req.user so the service can tenant-scope the
// customer lookup — the bare controller handlers pass no caller, which is the
// same IDOR gap (H1) already fixed for the CRUD routes above.
async function getLoyaltyHistoryScoped(req, res, next) {
  try {
    const result = await customerService.getLoyaltyHistory(req.params.id, req.query, req.user);
    sendSuccess(res, {
      transactions: result.transactions,
      summary: result.summary,
      total: result.total,
      page: result.page,
      limit: result.limit,
    }, 'Loyalty history retrieved');
  } catch (e) { next(e); }
}

async function adjustPointsScoped(req, res, next) {
  try {
    const outletId = req.body.outlet_id || req.user?.outlet_id;
    const result = await customerService.adjustPoints(req.params.id, outletId, req.body.points, req.body.reason, req.user);
    sendSuccess(res, result, 'Points adjusted');
  } catch (e) { next(e); }
}

/** CRM Dashboard */
router.get('/crm/dashboard', authenticate, enforceOutletScope, hasPermission('VIEW_CUSTOMERS'), c.getCRMDashboard);

/** Birthday customers */
router.get('/crm/birthdays', authenticate, enforceOutletScope, hasPermission('VIEW_CUSTOMERS'), c.getBirthdayCustomers);

/** Send birthday campaign */
router.post('/crm/birthday-campaign', authenticate, enforceOutletScope, hasPermission('MANAGE_CAMPAIGNS'), validate(birthdayCampaignSchema), c.sendBirthdayCampaign);

/** Campaigns */
router.get('/campaigns', authenticate, enforceOutletScope, hasPermission('VIEW_CUSTOMERS'), c.getCampaigns);
router.post('/campaigns', authenticate, enforceOutletScope, hasPermission('MANAGE_CAMPAIGNS'), validate(createCampaignSchema), c.createCampaign);
router.get('/campaigns/:id', authenticate, enforceOutletScope, hasPermission('VIEW_CUSTOMERS'), c.getCampaignDetail);

/** Search by phone (POS lookup) */
router.get('/phone/:phone', authenticate, enforceOutletScope, findByPhoneScoped);

/** Loyalty programme config (must be declared BEFORE the `/:id` routes below
    so a literal 'loyalty' isn't mistaken for a customer UUID). */
router.get('/loyalty/config', authenticate, enforceOutletScope, hasPermission('VIEW_CUSTOMERS'),    c.getLoyaltyConfig);
router.put('/loyalty/config', authenticate, enforceOutletScope, hasPermission('MANAGE_CUSTOMERS'),  c.updateLoyaltyConfig);

router.post('/import', authenticate, enforceOutletScope, hasPermission('MANAGE_CUSTOMERS'), async (req, res, next) => {
  try {
    const { rowsFromBody } = require('../../utils/csv-import');
    const outletId = req.body.outlet_id || req.user?.outlet_id;
    const result = await customerService.importCustomers(rowsFromBody(req.body), req.user, outletId);
    sendSuccess(res, result, `Import complete: ${result.created} created, ${result.skipped} skipped`);
  } catch (e) { next(e); }
});

/** Customer CRUD */
router.post('/', authenticate, enforceOutletScope, hasPermission('MANAGE_CUSTOMERS'), validate(createCustomerSchema), c.createCustomer);
router.get('/', authenticate, enforceOutletScope, hasPermission('VIEW_CUSTOMERS'), listCustomersScoped);
router.get('/:id', authenticate, enforceOutletScope, hasPermission('VIEW_CUSTOMERS'), getCustomerScoped);
router.patch('/:id', authenticate, enforceOutletScope, hasPermission('MANAGE_CUSTOMERS'), validate(updateCustomerSchema), updateCustomerScoped);
router.delete('/:id', authenticate, enforceOutletScope, hasPermission('MANAGE_CUSTOMERS'), deleteCustomerScoped);

/** Addresses */
router.post('/:id/addresses', authenticate, enforceOutletScope, hasPermission('MANAGE_CUSTOMERS'), validate(addAddressSchema), c.addAddress);

/** Loyalty */
router.get('/:id/loyalty/history', authenticate, enforceOutletScope, hasPermission('VIEW_CUSTOMERS'), getLoyaltyHistoryScoped);
router.post('/:id/loyalty/redeem', authenticate, enforceOutletScope, hasPermission('MANAGE_ORDERS'), validate(redeemPointsSchema), c.redeemPoints);
router.post('/:id/loyalty/adjust', authenticate, enforceOutletScope, hasPermission('MANAGE_CUSTOMERS'), validate(adjustPointsSchema), adjustPointsScoped);

module.exports = router;
