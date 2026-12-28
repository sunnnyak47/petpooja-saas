/**
 * Batch 3B: India payroll (PF/ESI/PT/TDS, attendance monthly run, payslip
 * PDF, register CSV) + per-guest split GST invoices (reconciliation,
 * numbering, idempotent issue, PDF). Pure builders + mocked DB.
 * India payroll is a calculation aid only — CA review required.
 */

const mockDb = { outlet: null, settings: [], created: null };
jest.mock('../src/config/database', () => ({
  getDbClient: () => ({
    outlet: { findFirst: async () => mockDb.outlet },
    outletSetting: {
      findMany: async () => mockDb.settings,
      upsert: async ({ create }) => { mockDb.settings.push(create); return create; },
    },
    payRun: {
      create: async ({ data }) => {
        mockDb.created = data;
        return { id: 'run-1', ...data, payslips: data.payslips.create };
      },
    },
  }),
}));
jest.mock('../src/modules/accounting/accounting.posting.service', () => ({
  postJournal: jest.fn(async () => ({})),
}));

const india = require('../src/modules/payroll/india-payroll.service');
const payroll = require('../src/modules/payroll/payroll.service');
const {
  allocatePaise, buildGuestInvoices, guestInvoiceModel, issueGuestInvoices,
} = require('../src/modules/reports/guest-invoice.service');
const { renderInvoicePdf } = require('../src/modules/reports/gst-invoice.service');

const cfg = (overrides = {}) => india.resolveIndiaConfig(overrides);

describe('India payroll: PF ceiling', () => {
  test('basic above ceiling: PF charged on ₹15,000 ceiling, both sides 12%', () => {
    const slip = india.calcIndiaPayslip(
      { monthly_gross: 60000, basic_wage: 30000 }, cfg({ pt_state: 'NONE' })
    );
    expect(slip.pf_wage).toBe(15000);
    expect(slip.pf_employee).toBe(1800);
    expect(slip.pf_employer).toBe(1800);
  });

  test('basic below ceiling: PF on actual basic (default 50% of gross)', () => {
    const slip = india.calcIndiaPayslip({ monthly_gross: 20000 }, cfg());
    expect(slip.basic_wage).toBe(10000);
    expect(slip.pf_wage).toBe(10000);
    expect(slip.pf_employee).toBe(1200);
  });

  test('ceiling disabled / raised ceiling are configurable', () => {
    const noCeiling = india.calcIndiaPayslip(
      { monthly_gross: 60000, basic_wage: 30000 }, cfg({ pf_ceiling_applies: false })
    );
    expect(noCeiling.pf_employee).toBe(3600);
    const raised = india.calcIndiaPayslip(
      { monthly_gross: 60000, basic_wage: 30000 }, cfg({ pf_wage_ceiling: 21000 })
    );
    expect(raised.pf_wage).toBe(21000);
    expect(raised.pf_employee).toBe(2520);
  });

  test('pf_applicable=false deducts no PF', () => {
    const slip = india.calcIndiaPayslip(
      { monthly_gross: 20000, pf_applicable: false }, cfg()
    );
    expect(slip.pf_employee).toBe(0);
    expect(slip.pf_employer).toBe(0);
  });
});

describe('India payroll: ESI threshold edge', () => {
  test('gross exactly ₹21,000 is covered: 0.75% / 3.25%', () => {
    const slip = india.calcIndiaPayslip({ monthly_gross: 21000 }, cfg());
    expect(slip.esi_applicable).toBe(true);
    expect(slip.esi_employee).toBe(157.5);
    expect(slip.esi_employer).toBe(682.5);
  });

  test('gross ₹21,000.01 is NOT covered', () => {
    const slip = india.calcIndiaPayslip({ monthly_gross: 21000.01 }, cfg());
    expect(slip.esi_applicable).toBe(false);
    expect(slip.esi_employee).toBe(0);
    expect(slip.esi_employer).toBe(0);
  });

  test('threshold + rates configurable; esi_applicable=false opts out', () => {
    const slip = india.calcIndiaPayslip(
      { monthly_gross: 25000 }, cfg({ esi_gross_threshold: 25000 })
    );
    expect(slip.esi_applicable).toBe(true);
    const optedOut = india.calcIndiaPayslip(
      { monthly_gross: 15000, esi_applicable: false }, cfg()
    );
    expect(optedOut.esi_employee).toBe(0);
  });

  test('ESI judged on full monthly gross, charged on earned (LOP) gross', () => {
    const slip = india.calcIndiaPayslip(
      { monthly_gross: 21000, working_days: 26, present_days: 13 }, cfg()
    );
    expect(slip.gross).toBe(10500);
    expect(slip.esi_applicable).toBe(true);
    expect(slip.esi_employee).toBe(78.75);
  });
});

