'use strict';

const { getDbClient } = require('../../config/database');
const logger = require('../../config/logger');
const posting = require('../accounting/accounting.posting.service');
const india = require('./india-payroll.service');
const { ConflictError } = require('../../utils/errors');

const PAYROLL_COUNTRY_KEY = 'payroll_country';
const INDIA_CONFIG_KEY = 'india_payroll_config';

/**
 * Round to 2 decimal places.
 */
function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

/**
 * SIMPLIFIED AU PAYG annual tax on ANNUAL gross.
 * Resident individual marginal rates for FY2024-25 and FY2025-26 (the Stage-3
 * tax cuts effective 1 Jul 2024): 16% / 30% / 37% / 45%. No Medicare levy,
 * offsets, or HELP — clearly approximate, not for compliance lodgement.
 *
 * @param {number} annualGross
 * @returns {number} annual tax
 */
function calcPAYE(annualGross) {
  const g = Number(annualGross) || 0;
  let tax;
  if (g <= 18200) {
    tax = 0;
  } else if (g <= 45000) {
    tax = (g - 18200) * 0.16;                 // 16%
  } else if (g <= 135000) {
    tax = 4288 + (g - 45000) * 0.30;          // $4,288 + 30%
  } else if (g <= 190000) {
    tax = 31288 + (g - 135000) * 0.37;        // $31,288 + 37%
  } else {
    tax = 51638 + (g - 190000) * 0.45;        // $51,638 + 45%
  }
  return round2(tax);
}

/**
 * Compute a single payslip for a period gross.
 * Annualise periodGross by periodsPerYear to find marginal tax, then divide back.
 *
 * @param {number} gross period gross
 * @param {{periodsPerYear?:number, superRate?:number}} opts
 * @returns {{gross:number, paye:number, super_amt:number, net:number}}
 */
// Australian Super Guarantee rate: 12% from 1 July 2025 (FY2025-26).
const SUPER_GUARANTEE_RATE = 0.12;

function calcPayslip(gross, { periodsPerYear = 52, superRate = SUPER_GUARANTEE_RATE } = {}) {
  const periodGross = Number(gross) || 0;
  const periods = Number(periodsPerYear) || 52;
  const rate = Number(superRate);
  const effRate = Number.isFinite(rate) ? rate : SUPER_GUARANTEE_RATE;

  const annualGross = periodGross * periods;
  const annualTax = calcPAYE(annualGross);
  const periodTax = periods > 0 ? annualTax / periods : 0;

  const paye = round2(periodTax);
  const super_amt = round2(periodGross * effRate);
  const grossR = round2(periodGross);
  const net = round2(grossR - paye); // super is paid on top, not deducted from net

  return { gross: grossR, paye, super_amt, net };
}

/**
 * Ensure payroll-related chart accounts exist for the outlet.
 *  810 PAYG Withholding Payable (LIABILITY)
 *  811 Superannuation Payable    (LIABILITY)
 *  730 Superannuation Expense    (EXPENSE)
 */
async function ensurePayrollAccounts(outletId) {
  const prisma = getDbClient();
  const accounts = [
    { code: '810', name: 'PAYG Withholding Payable', type: 'LIABILITY' },
    { code: '811', name: 'Superannuation Payable', type: 'LIABILITY' },
    { code: '730', name: 'Superannuation Expense', type: 'EXPENSE' },
    // India payroll (Batch 3B)
    { code: '812', name: 'PF Payable', type: 'LIABILITY' },
    { code: '813', name: 'ESI Payable', type: 'LIABILITY' },
    { code: '814', name: 'Professional Tax Payable', type: 'LIABILITY' },
    { code: '815', name: 'TDS Payable', type: 'LIABILITY' },
    { code: '731', name: 'Employer PF/ESI Expense', type: 'EXPENSE' },
    { code: '816', name: 'Other Payroll Deductions Payable', type: 'LIABILITY' },
  ];

  const results = [];
  for (const acct of accounts) {
    const rec = await prisma.chartAccount.upsert({
      where: { outlet_id_code: { outlet_id: outletId, code: acct.code } },
      update: {},
      create: {
        outlet_id: outletId,
        code: acct.code,
        name: acct.name,
        type: acct.type,
      },
    });
    results.push(rec);
  }
  return results;
}

