/**
 * @fileoverview Order routes — maps endpoints to controllers with auth + validation.
 * @module modules/orders/order.routes
 */

const express = require('express');
const router = express.Router();
const orderController = require('./order.controller');
const { authenticate } = require('../../middleware/auth.middleware');
const { hasPermission, enforceOutletScope, checkLicense } = require('../../middleware/rbac.middleware');
const { validate } = require('../../middleware/validate.middleware');
const { createOrderSchema, addItemsSchema, processPaymentSchema, voidOrderSchema, cancelOrderSchema, refundOrderSchema, generateKOTSchema, updateOrderStatusSchema, generateBillSchema, transferTableSchema, mergeOrderSchema, syncOfflineOrdersSchema, applyDiscountSchema, updateNotesSchema, assignStaffSchema, assignCustomerSchema, voidItemSchema, addTipSchema, tenderSchema, splitPreviewSchema, splitExecuteSchema } = require('./order.validation');
const { auditLog } = require('../../middleware/audit.middleware');
const { sendSuccess, sendError } = require('../../utils/response');
const taxService = require('./tax.service');

/**
 * Ownership guard — verifies the requested order belongs to the requesting outlet.
 * super_admin bypasses this check (they manage all outlets).
 */
async function assertOrderOwnership(req, res, next) {
  try {
    if (req.user?.role === 'super_admin') return next();
    const outletId = req.user?.outlet_id;
    const headOfficeId = req.user?.head_office_id;
    // Fail closed (T-P0-5): a scope-less tenant session gets no bypass.
    if (!outletId && !headOfficeId) {
      return res.status(403).json({ success: false, message: 'Access denied: session has no outlet scope' });
    }

    const orderId = req.params.id || req.params.orderId || req.body?.order_id;
    if (!orderId) return next();

    const { getDbClient } = require('../../config/database');
    const prisma = getDbClient();
    const order = await prisma.order.findFirst({
      where: { id: orderId, is_deleted: false },
      select: { outlet_id: true, outlet: { select: { head_office_id: true } } },
    });
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    const inScope = req.user.role === 'owner'
      ? order.outlet_id === outletId
        || (Boolean(headOfficeId) && order.outlet?.head_office_id === headOfficeId)
      : order.outlet_id === outletId;
    // 404, not 403: a cross-tenant order id must look missing (Batch 3A).
    if (!inScope) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }
    next();
  } catch (err) {
    next(err);
  }
}

router.post('/', authenticate, enforceOutletScope, checkLicense, hasPermission('CREATE_ORDER'), validate(createOrderSchema), auditLog('order'), orderController.createOrder);
router.post('/refunds/reconcile', authenticate, enforceOutletScope, hasPermission('MANAGE_PAYMENTS'), orderController.reconcileRefunds);
router.post('/punch-kot', authenticate, enforceOutletScope, checkLicense, hasPermission('CREATE_ORDER'), validate(createOrderSchema), auditLog('order'), orderController.punchKOT);
router.get('/', authenticate, checkLicense, enforceOutletScope, hasPermission('VIEW_ORDERS'), orderController.listOrders);

/** GET /api/orders/tax-preview — preview tax breakdown for a set of items */
router.get('/tax-preview', authenticate, enforceOutletScope, async (req, res, next) => {
  try {
    // Accept items + config from query string (JSON) or request body
    let items, country_code, state, customer_state;

    if (req.body && req.body.items) {
      ({ items, country_code, state, customer_state } = req.body);
    } else if (req.query.items) {
      try {
        items = JSON.parse(req.query.items);
      } catch (_) {
        return sendError(res, 400, 'Invalid JSON in "items" query parameter');
      }
      country_code = req.query.country_code;
      state = req.query.state;
      customer_state = req.query.customer_state;
    } else {
      return sendError(res, 400, 'Missing required "items" parameter');
    }

    if (!Array.isArray(items) || items.length === 0) {
      return sendError(res, 400, '"items" must be a non-empty array');
    }

    if (!country_code) {
      return sendError(res, 400, 'Missing required "country_code" parameter (AU or IN)');
    }

    const outletConfig = {
      country_code,
      state: state || '',
      customer_state: customer_state || '',
    };

    const result = taxService.calculateOrderTax(items, outletConfig);
    const formatted = taxService.formatTaxBreakdown(result);

    // Flat aliases the POS TaxBreakdownPanel reads (tax_lines/total_tax/
    // taxable_amount/grand_total). Without them the panel showed ₹0 tax.
    const tax_lines = result.items.map((line) => ({
      gst_rate: Number(line.item?.gst_rate ?? line.item?.tax_rate ?? 0),
      taxable_amount: line.taxable_amount,
      cgst: line.cgst,
      sgst: line.sgst,
      igst: line.igst,
      cess: line.cess,
      tax: line.total_tax,
      tax_amount: line.total_tax,
    }));
    const itemsWithTax = result.items.map((line) => ({ ...line, tax_amount: line.total_tax }));

    sendSuccess(res, {
      ...result,
      items: itemsWithTax,
      tax_lines,
      cgst: result.totals.cgst,
      sgst: result.totals.sgst,
      igst: result.totals.igst,
      cess: result.totals.cess,
      total_tax: result.totals.total_tax,
      taxable_amount: result.totals.taxable,
      grand_total: Math.round((result.totals.taxable + result.totals.total_tax) * 100) / 100,
      formatted: formatted.lines,
    }, 'Tax preview calculated');
  } catch (error) {
    next(error);
  }
});