describe('India payroll: professional tax slabs', () => {
  test('MH seed slabs incl. boundaries', () => {
    const mh = india.PT_SLAB_SEEDS.MH;
    expect(india.calcProfessionalTax(7500, mh)).toBe(0);
    expect(india.calcProfessionalTax(7501, mh)).toBe(175);
    expect(india.calcProfessionalTax(10000, mh)).toBe(175);
    expect(india.calcProfessionalTax(10001, mh)).toBe(200);
  });

  test('KA / WB seeds, NONE and PB deduct zero', () => {
    expect(india.calcProfessionalTax(15000, india.PT_SLAB_SEEDS.KA)).toBe(0);
    expect(india.calcProfessionalTax(15001, india.PT_SLAB_SEEDS.KA)).toBe(200);
    expect(india.calcProfessionalTax(12000, india.PT_SLAB_SEEDS.WB)).toBe(110);
    expect(india.calcProfessionalTax(50000, india.PT_SLAB_SEEDS.WB)).toBe(200);
    expect(india.calcProfessionalTax(50000, india.PT_SLAB_SEEDS.NONE)).toBe(0);
    expect(india.calcProfessionalTax(50000, india.PT_SLAB_SEEDS.PB)).toBe(0);
  });

  test('custom slabs override; February amount applies to top slab only', () => {
    const slip = india.calcIndiaPayslip(
      { monthly_gross: 30000 },
      cfg({ pt_state: 'MH', pt_february_amount: 300 }),
      { month: 2 }
    );
    expect(slip.professional_tax).toBe(300);
    const custom = india.calcIndiaPayslip(
      { monthly_gross: 30000 },
      cfg({ pt_slabs: [{ up_to: 20000, amount: 100 }, { up_to: null, amount: 250 }] })
    );
    expect(custom.professional_tax).toBe(250);
  });
});

describe('India payroll: TDS, attendance/LOP, net', () => {
  test('flat % TDS configurable, per-employee override wins', () => {
    expect(india.calcIndiaPayslip({ monthly_gross: 50000 }, cfg({ tds_rate: 0.1 })).tds).toBe(5000);
    expect(india.calcIndiaPayslip(
      { monthly_gross: 50000, tds_rate: 0.05 }, cfg({ tds_rate: 0.1 })
    ).tds).toBe(2500);
    expect(india.calcIndiaPayslip({ monthly_gross: 50000 }, cfg()).tds).toBe(0);
  });

  test('LOP pro-rates gross and basic; paid leave counts as paid', () => {
    const slip = india.calcIndiaPayslip(
      { monthly_gross: 26000, working_days: 26, present_days: 20, paid_leave_days: 2 },
      cfg({ pt_state: 'NONE' })
    );
    expect(slip.paid_days).toBe(22);
    expect(slip.lop_days).toBe(4);
    expect(slip.gross).toBe(22000);
    expect(slip.basic_wage).toBe(11000);
    const lop = india.calcIndiaPayslip(
      { monthly_gross: 26000, working_days: 26, lop_days: 26 }, cfg()
    );
    expect(lop.gross).toBe(0);
    expect(lop.net).toBe(0);
  });

  test('net = gross - employee deductions; employer cost adds employer PF/ESI', () => {
    const slip = india.calcIndiaPayslip(
      { monthly_gross: 18000 },
      cfg({ pt_state: 'MH', tds_rate: 0 })
    );
    // basic 9000 -> PF 1080; ESI emp 135; PT 200
    expect(slip.pf_employee).toBe(1080);
    expect(slip.esi_employee).toBe(135);
    expect(slip.professional_tax).toBe(200);
    expect(slip.net).toBe(18000 - 1080 - 135 - 200);
    expect(slip.employer_cost).toBe(18000 + 1080 + 585);
  });
});

