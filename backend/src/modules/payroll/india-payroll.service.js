/**
 * @fileoverview India payroll basics (Batch 3B) — PF / ESI / Professional
 * Tax / flat-% TDS, monthly run from attendance, payslip PDF, register CSV.
 *
 * CALCULATION AID ONLY — CA REVIEW REQUIRED. Every rate/threshold/slab is
 * configurable (outlet_settings key `india_payroll_config`, per-run
 * overrides, per-employee flags); the defaults below are starting points,
 * not compliance advice. Deliberately NOT modelled (CA must handle):
 * EPS/EDLI/admin split of employer PF, ESI contribution-period lock-in,
 * PF wage definition disputes (allowances in/out), TDS slabs/exemptions
 * (flat % only), PT registration/returns, statutory rounding to the
 * nearest rupee, arrears, and challan filing.
 *
 * AU payroll (payroll.service calcPayslip/createPayRun AU path) is
 * untouched; country is resolved per outlet (see resolvePayrollCountry).
 *
 * @module modules/payroll/india-payroll.service
 */

const { BadRequestError } = require('../../utils/errors');

const DISCLAIMER = 'Calculation aid only — rates/slabs are configurable defaults. '
  + 'Have your CA verify PF/ESI/PT/TDS applicability and amounts before paying or filing.';

function round2(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.round((v + Number.EPSILON) * 100) / 100;
}

/**
 * Professional-tax slab seeds. `up_to: null` = no upper bound. These are
 * EXAMPLE seeds for CA verification — PT is state law and changes; states
 * not listed (and 'NONE'/'PB') deduct 0 until configured.
 */
const PT_SLAB_SEEDS = {
  NONE: [],
  PB: [], // Punjab levies no professional tax on salaries (seed — CA verify)
  MH: [ // Maharashtra (Feb top slab is higher — see pt_february_amount)
    { up_to: 7500, amount: 0 },
    { up_to: 10000, amount: 175 },
    { up_to: null, amount: 200 },
  ],
  KA: [ // Karnataka (seed — CA verify current threshold)
    { up_to: 15000, amount: 0 },
    { up_to: null, amount: 200 },
  ],
  WB: [ // West Bengal (seed — CA verify)
    { up_to: 10000, amount: 0 },
    { up_to: 15000, amount: 110 },
    { up_to: 25000, amount: 130 },
    { up_to: 40000, amount: 150 },
    { up_to: null, amount: 200 },
  ],
};

const DEFAULT_INDIA_CONFIG = {
  pf_employee_rate: 0.12,
  pf_employer_rate: 0.12,
  pf_wage_ceiling: 15000, // statutory wage ceiling (configurable; 0 = no ceiling)
  pf_ceiling_applies: true, // false = PF on full PF wage
  pf_basic_pct: 0.5, // PF wage = basic; basic defaults to 50% of gross
  esi_employee_rate: 0.0075,
  esi_employer_rate: 0.0325,
  esi_gross_threshold: 21000, // ESI applies when monthly gross <= threshold
  pt_state: 'NONE',
  pt_slabs: null, // null = use PT_SLAB_SEEDS[pt_state]; array overrides
  pt_february_amount: null, // MH Feb top-slab amount (e.g. 300) when set
  tds_rate: 0, // flat % of earned gross (0 = no TDS deduction)
  working_days: 26, // default paid-days denominator for attendance runs
};

/** Merges config layers over defaults, ignoring null/undefined values. */
function resolveIndiaConfig(...layers) {
  const config = { ...DEFAULT_INDIA_CONFIG };
  for (const layer of layers) {
    if (!layer || typeof layer !== 'object') continue;
    for (const [key, value] of Object.entries(layer)) {
      if (value !== null && value !== undefined && key in DEFAULT_INDIA_CONFIG) {
        config[key] = value;
      }
    }
  }
  return config;
}

/**
 * Professional tax for a monthly gross under a slab table.
 * @param {number} gross - earned monthly gross
 * @param {Array<{up_to:number|null, amount:number}>} slabs
 * @param {object} [opts] - {month (1-12), februaryAmount}
 * @returns {number}
 */
