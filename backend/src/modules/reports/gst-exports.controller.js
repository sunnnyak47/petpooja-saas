/**
 * @fileoverview Download handlers for the GST invoice PDF, Excel report
 * exports and the GSTR-1 (GSTN-shaped) export. All tenant-scoped the same
 * way as reports.routes.js / gstr.controller.js: an explicit ?outlet_id must
 * belong to the caller's head office (super_admin excepted), and the invoice
 * endpoint verifies the order's outlet against the caller.
 * @module modules/reports/gst-exports.controller
 */

const { getDbClient } = require('../../config/database');
const { BadRequestError, ForbiddenError } = require('../../utils/errors');
const guestInvoices = require('./guest-invoice.service');
const { sendSuccess, sendCreated } = require('../../utils/response');
const { getInvoiceModel, renderInvoicePdf } = require('./gst-invoice.service');
const { fetchExportData, buildWorkbook } = require('./excel-export.service');
const { fetchGstr1Export, gstr1ToCsv } = require('./gstr1-export.service');

/**
 * Resolve + tenant-verify the outlet for an export. Mirrors the helper in
 * reports.routes.js (owner/super_admin bypass enforceOutletScope, so a raw
 * ?outlet_id would otherwise be a cross-tenant IDOR).
 * @param {import('express').Request} req
 * @returns {Promise<string>} outlet UUID
 */
async function resolveOutletId(req) {
  const prisma = getDbClient();
  const explicit = req.query.outlet_id;
  if (explicit) {
    if (req.user.role !== 'super_admin') {
      const owned = await prisma.outlet.findFirst({
        where: { id: explicit, head_office_id: req.user.head_office_id, is_deleted: false },
        select: { id: true },
      });
      if (!owned) throw new ForbiddenError('Access denied: that outlet is not in your account.');
    }
    return explicit;
  }
  let outletId = req.user.outlet_id;
  if (!outletId && req.user.head_office_id) {
    const first = await prisma.outlet.findFirst({
      where: { head_office_id: req.user.head_office_id, is_deleted: false },
      orderBy: { created_at: 'asc' },
      select: { id: true },
    });
    outletId = first?.id;
  }
  if (!outletId) throw new BadRequestError('No outlet found for this account. Create an outlet or pass outlet_id.');
  return outletId;
}

/** Filename-safe fragment (invoice numbers may contain slashes). */
function safeFilenamePart(value) {
  return String(value || 'invoice').replace(/[^A-Za-z0-9._-]+/g, '-');
}

/**
 * GET /api/gst/orders/:orderId/invoice.pdf — GST tax invoice PDF.
 * Permission: VIEW_REPORTS (route-level), plus per-order tenant check.
 */