describe('India payroll: monthly lines, totals, register, payslip PDF', () => {
  test('buildMonthlyLines uses distinct attendance days, skips no-salary', () => {
    const profiles = [
      { user_id: 'u1', monthly_salary: 26000, user: { full_name: 'Asha' } },
      { user_id: 'u2', monthly_salary: null, user: { full_name: 'No Salary' } },
    ];
    const logs = [
      { user_id: 'u1', clock_in: '2026-12-01T04:00:00Z' },
      { user_id: 'u1', clock_in: '2026-12-01T12:00:00Z' }, // same day, counts once
      { user_id: 'u1', clock_in: '2026-12-02T04:00:00Z' },
    ];
    const { lines, skipped } = india.buildMonthlyLines(profiles, logs, cfg());
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ staff_name: 'Asha', present_days: 2, working_days: 26 });
    expect(skipped).toHaveLength(1);
  });

  test('run totals foot to payslips', () => {
    const slips = [
      india.calcIndiaPayslip({ monthly_gross: 18000 }, cfg({ pt_state: 'MH' })),
      india.calcIndiaPayslip({ monthly_gross: 45000 }, cfg({ pt_state: 'MH', tds_rate: 0.1 })),
    ];
    const totals = india.summariseIndiaPayslips(slips);
    expect(totals.gross_total).toBe(63000);
    expect(totals.net_total).toBe(
      Math.round((slips[0].net + slips[1].net) * 100) / 100
    );
    expect(totals.deductions_total).toBe(
      Math.round((totals.gross_total - totals.net_total) * 100) / 100
    );
  });

  test('register CSV has header, totals and CA disclaimer', () => {
    const calc = india.calcIndiaPayslip({ monthly_gross: 18000 }, cfg({ pt_state: 'MH' }));
    const csv = india.buildRegisterCsv(
      { period_start: '2026-12-01', period_end: '2026-12-31' },
      [{ staff_name: 'Asha', gross: calc.gross, net: calc.net, breakdown: calc }]
    );
    expect(csv).toContain('PF Employee');
    expect(csv).toContain('Asha');
    expect(csv).toContain('TOTAL');
    expect(csv).toContain('CA');
  });

  test('payslip PDF renders for IN and AU', async () => {
    const calc = india.calcIndiaPayslip({ monthly_gross: 18000 }, cfg({ pt_state: 'MH' }));
    const pdfIn = await india.renderPayslipPdf({
      outlet: { name: 'Test Dhaba' },
      payRun: { country: 'IN', period_start: '2026-12-01', period_end: '2026-12-31', pay_date: '2027-01-01' },
      payslip: { staff_name: 'Asha', country: 'IN', gross: calc.gross, net: calc.net, breakdown: calc },
    });
    expect(pdfIn.slice(0, 4).toString()).toBe('%PDF');
    const pdfAu = await india.renderPayslipPdf({
      outlet: { name: 'Test Cafe' },
      payRun: { country: 'AU', period_start: '2026-12-01', period_end: '2026-12-07', pay_date: '2026-12-09' },
      payslip: { staff_name: 'Sam', country: 'AU', gross: 1000, paye: 120, super_amt: 120, net: 880 },
    });
    expect(pdfAu.slice(0, 4).toString()).toBe('%PDF');
  });

  test('country resolution: setting > outlet country > AU legacy', () => {
    expect(india.resolvePayrollCountry({ country: 'India' })).toBe('IN');
    expect(india.resolvePayrollCountry({ country: 'Australia' })).toBe('AU');
    expect(india.resolvePayrollCountry({ country: 'India' }, 'AU')).toBe('AU');
    expect(india.resolvePayrollCountry(null)).toBe('AU');
  });
});

// ── Per-guest split invoices ─────────────────────────────────────────────

const OUTLET = {
  id: 'outlet-1', head_office_id: 'ho-1', name: 'Test Dhaba', state: 'Punjab',
  gstin: '03ABCDE1234F1Z5', timezone: 'Asia/Kolkata',
};