function calcProfessionalTax(gross, slabs, { month = null, februaryAmount = null } = {}) {
  if (!Array.isArray(slabs) || slabs.length === 0) return 0;
  const g = round2(gross);
  for (let i = 0; i < slabs.length; i += 1) {
    const slab = slabs[i];
    if (slab.up_to === null || slab.up_to === undefined || g <= Number(slab.up_to)) {
      let amount = Number(slab.amount) || 0;
      const isTopSlab = i === slabs.length - 1;
      if (isTopSlab && month === 2 && februaryAmount !== null && februaryAmount !== undefined) {
        amount = Number(februaryAmount) || 0;
      }
      return round2(Math.min(amount, g)); // never deduct more than earned
    }
  }
  return 0;
}

/**
 * One employee's India payslip calculation. Pure.
 *
 * Attendance: when working_days + present_days (or lop_days) are given,
 * earned gross pro-rates by paid days (present + paid leave, capped at
 * working days; LOP = working - paid). Without attendance fields the full
 * monthly gross is earned.
 *
 * @param {object} line - {monthly_gross|gross, basic_wage?, working_days?,
 *   present_days?, paid_leave_days?, lop_days?, allowances?,
 *   other_deductions?, pf_applicable?, esi_applicable?, pt_state?,
 *   tds_rate?}
 * @param {object} config - resolved India config
 * @param {object} [opts] - {month}
 * @returns {object} breakdown (all amounts 2dp)
 */
function calcIndiaPayslip(line = {}, config = DEFAULT_INDIA_CONFIG, { month = null } = {}) {
  const cfg = resolveIndiaConfig(config);
  const monthlyGross = round2(line.monthly_gross ?? line.gross ?? 0);
  if (!(monthlyGross >= 0)) throw new BadRequestError('monthly_gross cannot be negative');

  const workingDays = line.working_days != null ? Number(line.working_days) : null;
  let paidDays = null;
  let lopDays = 0;
  if (workingDays !== null) {
    if (!(workingDays > 0)) throw new BadRequestError('working_days must be positive');
    const present = line.present_days != null ? Number(line.present_days) : null;
    const paidLeave = Number(line.paid_leave_days) || 0;
    if (line.lop_days != null) {
      lopDays = Math.max(0, Math.min(Number(line.lop_days) || 0, workingDays));
      paidDays = workingDays - lopDays;
    } else if (present !== null) {
      paidDays = Math.max(0, Math.min(present + paidLeave, workingDays));
      lopDays = round2(workingDays - paidDays);
    } else {
      paidDays = workingDays;
    }
  }
  const earnedGross = paidDays !== null && workingDays
    ? round2((monthlyGross * paidDays) / workingDays)
    : monthlyGross;
  const allowances = round2(line.allowances || 0);
  const gross = round2(earnedGross + allowances);

  // PF wage: explicit basic (pro-rated with attendance) else basic_pct of
  // earned gross; ceiling caps the wage PF is charged on.
  const basicMonthly = line.basic_wage != null
    ? round2(line.basic_wage)
    : round2(monthlyGross * Number(cfg.pf_basic_pct));
  const basicEarned = paidDays !== null && workingDays
    ? round2((basicMonthly * paidDays) / workingDays)
    : basicMonthly;
  const pfApplicable = line.pf_applicable !== false;
  const pfWage = !pfApplicable ? 0
    : (cfg.pf_ceiling_applies && Number(cfg.pf_wage_ceiling) > 0
      ? Math.min(basicEarned, Number(cfg.pf_wage_ceiling))
      : basicEarned);
  const pfEmployee = round2(pfWage * Number(cfg.pf_employee_rate));
  const pfEmployer = round2(pfWage * Number(cfg.pf_employer_rate));

  // ESI applicability is judged on the full monthly gross (before LOP
  // pro-rating); contribution is on earned gross. Exactly at the
  // threshold = covered; one paisa above = not covered.
  const esiApplicable = line.esi_applicable !== false
    && monthlyGross <= Number(cfg.esi_gross_threshold)
    && monthlyGross > 0;
  const esiEmployee = esiApplicable ? round2(gross * Number(cfg.esi_employee_rate)) : 0;
  const esiEmployer = esiApplicable ? round2(gross * Number(cfg.esi_employer_rate)) : 0;

  const ptState = String(line.pt_state || cfg.pt_state || 'NONE').toUpperCase();
  const ptSlabs = Array.isArray(cfg.pt_slabs) ? cfg.pt_slabs : (PT_SLAB_SEEDS[ptState] || []);
  const professionalTax = calcProfessionalTax(gross, ptSlabs, {
    month, februaryAmount: cfg.pt_february_amount,
  });

  const tdsRate = line.tds_rate != null ? Number(line.tds_rate) : Number(cfg.tds_rate);
  const tds = round2(gross * (Number.isFinite(tdsRate) ? tdsRate : 0));
  const otherDeductions = round2(line.other_deductions || 0);

  if (otherDeductions < 0) throw new BadRequestError('other_deductions cannot be negative');
  const totalDeductions = round2(pfEmployee + esiEmployee + professionalTax + tds + otherDeductions);
  const net = round2(gross - totalDeductions);
  if (net < 0) {
    throw new BadRequestError(`Deductions (${totalDeductions}) exceed earned gross (${gross}); net pay cannot be negative`);
  }
  const employerCost = round2(gross + pfEmployer + esiEmployer);

  return {
    monthly_gross: monthlyGross,
    working_days: workingDays,
    present_days: line.present_days != null ? Number(line.present_days) : null,
    paid_days: paidDays,
    lop_days: lopDays,
    basic_wage: basicEarned,
    allowances,
    gross,
    pf_wage: round2(pfWage),
    pf_employee: pfEmployee,
    pf_employer: pfEmployer,
    esi_applicable: esiApplicable,
    esi_employee: esiEmployee,
    esi_employer: esiEmployer,
    pt_state: ptState,
    professional_tax: professionalTax,
    tds_rate: tdsRate,
    tds,
    other_deductions: otherDeductions,
    total_deductions: totalDeductions,
    net,
    employer_cost: employerCost,
  };
}

