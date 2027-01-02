/**
 * @fileoverview Payroll controller — HTTP handlers for pay runs (AU + IN).
 * India payroll is a calculation aid only; CA review required (the
 * disclaimer is returned by config/monthly-run responses and printed on
 * payslips/registers).
 * @module modules/payroll/payroll.controller
 */

const payroll = require('./payroll.service');
const india = require('./india-payroll.service');
const { sendSuccess, sendCreated } = require('../../utils/response');
const { NotFoundError, BadRequestError } = require('../../utils/errors');

async function list(req, res, next) {
  try {
    const outletId = req.query.outlet_id || req.user.outlet_id;
    const payRuns = await payroll.listPayRuns(outletId, req.query);
    sendSuccess(res, payRuns, 'Pay runs retrieved');
  } catch (error) { next(error); }
}

async function get(req, res, next) {
  try {
    const outletId = req.query.outlet_id || req.user.outlet_id;
    const payRun = await payroll.getPayRun(outletId, req.params.id);
    if (!payRun) throw new NotFoundError('Pay run not found');
    sendSuccess(res, payRun, 'Pay run retrieved');
  } catch (error) { next(error); }
}

async function create(req, res, next) {
  try {
    const outletId = req.body.outlet_id || req.user.outlet_id;
    const payRun = await payroll.createPayRun(outletId, { ...req.body, created_by: req.user.id });
    sendCreated(res, payRun, 'Pay run created');
  } catch (error) { next(error); }
}

async function finalise(req, res, next) {
  try {
    const outletId = req.body.outlet_id || req.user.outlet_id;
    const payRun = await payroll.finalisePayRun(outletId, req.params.id, req.user.id);
    sendSuccess(res, payRun, 'Pay run finalised');
  } catch (error) { next(error); }
}

/** GET /api/payroll/config — resolved country + India config + disclaimer. */
async function getConfig(req, res, next) {
  try {
    const outletId = req.query.outlet_id || req.user.outlet_id;
    if (!outletId) throw new BadRequestError('outlet_id is required');
    sendSuccess(res, await payroll.getPayrollConfig(outletId), 'Payroll config retrieved');
  } catch (error) { next(error); }
}

/** PUT /api/payroll/config — set country and/or India config for the outlet. */
async function saveConfig(req, res, next) {
  try {
    const outletId = req.body.outlet_id || req.user.outlet_id;
    if (!outletId) throw new BadRequestError('outlet_id is required');
    const config = await payroll.savePayrollConfig(outletId, req.body);
    sendSuccess(res, config, 'Payroll config saved');
  } catch (error) { next(error); }
}

/** POST /api/payroll/india/monthly-run — attendance-based India draft run. */
async function indiaMonthlyRun(req, res, next) {
  try {
    const outletId = req.body.outlet_id || req.user.outlet_id;
    if (!outletId) throw new BadRequestError('outlet_id is required');
    const payRun = await payroll.createIndiaMonthlyRun(outletId, {
      ...req.body, created_by: req.user.id,
    });
    sendCreated(res, payRun, 'India monthly pay run created (draft — CA review required)');
  } catch (error) { next(error); }
}

/** GET /api/payroll/pay-runs/:id/payslips/:payslipId.pdf */
async function downloadPayslipPdf(req, res, next) {
  try {
    const outletId = req.query.outlet_id || req.user.outlet_id;
    const found = await payroll.getPayslip(outletId, req.params.id, req.params.payslipId);
    if (!found) throw new NotFoundError('Payslip not found');
    const pdf = await india.renderPayslipPdf(found);
    const safe = String(found.payslip.staff_name || 'employee').replace(/[^A-Za-z0-9._-]+/g, '-');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="payslip-${safe}.pdf"`);
    res.send(pdf);
  } catch (error) { next(error); }
}

/** GET /api/payroll/pay-runs/:id/register.csv — payroll register export. */
async function downloadRegisterCsv(req, res, next) {
  try {
    const outletId = req.query.outlet_id || req.user.outlet_id;
    const payRun = await payroll.getPayRun(outletId, req.params.id);
    if (!payRun) throw new NotFoundError('Pay run not found');
    const csv = india.buildRegisterCsv(payRun, payRun.payslips || []);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="payroll-register-${req.params.id}.csv"`);
    res.send('﻿' + csv);
  } catch (error) { next(error); }
}

module.exports = {
  list, get, create, finalise,
  getConfig, saveConfig, indiaMonthlyRun,
  downloadPayslipPdf, downloadRegisterCsv,
};