function makeOrder(overrides = {}) {
  return {
    id: 'order-1', outlet_id: 'outlet-1', order_number: 'ORD-1001',
    invoice_number: 'INV-1001', order_type: 'dine_in', status: 'completed',
    subtotal: 1000, discount_amount: 100, loyalty_discount: 0,
    taxable_amount: 900, cgst: 22.5, sgst: 22.5, igst: 0,
    total_tax: 45, round_off: 0, grand_total: 945,
    customer_name: 'Walk-in', created_at: new Date('2026-12-28T10:00:00Z'),
    order_items: [
      {
        id: 'item-1', name: 'Dal Makhani', quantity: 2, unit_price: 300,
        variant_price: 0, item_total: 600, gst_rate: 5, item_tax: 27,
        hsn_code: '9963', is_deleted: false,
      },
      {
        id: 'item-2', name: 'Naan Basket', quantity: 2, unit_price: 200,
        variant_price: 0, item_total: 400, gst_rate: 5, item_tax: 18,
        hsn_code: '9963', is_deleted: false,
      },
    ],
    ...overrides,
  };
}

describe('guest split invoices: allocation + reconciliation', () => {
  test('allocatePaise is exact incl. odd paise and negatives', () => {
    expect(allocatePaise(100, [1, 1, 1])).toEqual([33.34, 33.33, 33.33]);
    expect(allocatePaise(-0.05, [1, 1])).toEqual([-0.02, -0.03]);
    const parts = allocatePaise(945, [600, 400]);
    expect(parts[0] + parts[1]).toBe(945);
  });

  test('equal split x3: unique numbers, tax split, totals reconcile', () => {
    const { guests, reconciliation } = buildGuestInvoices(makeOrder(), {
      mode: 'equal', count: 3,
      guests: [{ name: 'A' }, { name: 'B', gstin: '03pqrsx6789k1z2' }, { name: 'C' }],
    });
    expect(guests.map((g) => g.invoice_number)).toEqual(['INV-1001-G1', 'INV-1001-G2', 'INV-1001-G3']);
    expect(guests[1].buyer_gstin).toBe('03PQRSX6789K1Z2');
    expect(reconciliation.reconciles).toBe(true);
    expect(reconciliation.guests_total).toMatchObject({
      taxable: 900, cgst: 22.5, sgst: 22.5, grand_total: 945,
    });
    for (const g of guests) {
      expect(Math.round((g.taxable_amount + g.total_tax + g.round_off) * 100) / 100)
        .toBe(g.grand_total);
    }
  });

  test('amount split with odd paise reconciles', () => {
    const order = makeOrder({
      subtotal: 333.33, discount_amount: 0, taxable_amount: 333.33,
      cgst: 8.34, sgst: 8.33, total_tax: 16.67, grand_total: 350,
    });
    const { guests, reconciliation } = buildGuestInvoices(order, {
      mode: 'amount', amounts: [100, 250],
    });
    expect(reconciliation.reconciles).toBe(true);
    expect(guests[0].grand_total).toBe(100);
    expect(guests[1].grand_total).toBe(250);
  });

  test('amount split not summing to grand total is rejected', () => {
    expect(() => buildGuestInvoices(makeOrder(), { mode: 'amount', amounts: [100, 100] }))
      .toThrow(/must sum/);
  });

  test('by-item split: guest carries own items + proportional tax', () => {
    const { guests, reconciliation } = buildGuestInvoices(makeOrder(), {
      mode: 'items',
      groups: [
        { label: 'Guest A', items: [{ order_item_id: 'item-1', quantity: 2 }] },
        { label: 'Guest B', items: [{ order_item_id: 'item-2', quantity: 2 }] },
      ],
    });
    expect(reconciliation.reconciles).toBe(true);
    expect(guests[0].items[0].name).toBe('Dal Makhani');
    expect(guests[0].grand_total).toBe(567); // 600/1000 of 945
    expect(guests[1].grand_total).toBe(378);
    expect(guests[0].cgst).toBe(13.5);
    expect(guests[1].cgst).toBe(9);
  });

  test('IGST order: guest invoices carry IGST, no CGST/SGST', () => {
    const order = makeOrder({ cgst: 0, sgst: 0, igst: 45 });
    const { guests, reconciliation } = buildGuestInvoices(order, { mode: 'equal', count: 2 });
    expect(reconciliation.reconciles).toBe(true);
    expect(guests[0].igst).toBe(22.5);
    expect(guests[0].cgst).toBe(0);
  });

  test('guest invoice model + PDF reuse Batch-1 renderer', async () => {
    const order = makeOrder();
    const { guests } = buildGuestInvoices(order, { mode: 'equal', count: 2 });
    const model = guestInvoiceModel(order, OUTLET, guests[0]);
    expect(model.invoice.number).toBe('INV-1001-G1');
    expect(model.totals.grandTotal).toBe(472.5);
    expect(model.notes.join(' ')).toMatch(/Split invoice 1/);
    const pdf = await renderInvoicePdf(model);
    expect(pdf.slice(0, 4).toString()).toBe('%PDF');
  });
});