/** Totals for a set of calculated India payslips. Pure. */
function summariseIndiaPayslips(slips) {
  const sum = (key) => round2(slips.reduce((s, p) => s + (Number(p[key]) || 0), 0));
  return {
    gross_total: sum('gross'),
    pf_employee_total: sum('pf_employee'),
    pf_employer_total: sum('pf_employer'),
    esi_employee_total: sum('esi_employee'),
    esi_employer_total: sum('esi_employer'),
    professional_tax_total: sum('professional_tax'),
    tds_total: sum('tds'),
    other_deductions_total: sum('other_deductions'),
    deductions_total: sum('total_deductions'),
    net_total: sum('net'),
    employer_cost_total: sum('employer_cost'),
  };
}

/**
 * Payroll country for an outlet: explicit setting wins, then outlet
 * country, else AU (legacy behaviour for outlets that never configured).
 * @returns {'IN'|'AU'}
 */
function resolvePayrollCountry(outlet, settingValue) {
  const raw = String(settingValue || outlet?.country || '').trim().toLowerCase();
  if (['in', 'india', 'ind'].includes(raw)) return 'IN';
  if (['au', 'australia', 'aus'].includes(raw)) return 'AU';
  return 'AU';
}

/** Distinct attendance days (outlet-local date of clock_in) per user. */
function presentDaysByUser(logs, tz = 'Asia/Kolkata') {
  const { dayKeyInTz, safeTz } = require('../reports/report-helpers');
  const zone = safeTz(tz);
  const byUser = new Map();
  for (const log of logs || []) {
    const day = dayKeyInTz(log.clock_in, zone);
    if (!day) continue;
    if (!byUser.has(log.user_id)) byUser.set(log.user_id, new Set());
    byUser.get(log.user_id).add(day);
  }
  const out = new Map();
  for (const [userId, days] of byUser) out.set(userId, days.size);
  return out;
}

/**
 * Builds manual-run lines from staff profiles + attendance logs for a
 * month. Profiles without a monthly salary are skipped (reported).
 * Pure given its inputs.
 */