/**
 * Loads outlet payroll settings: resolved country + India config.
 * Setting `payroll_country` overrides outlet.country; India config lives
 * in outlet_settings `india_payroll_config` (JSON). Calculation aid only
 * — see india-payroll.service DISCLAIMER.
 */
async function getPayrollConfig(outletId) {
  const prisma = getDbClient();
  const outlet = prisma.outlet?.findFirst
    ? await prisma.outlet.findFirst({ where: { id: outletId, is_deleted: false } })
    : null;
  let countrySetting = null;
  let indiaConfig = {};
  if (prisma.outletSetting?.findMany) {
    const rows = await prisma.outletSetting.findMany({
      where: {
        outlet_id: outletId, is_deleted: false,
        setting_key: { in: [PAYROLL_COUNTRY_KEY, INDIA_CONFIG_KEY] },
      },
    });
    for (const row of rows || []) {
      if (row.setting_key === PAYROLL_COUNTRY_KEY) countrySetting = row.setting_value;
      if (row.setting_key === INDIA_CONFIG_KEY) {
        try { indiaConfig = JSON.parse(row.setting_value) || {}; } catch { indiaConfig = {}; }
      }
    }
  }
  // Default PT state from the outlet's state name when not configured.
  const stateCodeByName = {
    maharashtra: 'MH', karnataka: 'KA', 'west bengal': 'WB', punjab: 'PB',
  };
  const outletPtState = stateCodeByName[String(outlet?.state || '').trim().toLowerCase()];
  return {
    country: india.resolvePayrollCountry(outlet, countrySetting),
    outlet_country: outlet?.country || null,
    india_config: india.resolveIndiaConfig(
      outletPtState ? { pt_state: outletPtState } : null,
      indiaConfig
    ),
    disclaimer: india.DISCLAIMER,
  };
}

/** Persists payroll country + India config to outlet_settings. */
async function savePayrollConfig(outletId, { country, india_config } = {}) {
  const prisma = getDbClient();
  const upsert = async (key, value, dataType) => {
    await prisma.outletSetting.upsert({
      where: { outlet_id_setting_key: { outlet_id: outletId, setting_key: key } },
      update: { setting_value: value, data_type: dataType, is_deleted: false },
      create: {
        outlet_id: outletId, setting_key: key, setting_value: value, data_type: dataType,
      },
    });
  };
  if (country) {
    const normalised = india.resolvePayrollCountry(null, country);
    await upsert(PAYROLL_COUNTRY_KEY, normalised, 'string');
  }
  if (india_config && typeof india_config === 'object') {
    const current = await getPayrollConfig(outletId);
    const merged = india.resolveIndiaConfig(current.india_config, india_config);
    await upsert(INDIA_CONFIG_KEY, JSON.stringify(merged), 'json');
  }
  return getPayrollConfig(outletId);
}

/**
 * Create a draft pay run with payslips.
 *
 * Country: explicit `country` ('IN'|'AU') wins; otherwise resolved from
 * outlet settings/country (legacy AU default). AU lines keep the exact
 * pre-Batch-3B behaviour. IN lines run PF/ESI/PT/TDS (india-payroll
 * service) and persist the full breakdown + config snapshot.
 *
 * @param {string} outletId
 * @param {object} params
 * @param {Date|string} params.period_start
 * @param {Date|string} params.period_end
 * @param {Date|string} params.pay_date
 * @param {string} [params.country] 'IN' | 'AU'
 * @param {object} [params.india_config] per-run config overrides (IN)
 * @param {number} [params.periodsPerYear] (AU)
 * @param {number} [params.superRate] (AU)
 * @param {Array<object>} params.lines
 * @param {string} params.created_by
 */