async function downloadInvoicePdf(req, res, next) {
  try {
    const model = await getInvoiceModel(getDbClient(), req.params.orderId, req.user);
    const pdf = await renderInvoicePdf(model);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="invoice-${safeFilenamePart(model.invoice.number)}.pdf"`
    );
    res.send(pdf);
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/reports/export.xlsx?type=all|sales|items|payments|gst&from=&to=
 * Excel workbook download (all = 4 sheets).
 */
async function downloadExcelExport(req, res, next) {
  try {
    const prisma = getDbClient();
    const outletId = await resolveOutletId(req);
    const type = req.query.type || 'all';
    const data = await fetchExportData(
      prisma, outletId, req.query.from, req.query.to, req.query.tz
    );
    const outlet = await prisma.outlet.findUnique({
      where: { id: outletId }, select: { name: true },
    });
    const buffer = await buildWorkbook(data, {
      outletName: outlet?.name || null,
      from: data.range.from,
      to: data.range.to,
      truncated: data.truncated,
    }, type);
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="reports-${safeFilenamePart(type)}-${data.range.from}-to-${data.range.to}.xlsx"`
    );
    res.send(buffer);
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/gst/gstr1/export?format=json|csv&from=&to=
 * GSTR-1 in GSTN offline-tool JSON shape (json) or flattened CSV for CA
 * review. NOT filing-ready — see gstr1-export.service header. Warning count
 * is surfaced via X-GSTR-Warnings so clients can prompt CA review.
 */
async function downloadGstr1Export(req, res, next) {
  try {
    const outletId = await resolveOutletId(req);
    const format = (req.query.format || 'json').toLowerCase();
    if (!['json', 'csv'].includes(format)) {
      throw new BadRequestError('format must be json or csv');
    }
    const { gstn, warnings, range } = await fetchGstr1Export(
      getDbClient(), outletId, req.query.from, req.query.to, req.query.tz
    );
    res.setHeader('X-GSTR-Warnings', String(warnings.length));
    if (format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="GSTR1-CA-REVIEW-${range.from}-to-${range.to}.csv"`
      );
      // BOM for Excel compatibility, matching the existing GST CSV export.
      return res.send('﻿' + gstr1ToCsv(gstn));
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="GSTR1-CA-REVIEW-${range.from}-to-${range.to}.json"`
    );
    return res.send(JSON.stringify(gstn, null, 2));
  } catch (error) {
    return next(error);
  }
}

/**
 * POST /api/gst/orders/:orderId/split-invoices — issue one GST invoice per
 * guest from a split spec {mode, count|amounts|groups, guests?, split_key?}.
 * Idempotent for the same split; a different split after issuance is 409.
 */
async function createSplitInvoices(req, res, next) {
  try {
    const result = await guestInvoices.issueGuestInvoices(
      getDbClient(), req.params.orderId, req.body || {}, req.user
    );
    const payload = {
      invoices: result.invoices,
      reconciliation: result.reconciliation,
      already_issued: result.already_issued,
    };
    if (result.already_issued) {
      return sendSuccess(res, payload, 'Guest invoices already issued for this split');
    }
    return sendCreated(res, payload, 'Guest split invoices issued');
  } catch (error) {
    return next(error);
  }
}

/** GET /api/gst/orders/:orderId/split-invoices — issued guest invoice set. */
async function listSplitInvoices(req, res, next) {
  try {
    const includeVoided = req.query.include_voided === 'true';
    const { invoices, voided_invoices } = await guestInvoices.listGuestInvoices(
      getDbClient(), req.params.orderId, req.user, { includeVoided }
    );
    return sendSuccess(res, { invoices, voided_invoices }, 'Guest split invoices retrieved');
  } catch (error) {
    return next(error);
  }
}

/** POST /api/gst/orders/:orderId/split-invoices/void — void active set {reason}. */
async function voidSplitInvoices(req, res, next) {
  try {
    const result = await guestInvoices.voidGuestInvoices(
      getDbClient(), req.params.orderId, { reason: req.body?.reason }, req.user
    );
    return sendSuccess(res, result, result.already_voided
      ? 'Guest split invoices already voided' : 'Guest split invoices voided');
  } catch (error) {
    return next(error);
  }
}

/**
 * POST /api/gst/orders/:orderId/split-invoices/reissue — void active set
 * (reason required when the split changes) and issue a new generation.
 * Body: split spec + {reason?, split_key?}. Idempotent for same split.
 */
async function reissueSplitInvoices(req, res, next) {
  try {
    const result = await guestInvoices.reissueGuestInvoices(
      getDbClient(), req.params.orderId, req.body || {}, req.user
    );
    const payload = {
      invoices: result.invoices,
      voided: result.voided,
      reconciliation: result.reconciliation,
      already_issued: result.already_issued,
      generation: result.generation,
    };
    if (result.already_issued) {
      return sendSuccess(res, payload, 'Guest invoices already issued for this split');
    }
    return sendCreated(res, payload, 'Guest split invoices re-issued');
  } catch (error) {
    return next(error);
  }
}

/** GET /api/gst/orders/:orderId/split-invoices/:guestIndex/invoice.pdf */
async function downloadGuestInvoicePdf(req, res, next) {
  try {
    const model = await guestInvoices.getGuestInvoiceModel(
      getDbClient(), req.params.orderId, req.params.guestIndex, req.user
    );
    const pdf = await renderInvoicePdf(model);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="invoice-${safeFilenamePart(model.invoice.number)}.pdf"`
    );
    return res.send(pdf);
  } catch (error) {
    return next(error);
  }
}

module.exports = {
  resolveOutletId,
  downloadInvoicePdf,
  downloadExcelExport,
  downloadGstr1Export,
  createSplitInvoices,
  voidSplitInvoices,
  reissueSplitInvoices,
  listSplitInvoices,
  downloadGuestInvoicePdf,
};