function buildMonthlyLines(profiles, logs, config, tz) {
  const cfg = resolveIndiaConfig(config);
  const present = presentDaysByUser(logs, tz);
  const lines = [];
  const skipped = [];
  for (const profile of profiles || []) {
    const monthly = Number(profile.monthly_salary) || 0;
    if (!(monthly > 0)) {
      skipped.push({ staff_id: profile.user_id, reason: 'no monthly_salary on staff profile' });
      continue;
    }
    lines.push({
      staff_id: profile.user_id,
      staff_name: profile.user?.full_name || profile.employee_code || 'Staff',
      monthly_gross: monthly,
      working_days: Number(cfg.working_days) || 26,
      present_days: present.get(profile.user_id) || 0,
    });
  }
  return { lines, skipped };
}

/** Payroll register CSV (one row per payslip + totals). Pure. */
function buildRegisterCsv(payRun, payslips) {
  const { toCsv } = require('../reports/gst-common');
  const header = [
    'Staff', 'Monthly Gross', 'Working Days', 'Present Days', 'LOP Days',
    'Earned Gross', 'Basic Wage', 'PF Wage', 'PF Employee', 'PF Employer',
    'ESI Employee', 'ESI Employer', 'Professional Tax', 'TDS',
    'Other Deductions', 'Total Deductions', 'Net Pay', 'Employer Cost',
  ];
  const rows = [header];
  for (const p of payslips || []) {
    const b = p.breakdown || {};
    rows.push([
      p.staff_name || '', b.monthly_gross ?? '', b.working_days ?? '',
      b.present_days ?? '', b.lop_days ?? '', Number(p.gross) || 0,
      b.basic_wage ?? '', b.pf_wage ?? '', b.pf_employee ?? '',
      b.pf_employer ?? '', b.esi_employee ?? '', b.esi_employer ?? '',
      b.professional_tax ?? '', b.tds ?? '', b.other_deductions ?? '',
      b.total_deductions ?? '', Number(p.net) || 0, b.employer_cost ?? '',
    ]);
  }
  const t = summariseIndiaPayslips((payslips || []).map((p) => ({
    ...(p.breakdown || {}), gross: Number(p.gross) || 0, net: Number(p.net) || 0,
  })));
  rows.push([
    'TOTAL', '', '', '', '', t.gross_total, '', '', t.pf_employee_total,
    t.pf_employer_total, t.esi_employee_total, t.esi_employer_total,
    t.professional_tax_total, t.tds_total, t.other_deductions_total,
    t.deductions_total, t.net_total, t.employer_cost_total,
  ]);
  rows.push([]);
  rows.push([`Payroll register — period ${payRun?.period_start || ''} to ${payRun?.period_end || ''}. ${DISCLAIMER}`]);
  return toCsv(rows);
}

/**
 * Payslip PDF (pdfkit, A4). Works for IN payslips (full breakdown) and AU
 * payslips (gross/PAYG/super/net) so the download button is uniform.
 * @returns {Promise<Buffer>}
 */