async function createPayRun(
  outletId,
  {
    period_start,
    period_end,
    pay_date,
    country,
    india_config,
    periodsPerYear = 52,
    superRate = SUPER_GUARANTEE_RATE,
    lines = [],
    created_by,
  } = {}
) {
  const prisma = getDbClient();

  if (!Array.isArray(lines) || lines.length === 0) {
    throw new Error('createPayRun: at least one employee line is required');
  }

  const resolved = await getPayrollConfig(outletId);
  const payCountry = country
    ? india.resolvePayrollCountry(null, country)
    : resolved.country;

  // Duplicate-period guard: a second run for the same outlet/country/period
  // risks double finalise + double journal. Delete/void the old draft first.
  if (period_start && period_end && prisma.payRun?.findFirst) {
    const existingRun = await prisma.payRun.findFirst({
      where: {
        outlet_id: outletId, country: payCountry, is_deleted: false,
        period_start: new Date(period_start), period_end: new Date(period_end),
      },
      select: { id: true, status: true },
    });
    if (existingRun) {
      throw new ConflictError(
        `A ${payCountry} pay run already exists for this period (${existingRun.status}, id ${existingRun.id}). Delete it before creating another.`
      );
    }
  }

  if (payCountry === 'IN') {
    const config = india.resolveIndiaConfig(resolved.india_config, india_config);
    const month = period_start ? new Date(period_start).getUTCMonth() + 1 : null;
    const slips = lines.map((ln) => ({
      line: ln,
      calc: india.calcIndiaPayslip(ln, config, { month }),
    }));
    const totals = india.summariseIndiaPayslips(slips.map((s) => s.calc));

    const payRun = await prisma.payRun.create({
      data: {
        outlet_id: outletId,
        period_start: period_start ? new Date(period_start) : null,
        period_end: period_end ? new Date(period_end) : null,
        pay_date: pay_date ? new Date(pay_date) : null,
        status: 'draft',
        country: 'IN',
        config_snapshot: config,
        gross_total: totals.gross_total,
        // Legacy columns: paye_total carries TDS, super_total employer PF+ESI
        // so existing list/report queries keep footing; full split below.
        paye_total: totals.tds_total,
        super_total: round2(totals.pf_employer_total + totals.esi_employer_total),
        net_total: totals.net_total,
        pf_employee_total: totals.pf_employee_total,
        pf_employer_total: totals.pf_employer_total,
        esi_employee_total: totals.esi_employee_total,
        esi_employer_total: totals.esi_employer_total,
        professional_tax_total: totals.professional_tax_total,
        tds_total: totals.tds_total,
        deductions_total: totals.deductions_total,
        employer_cost_total: totals.employer_cost_total,
        created_by,
        payslips: {
          create: slips.map(({ line: ln, calc }) => ({
            outlet_id: outletId,
            staff_id: ln.staff_id || null,
            staff_name: ln.staff_name || null,
            country: 'IN',
            gross: calc.gross,
            paye: calc.tds,
            super_amt: round2(calc.pf_employer + calc.esi_employer),
            net: calc.net,
            hours: ln.hours != null ? Number(ln.hours) : 0,
            breakdown: calc,
          })),
        },
      },
      include: { payslips: true },
    });
    logger.info(
      `payroll: created draft IN pay run ${payRun.id} for outlet ${outletId} (${slips.length} payslips, net ${totals.net_total})`
    );
    return { ...payRun, disclaimer: india.DISCLAIMER };
  }

  // The request schema still defaults superRate to the prior-year 0.115; the UI
  // has no super-rate field, so that legacy default is what arrives here. Promote
  // it to the current Super Guarantee rate (12% from 1 July 2025).
  if (Number(superRate) === 0.115) {
    superRate = SUPER_GUARANTEE_RATE;
  }

  let grossTotal = 0;
  let payeTotal = 0;
  let superTotal = 0;
  let netTotal = 0;

  const payslipData = lines.map((ln) => {
    const slip = calcPayslip(ln.gross, { periodsPerYear, superRate });
    grossTotal += slip.gross;
    payeTotal += slip.paye;
    superTotal += slip.super_amt;
    netTotal += slip.net;
    return {
      outlet_id: outletId,
      staff_id: ln.staff_id,
      staff_name: ln.staff_name,
      gross: slip.gross,
      paye: slip.paye,
      super_amt: slip.super_amt,
      net: slip.net,
      hours: ln.hours != null ? Number(ln.hours) : 0,
    };
  });

  grossTotal = round2(grossTotal);
  payeTotal = round2(payeTotal);
  superTotal = round2(superTotal);
  netTotal = round2(netTotal);

  const payRun = await prisma.payRun.create({
    data: {
      outlet_id: outletId,
      period_start: period_start ? new Date(period_start) : null,
      period_end: period_end ? new Date(period_end) : null,
      pay_date: pay_date ? new Date(pay_date) : null,
      status: 'draft',
      country: 'AU',
      gross_total: grossTotal,
      paye_total: payeTotal,
      super_total: superTotal,
      net_total: netTotal,
      created_by,
      payslips: {
        create: payslipData.map((p) => ({
          outlet_id: p.outlet_id,
          staff_id: p.staff_id,
          staff_name: p.staff_name,
          country: 'AU',
          gross: p.gross,
          paye: p.paye,
          super_amt: p.super_amt,
          net: p.net,
          hours: p.hours,
        })),
      },
    },
    include: { payslips: true },
  });

  logger.info(
    `payroll: created draft pay run ${payRun.id} for outlet ${outletId} (${payslipData.length} payslips, net ${netTotal})`
  );

  return payRun;
}

