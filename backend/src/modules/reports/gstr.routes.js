/**
 * @fileoverview GST return routes — GSTR-1 and GSTR-3B exports.
 * Mounted at /api/gst in app.js.
 * @module modules/reports/gstr.routes
 */

const express = require('express');
const router = express.Router();
const gstrController = require('./gstr.controller');
const gstExports = require('./gst-exports.controller');
const { authenticate } = require('../../middleware/auth.middleware');
const { hasPermission, enforceOutletScope } = require('../../middleware/rbac.middleware');

/** GET /api/gst/gstr1?outlet_id=&from=&to= — outward supplies (B2CS + HSN). */
router.get('/gstr1', authenticate, hasPermission('VIEW_REPORTS'), enforceOutletScope, gstrController.getGstr1);

/** GET /api/gst/gstr3b?outlet_id=&from=&to= — monthly GST summary return. */
router.get('/gstr3b', authenticate, hasPermission('VIEW_REPORTS'), enforceOutletScope, gstrController.getGstr3b);

/** GET /api/gst/gstr1/export?format=json|csv&from=&to= — GSTN-shaped GSTR-1 (CA review, not filing-ready). */
router.get('/gstr1/export', authenticate, hasPermission('VIEW_REPORTS'), enforceOutletScope, gstExports.downloadGstr1Export);

/** GET /api/gst/orders/:orderId/invoice.pdf — GST tax invoice PDF (tenant-checked per order). */
router.get('/orders/:orderId/invoice.pdf', authenticate, enforceOutletScope, hasPermission('VIEW_REPORTS'), gstExports.downloadInvoicePdf);

module.exports = router;