describe('guest split invoices: issue idempotency + conflict (mocked DB)', () => {
  function mockPrisma() {
    const store = [];
    return {
      store,
      order: {
        findFirst: async () => ({ ...makeOrder(), outlet: OUTLET }),
      },
      guestInvoice: {
        findMany: async () => store.filter((r) => !r.is_deleted),
        create: async ({ data }) => {
          const row = { id: `gi-${store.length + 1}`, is_deleted: false, ...data };
          store.push(row);
          return row;
        },
      },
    };
  }
  const user = { id: 'user-1', role: 'owner', outlet_id: 'outlet-1', head_office_id: 'ho-1' };

  test('issue creates set; same split returns existing; different split 409s', async () => {
    const prisma = mockPrisma();
    const spec = { mode: 'equal', count: 2 };
    const first = await issueGuestInvoices(prisma, 'order-1', spec, user);
    expect(first.already_issued).toBe(false);
    expect(first.invoices).toHaveLength(2);
    expect(first.reconciliation.reconciles).toBe(true);

    const again = await issueGuestInvoices(prisma, 'order-1', spec, user);
    expect(again.already_issued).toBe(true);
    expect(prisma.store).toHaveLength(2);

    await expect(issueGuestInvoices(prisma, 'order-1', { mode: 'equal', count: 3 }, user))
      .rejects.toThrow(/already issued/);
  });
});


describe('payroll service: country switch (mocked DB)', () => {
  const base = {
    period_start: '2026-12-01', period_end: '2026-12-31', pay_date: '2027-01-01',
  };

  test('India outlet: IN run persists PF/ESI/PT totals + breakdown + snapshot', async () => {
    mockDb.outlet = { id: 'outlet-1', country: 'India', state: 'Maharashtra' };
    mockDb.settings = [];
    const run = await payroll.createPayRun('outlet-1', {
      ...base,
      lines: [{ staff_name: 'Asha', monthly_gross: 18000, working_days: 26, present_days: 26 }],
    });
    expect(run.country).toBe('IN');
    expect(run.pf_employee_total).toBe(1080);
    expect(run.esi_employee_total).toBe(135);
    expect(run.professional_tax_total).toBe(200); // MH default from outlet state
    expect(run.net_total).toBe(16585);
    expect(run.config_snapshot.pf_wage_ceiling).toBe(15000);
    expect(run.payslips[0].breakdown.pf_wage).toBe(9000);
    expect(run.disclaimer).toMatch(/CA/);
  });

  test('Australia outlet: AU run unchanged (PAYG + super, no India fields)', async () => {
    mockDb.outlet = { id: 'outlet-1', country: 'Australia', state: 'Victoria' };
    mockDb.settings = [];
    const run = await payroll.createPayRun('outlet-1', {
      ...base, periodsPerYear: 52,
      lines: [{ staff_name: 'Sam', gross: 1000, hours: 38 }],
    });
    expect(run.country).toBe('AU');
    expect(run.gross_total).toBe(1000);
    expect(run.super_total).toBe(120);
    expect(run.net_total).toBe(Math.round((1000 - run.paye_total) * 100) / 100);
    expect(run.pf_employee_total).toBeUndefined();
  });

  test('explicit country overrides outlet country', async () => {
    mockDb.outlet = { id: 'outlet-1', country: 'Australia', state: 'Victoria' };
    mockDb.settings = [];
    const run = await payroll.createPayRun('outlet-1', {
      ...base, country: 'IN',
      lines: [{ staff_name: 'Asha', monthly_gross: 18000 }],
    });
    expect(run.country).toBe('IN');
  });
});