/**
 * India monthly run from attendance: staff profiles with monthly_salary +
 * distinct attendance days in the month -> draft IN pay run. Staff with
 * no salary on profile are reported in `skipped`, never silently paid 0.
 * Calculation aid only — CA review required (see disclaimer).
 */
async function createIndiaMonthlyRun(outletId, { month, year, pay_date, india_config, created_by } = {}) {
  const prisma = getDbClient();
  const m = Number(month);
  const y = Number(year);
  if (!Number.isInteger(m) || m < 1 || m > 12 || !Number.isInteger(y)) {
    throw new Error('createIndiaMonthlyRun: month (1-12) and year are required');
  }
  const { getDateRange, safeTz } = require('../reports/report-helpers');
  let outletTz = safeTz(null);
  try {
    const outlet = await prisma.outlet.findUnique({ where: { id: outletId }, select: { timezone: true } });
    outletTz = safeTz(outlet?.timezone);
  } catch (_) {}
  const firstKey = `${y}-${String(m).padStart(2,'0')}-01`;
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const lastKey = `${y}-${String(m).padStart(2,'0')}-${String(lastDay).padStart(2,'0')}`;
  const range = getDateRange(firstKey, lastKey, outletTz);
  const periodStart = range.start;
  const periodEnd = new Date(range.end.getTime() - 1);
  const resolved = await getPayrollConfig(outletId);
  const config = india.resolveIndiaConfig(resolved.india_config, india_config);

  const profiles = await prisma.staffProfile.findMany({
    where: { outlet_id: outletId, is_deleted: false },
    include: { user: { select: { full_name: true } } },
  });
  const logs = await prisma.attendanceLog.findMany({
    where: {
      outlet_id: outletId, is_deleted: false,
      clock_in: { gte: range.start, lt: range.end },
    },
    select: { user_id: true, clock_in: true },
  });
  const { lines, skipped } = india.buildMonthlyLines(profiles, logs, config, outletTz);
  if (!lines.length) {
    throw new Error('No staff with monthly_salary on profile for this outlet — nothing to run');
  }
  const payRun = await createPayRun(outletId, {
    period_start: periodStart,
    period_end: periodEnd,
    pay_date: pay_date || periodEnd,
    country: 'IN',
    india_config: config,
    lines,
    created_by,
  });
  return { ...payRun, skipped };
}

/** One payslip + its pay run + outlet, outlet-scoped (for PDF download). */
async function getPayslip(outletId, payRunId, payslipId) {
  const prisma = getDbClient();
  const payRun = await getPayRun(outletId, payRunId);
  if (!payRun) return null;
  const payslip = (payRun.payslips || []).find((p) => p.id === payslipId);
  if (!payslip) return null;
  const outlet = prisma.outlet?.findFirst
    ? await prisma.outlet.findFirst({ where: { id: outletId, is_deleted: false } })
    : null;
  return { outlet, payRun, payslip };
}