router.get('/:id', authenticate, enforceOutletScope, hasPermission('VIEW_ORDERS'), assertOrderOwnership, orderController.getOrder);
router.post('/:id/items', authenticate, enforceOutletScope, checkLicense, hasPermission('MANAGE_ORDERS'), assertOrderOwnership, validate(addItemsSchema), auditLog('order'), orderController.addItems);
router.post('/:id/kot', authenticate, enforceOutletScope, checkLicense, hasPermission('MANAGE_ORDERS'), assertOrderOwnership, validate(generateKOTSchema), auditLog('order'), orderController.generateKOT);
router.patch('/:id/status', authenticate, enforceOutletScope, checkLicense, hasPermission('MANAGE_ORDERS'), assertOrderOwnership, validate(updateOrderStatusSchema), auditLog('order'), orderController.updateStatus);
router.post('/:id/payment', authenticate, enforceOutletScope, checkLicense, hasPermission('MANAGE_PAYMENTS'), assertOrderOwnership, validate(processPaymentSchema), auditLog('payment'), orderController.processPayment);
// Split bill & multi-tender
router.get('/:id/bill-summary', authenticate, enforceOutletScope, assertOrderOwnership, orderController.getBillSummary);
router.post('/:id/split-preview', authenticate, enforceOutletScope, assertOrderOwnership, validate(splitPreviewSchema), orderController.splitPreview);
router.post('/:id/split', authenticate, enforceOutletScope, checkLicense, hasPermission('MANAGE_PAYMENTS'), assertOrderOwnership, validate(splitExecuteSchema), auditLog('payment'), orderController.executeSplit);
router.post('/:id/tender', authenticate, enforceOutletScope, checkLicense, hasPermission('MANAGE_PAYMENTS'), assertOrderOwnership, validate(tenderSchema), auditLog('payment'), orderController.recordTender);
router.post('/:id/bill', authenticate, enforceOutletScope, checkLicense, hasPermission('MANAGE_ORDERS'), assertOrderOwnership, validate(generateBillSchema), auditLog('order'), orderController.generateBill);
router.post('/:id/cancel', authenticate, enforceOutletScope, checkLicense, hasPermission('MANAGE_ORDERS'), assertOrderOwnership, validate(cancelOrderSchema), auditLog('order'), orderController.cancelOrder);
router.post('/:id/void', authenticate, enforceOutletScope, checkLicense, hasPermission('VOID_ORDER'), assertOrderOwnership, validate(voidOrderSchema), auditLog('order'), orderController.voidOrder);
router.post('/:id/refund', authenticate, enforceOutletScope, checkLicense, hasPermission('MANAGE_PAYMENTS'), assertOrderOwnership, validate(refundOrderSchema), auditLog('payment'), orderController.refundOrder);
router.post('/:id/transfer-table', authenticate, enforceOutletScope, checkLicense, hasPermission('MANAGE_ORDERS'), assertOrderOwnership, validate(transferTableSchema), auditLog('order'), orderController.transferTable);
router.post('/:id/merge', authenticate, enforceOutletScope, checkLicense, hasPermission('MANAGE_ORDERS'), assertOrderOwnership, validate(mergeOrderSchema), auditLog('order'), orderController.mergeOrder);
router.post('/:id/ebill', authenticate, enforceOutletScope, assertOrderOwnership, orderController.sendEBill);
router.post('/sync', authenticate, enforceOutletScope, checkLicense, hasPermission('CREATE_ORDER'), validate(syncOfflineOrdersSchema), auditLog('order'), orderController.syncOfflineOrders);

router.post('/:id/apply-discount', authenticate, enforceOutletScope, checkLicense, hasPermission('MANAGE_ORDERS'), assertOrderOwnership, validate(applyDiscountSchema), auditLog('order'), orderController.applyDiscount);
router.post('/:id/tip', authenticate, enforceOutletScope, checkLicense, hasPermission('MANAGE_ORDERS'), assertOrderOwnership, validate(addTipSchema), auditLog('order'), orderController.addTip);
router.patch('/:id/notes', authenticate, enforceOutletScope, checkLicense, hasPermission('MANAGE_ORDERS'), assertOrderOwnership, validate(updateNotesSchema), orderController.updateNotes);
router.patch('/:id/assign-staff', authenticate, enforceOutletScope, checkLicense, hasPermission('MANAGE_ORDERS'), assertOrderOwnership, validate(assignStaffSchema), auditLog('order'), orderController.assignStaff);
router.patch('/:id/assign-customer', authenticate, enforceOutletScope, checkLicense, hasPermission('MANAGE_ORDERS'), assertOrderOwnership, validate(assignCustomerSchema), auditLog('order'), orderController.assignCustomer);
router.post('/:id/void-item', authenticate, enforceOutletScope, checkLicense, hasPermission('VOID_ORDER'), assertOrderOwnership, validate(voidItemSchema), auditLog('order'), orderController.voidItem);

module.exports = router;
