/**
 * @fileoverview Joi validation schemas for payroll endpoints (AU + IN).
 * @module modules/payroll/payroll.validation
 */

const Joi = require('joi');

const indiaConfigSchema = Joi.object({
  pf_employee_rate: Joi.number().min(0).max(1),
  pf_employer_rate: Joi.number().min(0).max(1),
  pf_wage_ceiling: Joi.number().min(0),
  pf_ceiling_applies: Joi.boolean(),
  pf_basic_pct: Joi.number().min(0).max(1),
  esi_employee_rate: Joi.number().min(0).max(1),
  esi_employer_rate: Joi.number().min(0).max(1),
  esi_gross_threshold: Joi.number().min(0),
  pt_state: Joi.string().max(10),
  pt_slabs: Joi.array().items(Joi.object({
    up_to: Joi.number().min(0).allow(null),
    amount: Joi.number().min(0).required(),
  })).allow(null),
  pt_february_amount: Joi.number().min(0).allow(null),
  tds_rate: Joi.number().min(0).max(1),
  working_days: Joi.number().min(1).max(31),
}).unknown(false);

const createPayRunSchema = Joi.object({
  period_start: Joi.string().required(),
  period_end: Joi.string().required(),
  pay_date: Joi.string().required(),
  country: Joi.string().valid('IN', 'AU', 'India', 'Australia').optional(),
  india_config: indiaConfigSchema.optional(),
  periodsPerYear: Joi.number().integer().min(1).max(366).default(52),
  superRate: Joi.number().min(0).max(1).default(0.12), // AU Super Guarantee from 1 Jul 2025
  lines: Joi.array()
    .items(
      Joi.object({
        staff_id: Joi.string().uuid().allow(null, ''),
        staff_name: Joi.string().max(150).allow('', null),
        // AU: period gross. IN: monthly gross (monthly_gross preferred).
        gross: Joi.number().min(0),
        monthly_gross: Joi.number().min(0),
        basic_wage: Joi.number().min(0),
        working_days: Joi.number().min(0).max(31),
        present_days: Joi.number().min(0).max(31),
        paid_leave_days: Joi.number().min(0).max(31),
        lop_days: Joi.number().min(0).max(31),
        allowances: Joi.number().min(0),
        other_deductions: Joi.number().min(0),
        pf_applicable: Joi.boolean(),
        esi_applicable: Joi.boolean(),
        pt_state: Joi.string().max(10),
        tds_rate: Joi.number().min(0).max(1),
        hours: Joi.number().min(0).default(0),
      }).or('gross', 'monthly_gross')
    )
    .min(1)
    .required(),
  outlet_id: Joi.string().uuid().optional(),
}).unknown(true);

const finalisePayRunSchema = Joi.object({
  outlet_id: Joi.string().uuid().optional(),
}).unknown(true);

const payrollConfigSchema = Joi.object({
  outlet_id: Joi.string().uuid().optional(),
  country: Joi.string().valid('IN', 'AU', 'India', 'Australia').optional(),
  india_config: indiaConfigSchema.optional(),
}).unknown(false);

const indiaMonthlyRunSchema = Joi.object({
  outlet_id: Joi.string().uuid().optional(),
  month: Joi.number().integer().min(1).max(12).required(),
  year: Joi.number().integer().min(2000).max(2100).required(),
  pay_date: Joi.string().optional(),
  india_config: indiaConfigSchema.optional(),
}).unknown(false);

module.exports = {
  createPayRunSchema,
  finalisePayRunSchema,
  payrollConfigSchema,
  indiaMonthlyRunSchema,
  indiaConfigSchema,
};