/**
 * List recent pay runs for an outlet, with payslip counts, newest period first.
 */
async function listPayRuns(outletId, query = {}) {
  const prisma = getDbClient();
  const where = { outlet_id: outletId, is_deleted: false };
  if (query.status) where.status = query.status;
  if (query.country) where.country = String(query.country).toUpperCase();
  if (query.month && query.year) {
    const y = Number(query.year); const m = Number(query.month);
    where.period_start = { gte: new Date(Date.UTC(y, m - 1, 1)), lt: new Date(Date.UTC(y, m, 1)) };
  }
  const orderBy = query.sort === 'oldest' ? { period_start: 'asc' }
    : query.sort === 'net_desc' ? { net_total: 'desc' } : { period_start: 'desc' };
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || 100, 1), 500);
  const page = Math.max(parseInt(query.page, 10) || 1, 1);
  return prisma.payRun.findMany({
    where, orderBy, skip: (page - 1) * limit, take: limit,
    include: { _count: { select: { payslips: true } } },
  });
}

/**
 * Get a single pay run with its payslips.
 */
async function getPayRun(outletId, id) {
  const prisma = getDbClient();
  return prisma.payRun.findFirst({
    where: { id, outlet_id: outletId, is_deleted: false },
    include: { payslips: true },
  });
}

/**
 * Finalise a pay run: mark finalised, ensure accounts, post a single balanced journal.
 *
 * Journal (entry_date = pay_date):
 *   Dr 400 Wages            gross_total
 *   Dr 730 Super Expense    super_total
 *   Cr 810 PAYG Payable     paye_total
 *   Cr 091 Bank/Net Pay     (gross_total - paye_total)   [net]
 *   Cr 811 Super Payable    super_total
 * debits  = gross + super
 * credits = paye + net + super = gross + super  → balanced
 */
