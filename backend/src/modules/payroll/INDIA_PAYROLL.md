# India Payroll + Per-Guest Split Invoices (Batch 3B)

> **Calculation aid only — CA review required.** PF/ESI/PT/TDS rates, ceilings,
> thresholds and slabs below are configurable defaults, not compliance advice.
> Verify applicability and amounts with your CA before paying or filing.

## Country switch

- `GET /api/payroll/config?outlet_id=` → resolved country (`IN`/`AU`), India
  config, disclaimer. Resolution: outlet setting `payroll_country` →
  `outlets.country` → AU (legacy default).
- `PUT /api/payroll/config` `{outlet_id, country, india_config}` persists the
  switch + config in `outlet_settings` (`payroll_country`,
  `india_payroll_config` JSON). MANAGE_PAYMENTS.
- AU pay runs are unchanged (PAYG estimate + super, STP-style export).

## India config defaults (all overridable per outlet / per run)

| Key | Default | Meaning |
|---|---|---|
| `pf_employee_rate` / `pf_employer_rate` | 12% / 12% | PF on PF wage |
| `pf_wage_ceiling` | ₹15,000 | wage cap PF is charged on (0 = none) |
| `pf_ceiling_applies` | true | false = PF on full PF wage |
| `pf_basic_pct` | 50% | basic defaults to 50% of gross |
| `esi_employee_rate` / `esi_employer_rate` | 0.75% / 3.25% | ESI on earned gross |
| `esi_gross_threshold` | ₹21,000 | covered when monthly gross ≤ threshold |
| `pt_state` | outlet state / `NONE` | seeds: MH, KA, WB, PB (=none), NONE |
| `pt_slabs` | null (seed) | custom `[{up_to, amount}]` overrides seed |
| `pt_february_amount` | null | e.g. MH Feb top slab ₹300 |
| `tds_rate` | 0 | flat % of earned gross (no slabs/exemptions) |
| `working_days` | 26 | attendance denominator |

Per-employee overrides: `basic_wage`, `pf_applicable`, `esi_applicable`,
`pt_state`, `tds_rate`, `allowances`, `other_deductions`.

Not modelled (CA handles): EPS/EDLI/admin split of employer PF, ESI
contribution-period lock-in, PF wage definition, TDS slabs, PT
registration/returns, nearest-rupee statutory rounding, arrears, challans.

## Endpoints

- `POST /api/payroll/pay-runs` with `country: "IN"` + lines
  `{staff_name, monthly_gross, working_days, present_days, paid_leave_days?,
  lop_days?, basic_wage?}` → draft run with PF/ESI/PT/TDS totals, config
  snapshot, per-payslip breakdown. Earned gross pro-rates by paid days.
- `POST /api/payroll/india/monthly-run` `{outlet_id, month, year, pay_date?,
  india_config?}` → draft run from staff profiles (`monthly_salary`) +
  distinct attendance days; staff without salary reported in `skipped`.
- `POST /api/payroll/pay-runs/:id/finalise` — IN journal: Dr Wages + Dr
  Employer PF/ESI expense (731); Cr PF Payable (812), ESI Payable (813),
  PT Payable (814), TDS Payable (815), Other Deductions Payable (816),
  Bank/net (091). Balanced.
- `GET /api/payroll/pay-runs/:id/payslips/:payslipId.pdf` — payslip PDF
  (IN breakdown + disclaimer; AU gross/PAYG/super).
- `GET /api/payroll/pay-runs/:id/register.csv` — payroll register + totals
  + disclaimer.

Frontend: PayrollPage country selector (persisted), India monthly-run bar,
attendance fields on manual lines, PF/ESI/PT/TDS columns, payslip PDF +
register download. PT state/rates are API-config only (no settings UI yet).

## Per-guest split GST invoices

- `POST /api/gst/orders/:orderId/split-invoices` (MANAGE_PAYMENTS)
  `{mode: equal|amount|items, count|amounts|groups, guests?: [{name, gstin,
  phone, state}], split_key?}` → one invoice per guest,
  `<base invoice no>-G<n>`, unique per outlet. Taxable/CGST/SGST/IGST/
  discount allocated paise-exact (largest remainder); guest set reconciles
  exactly to the original bill (response carries `reconciliation`).
  Portions cover the full grand total, not balance due.
- Same split again → existing set (`already_issued: true`). Different split
  after issuance → 409 (void/re-issue not built; double-issuing would
  double-count the supply).
- `GET /api/gst/orders/:orderId/split-invoices` — issued set.
- `GET /api/gst/orders/:orderId/split-invoices/:guestIndex/invoice.pdf` —
  Batch-1 GST invoice PDF per guest. By-item splits list the guest's items;
  equal/amount splits show a single "share of bill" line (dominant HSN,
  default 9963). Not e-invoices (no IRN/QR).

## Schema (additive only + boot ensures in app.js)

`pay_runs`: country, config_snapshot, PF/ESI/PT/TDS/deductions/employer-cost
totals. `payslips`: country, breakdown JSON. New `guest_invoices` table
(unique outlet+invoice_number, unique order+guest_index).
**Prisma client regen + migration required before/with deploy.**