function renderPayslipPdf({ outlet, payRun, payslip }) {
  const PDFDocument = require('pdfkit');
  const { formatIndianNumber, amountInWordsIndian } = require('../reports/gst-common');
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4', margin: 40,
      info: { Title: `Payslip ${payslip.staff_name || ''}`, Author: outlet?.name || 'MSRM' },
    });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const left = 40; const right = 555; const width = right - left;
    const isIndia = (payRun?.country || payslip.country) === 'IN';
    const money = (n) => (isIndia ? formatIndianNumber(n) : Number(n || 0).toFixed(2));
    const fmtDate = (d) => (d ? new Date(d).toISOString().slice(0, 10) : '-');

    doc.font('Helvetica-Bold').fontSize(16).text('PAYSLIP', left, 40, { width, align: 'center' });
    let y = 70;
    doc.font('Helvetica-Bold').fontSize(13).text(outlet?.name || 'Restaurant', left, y);
    y = doc.y + 4;
    doc.font('Helvetica').fontSize(9);
    const meta = [
      ['Employee:', payslip.staff_name || '-'],
      ['Pay period:', `${fmtDate(payRun?.period_start)} to ${fmtDate(payRun?.period_end)}`],
      ['Pay date:', fmtDate(payRun?.pay_date)],
      ['Country:', isIndia ? 'India' : 'Australia'],
    ];
    const b = payslip.breakdown || {};
    if (isIndia && b.working_days != null) {
      meta.push(['Attendance:', `${b.present_days ?? '-'} present / ${b.working_days} working days (LOP ${b.lop_days ?? 0})`]);
    }
    for (const [label, value] of meta) {
      doc.font('Helvetica-Bold').text(label, left, y, { width: 110 });
      doc.font('Helvetica').text(String(value), left + 110, y, { width: width - 110 });
      y += 14;
    }
    y += 8;
    doc.moveTo(left, y).lineTo(right, y).strokeColor('#999999').stroke();
    y += 10;

    const section = (title, rows) => {
      doc.font('Helvetica-Bold').fontSize(10).text(title, left, y);
      y = doc.y + 4;
      doc.font('Helvetica').fontSize(9);
      for (const [label, value] of rows) {
        doc.text(label, left, y, { width: 320 });
        doc.text(money(value), left + 320, y, { width: width - 320, align: 'right' });
        y += 14;
      }
      y += 6;
    };

    if (isIndia) {
      section('Earnings', [
        ['Monthly gross', b.monthly_gross ?? payslip.gross],
        ...(b.allowances ? [['Allowances', b.allowances]] : []),
        ['Earned gross', payslip.gross],
        ['Basic wage (PF wage base)', b.basic_wage ?? 0],
      ]);
      section('Deductions', [
        [`PF employee (on wage ${money(b.pf_wage ?? 0)})`, b.pf_employee ?? 0],
        ['ESI employee', b.esi_employee ?? 0],
        [`Professional tax${b.pt_state ? ` (${b.pt_state})` : ''}`, b.professional_tax ?? 0],
        ['TDS', b.tds ?? 0],
        ...(b.other_deductions ? [['Other deductions', b.other_deductions]] : []),
        ['Total deductions', b.total_deductions ?? 0],
      ]);
      section('Employer contributions (not deducted from pay)', [
        ['PF employer', b.pf_employer ?? 0],
        ['ESI employer', b.esi_employer ?? 0],
      ]);
    } else {
      section('Earnings', [['Gross', payslip.gross]]);
      section('Deductions', [['PAYG withholding (estimate)', payslip.paye]]);
      section('Employer contributions (not deducted from pay)', [
        ['Superannuation', payslip.super_amt],
      ]);
    }

    doc.moveTo(left, y).lineTo(right, y).strokeColor('#999999').stroke();
    y += 8;
    doc.font('Helvetica-Bold').fontSize(11).text('Net Pay', left, y, { width: 320 });
    doc.text(`${isIndia ? 'Rs. ' : '$'}${money(payslip.net)}`, left + 320, y, { width: width - 320, align: 'right' });
    y += 22;
    if (isIndia) {
      doc.font('Helvetica').fontSize(9).text(amountInWordsIndian(Number(payslip.net) || 0), left, y, { width });
      y = doc.y + 12;
      doc.font('Helvetica-Oblique').fontSize(8).fillColor('#b45309')
        .text(`Note: ${DISCLAIMER}`, left, y, { width });
      doc.fillColor('#000000');
    } else {
      doc.font('Helvetica-Oblique').fontSize(8).fillColor('#666666')
        .text('PAYG is a simplified estimate; not ATO-lodged.', left, y, { width });
      doc.fillColor('#000000');
    }
    doc.end();
  });
}

module.exports = {
  DISCLAIMER,
  PT_SLAB_SEEDS,
  DEFAULT_INDIA_CONFIG,
  resolveIndiaConfig,
  calcProfessionalTax,
  calcIndiaPayslip,
  summariseIndiaPayslips,
  resolvePayrollCountry,
  presentDaysByUser,
  buildMonthlyLines,
  buildRegisterCsv,
  renderPayslipPdf,
  round2,
};