async function finalisePayRun(outletId, id, createdBy) {
  const prisma = getDbClient();

  const payRun = await prisma.payRun.findFirst({
    where: { id, outlet_id: outletId, is_deleted: false },
    include: { payslips: true },
  });
  if (!payRun) {
    throw new Error(`finalisePayRun: pay run ${id} not found for outlet ${outletId}`);
  }

  if (payRun.status === 'finalised') {
    logger.info(`payroll: pay run ${id} already finalised, skipping posting`);
    return payRun;
  }

  await ensurePayrollAccounts(outletId);

  if (payRun.country === 'IN') {
    // Journal: Dr Wages gross + Dr Employer PF/ESI expense;
    // Cr PF/ESI/PT/TDS payables (employee+employer where applicable),
    // Cr other deductions via wages payable net, Cr Bank net pay.
    // Balanced because net = gross - all employee deductions.
    const gross = round2(Number(payRun.gross_total) || 0);
    const pfPayable = round2((Number(payRun.pf_employee_total) || 0) + (Number(payRun.pf_employer_total) || 0));
    const esiPayable = round2((Number(payRun.esi_employee_total) || 0) + (Number(payRun.esi_employer_total) || 0));
    const employerExpense = round2((Number(payRun.pf_employer_total) || 0) + (Number(payRun.esi_employer_total) || 0));
    const pt = round2(Number(payRun.professional_tax_total) || 0);
    const tds = round2(Number(payRun.tds_total) || 0);
    const net = round2(Number(payRun.net_total) || 0);
    const otherDeductions = round2(
      gross - net
      - (Number(payRun.pf_employee_total) || 0)
      - (Number(payRun.esi_employee_total) || 0) - pt - tds
    );
    const inLines = [
      { account_code: '400', debit: gross, credit: 0, description: 'Wages' },
      { account_code: '731', debit: employerExpense, credit: 0, description: 'Employer PF/ESI expense' },
      { account_code: '812', debit: 0, credit: pfPayable, description: 'PF payable (employee + employer)' },
      { account_code: '813', debit: 0, credit: esiPayable, description: 'ESI payable (employee + employer)' },
      { account_code: '814', debit: 0, credit: pt, description: 'Professional tax payable' },
      { account_code: '815', debit: 0, credit: tds, description: 'TDS payable' },
      { account_code: '816', debit: 0, credit: Math.max(otherDeductions, 0), description: 'Other payroll deductions payable' },
      { account_code: '091', debit: 0, credit: net, description: 'Net wages paid' },
    ].filter((l) => l.debit > 0 || l.credit > 0);
    await posting.postJournal(outletId, {
      entry_date: payRun.pay_date,
      source: 'payroll',
      source_id: id,
      reference: 'Pay run (India)',
      memo: `India payroll for period ${payRun.period_start || ''} - ${payRun.period_end || ''}. ${india.DISCLAIMER}`,
      created_by: createdBy,
      lines: inLines,
    });
    const updatedIn = await prisma.payRun.update({
      where: { id },
      data: { status: 'finalised' },
      include: { payslips: true },
    });
    logger.info(`payroll: finalised IN pay run ${id} for outlet ${outletId} and posted journal`);
    return updatedIn;
  }

  const grossTotal = Number(payRun.gross_total) || 0;
  const payeTotal = Number(payRun.paye_total) || 0;
  const superTotal = Number(payRun.super_total) || 0;
  const netAmount = round2(grossTotal - payeTotal);

  const lines = [
    { account_code: '400', debit: round2(grossTotal), credit: 0, description: 'Wages' },
    { account_code: '730', debit: round2(superTotal), credit: 0, description: 'Superannuation expense' },
    { account_code: '810', debit: 0, credit: round2(payeTotal), description: 'PAYG withholding payable' },
    { account_code: '091', debit: 0, credit: netAmount, description: 'Net wages paid' },
    { account_code: '811', debit: 0, credit: round2(superTotal), description: 'Superannuation payable' },
  ];

  await posting.postJournal(outletId, {
    entry_date: payRun.pay_date,
    source: 'payroll',
    source_id: id,
    reference: 'Pay run',
    memo: `Payroll for period ${payRun.period_start || ''} - ${payRun.period_end || ''}`,
    created_by: createdBy,
    lines,
  });

  const updated = await prisma.payRun.update({
    where: { id },
    data: { status: 'finalised' },
    include: { payslips: true },
  });

  logger.info(`payroll: finalised pay run ${id} for outlet ${outletId} and posted journal`);

  return updated;
}

/**
 * Build an STP-style export payload.
 * EXPORT ONLY — this is NOT lodged with the ATO.
 */
function buildSTPExport(payRun, payslips) {
  const slips = Array.isArray(payslips) ? payslips : payRun && payRun.payslips ? payRun.payslips : [];

  const employees = slips.map((p) => ({
    name: p.staff_name,
    gross: round2(Number(p.gross) || 0),
    paye: round2(Number(p.paye) || 0),
    super: round2(Number(p.super_amt) || 0),
  }));

  const totals = employees.reduce(
    (acc, e) => {
      acc.gross = round2(acc.gross + e.gross);
      acc.paye = round2(acc.paye + e.paye);
      acc.super = round2(acc.super + e.super);
      acc.net = round2(acc.net + round2(e.gross - e.paye));
      return acc;
    },
    { gross: 0, paye: 0, super: 0, net: 0 }
  );

  return {
    _note: 'STP-style export only — NOT lodged with the ATO',
    payer: {
      outlet_id: payRun ? payRun.outlet_id : null,
    },
    period: {
      period_start: payRun ? payRun.period_start : null,
      period_end: payRun ? payRun.period_end : null,
      pay_date: payRun ? payRun.pay_date : null,
    },
    employees,
    totals,
  };
}

module.exports = {
  calcPAYE,
  calcPayslip,
  ensurePayrollAccounts,
  getPayrollConfig,
  savePayrollConfig,
  createPayRun,
  createIndiaMonthlyRun,
  listPayRuns,
  getPayRun,
  getPayslip,
  finalisePayRun,
  buildSTPExport,
};
