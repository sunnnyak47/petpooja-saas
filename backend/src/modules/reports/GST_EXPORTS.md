# GST invoice / Excel / GSTR-1 exports (Add Batch 1B)

India GST downloads. All endpoints require auth + `VIEW_REPORTS` and are
tenant-scoped (explicit `outlet_id` must belong to the caller's head office;
the invoice endpoint verifies the order's outlet against the caller).

## Endpoints

| Endpoint | Returns |
| --- | --- |
| `GET /api/gst/orders/:orderId/invoice.pdf` | A4 GST tax-invoice PDF for one order |
| `GET /api/reports/export.xlsx?type=all\|sales\|items\|payments\|gst&outlet_id=&from=&to=` | Excel workbook (`all` = 4 sheets: Sales, Item-wise, Payment Modes, GST Summary) |
| `GET /api/gst/gstr1/export?format=json\|csv&outlet_id=&from=&to=` | GSTR-1 in GSTN offline-tool JSON shape, or flattened CSV. **CA review — not filing-ready** (see below). Warning count in `X-GSTR-Warnings` header |

`from`/`to` are `YYYY-MM-DD` in the outlet timezone (default: month-to-date,
max 366 days). Existing `GET /api/gst/gstr1|gstr3b` summaries are unchanged.

UI: Orders page row action "Download GST Invoice (PDF)" (India only),
Reports header "Excel" button, GST Returns page "GSTN JSON (CA review)" /
"GSTR-1 CSV (CA review)" buttons.

## Invoice rules

- Seller GSTIN/FSSAI come from the outlet record; missing/invalid-format
  GSTIN prints a warning note on the invoice instead of blocking it.
- Buyer block shows GSTIN only when captured (`orders.buyer_gstin`, else
  `customers.gstin`); otherwise the invoice is B2C "Walk-in Customer".
- Tax split: the CGST/SGST/IGST **stored on the order** (tax actually
  charged) is authoritative. Only when nothing was stored is the split
  derived from state codes — supplier state (outlet GSTIN/state) vs place
  of supply (`orders.place_of_supply` → buyer GSTIN state → buyer state →
  outlet state). Intra-state = CGST+SGST halves, inter-state = IGST.
  If a later-captured buyer GSTIN disagrees with the charged split, the
  invoice keeps the charged tax and prints a verify-place-of-supply note.
- HSN/SAC per line: `order_items.hsn_code` snapshot if present, else the
  menu item's `hsn_code` (DB default `9963`).
- Line taxable values are net of order discount (pro-rata) so lines, the
  rate-wise tax summary and order totals reconcile. Amount in words uses
  Indian numbering (lakh/crore). Amounts print as "Rs." (pdfkit Helvetica
  has no ₹ glyph).
- This is a tax invoice, **not** an e-invoice: no IRN/QR (see
  `accounting/einvoice.service`). Reverse charge is always `N`.

## GSTR-1 export — CA review checklist (NOT filing-ready)

Generated sections: B2B (valid-format buyer GSTIN, invoice-wise), B2CL
(inter-state B2C invoice > ₹2,50,000), B2CS (rate + place-of-supply),
HSN summary (Table 12, UQC `NOS`), documents-issued summary.

The CA must complete/verify before any GSTN upload:

1. **CDNR/CDNUR** — refunds/voids are not GST credit notes in this system;
   cancelled/voided orders are only counted in `doc_issue`, never netted.
2. **EXP/SEZ/DE, AT/ATADJ (advances), NIL, ECO** — not generated.
   Aggregator (Zomato/Swiggy) orders are included as ordinary B2C; reconcile
   ECO/TCS reporting for those channels separately.
3. **`hash` / `version`** — the GSTN offline utility regenerates/validates
   these on import; confirm the current utility accepts the file.
4. **Buyer GSTINs** are format-checked only, not verified active on the
   portal. Invalid-format GSTINs fall back to B2C (counted in warnings).
5. **Place of supply** defaults to the outlet state for walk-ins; B2B
   orders charged inconsistently with the buyer state are warned about.
6. **HSN codes** — blank `hsn_sc` where menu items lack HSN (warned);
   restaurant services are normally SAC 9963. UQC is always `NOS`.
7. **Invoice numbers** over 16 characters exceed the GSTN limit (warned);
   `doc_issue` from/to is a plain min/max of the period's numbers, not a
   verified series.
8. **Cess** is always 0 (not tracked per item). **Composition-scheme**
   outlets must not use this (they file CMP-08/GSTR-4).
9. Return period `fp` derives from the `to` date — export one calendar
   month at a time for filing.

## Schema changes (additive, nullable)

`orders.buyer_gstin/buyer_state/place_of_supply`, `customers.gstin`,
`order_items.hsn_code` — in `prisma/schema.prisma` plus boot-time
`ADD COLUMN IF NOT EXISTS` ensures in `src/app.js` (same pattern as the
`customer_invoices` e-invoice columns). **Migration note:** the Prisma
client is regenerated at build (`prisma generate`), and the new client
selects these columns on order/customer queries, so the columns must exist
before the new build serves traffic — the boot ensures run during startup;
if deploying with a separate migration step, apply the five `ALTER TABLE`
statements first. No backfill: historical orders simply have no buyer
GSTIN and export as B2C. `order_items.hsn_code` is read-if-present; order
creation does not snapshot it yet (menu-item HSN fallback applies) —
populating it at order creation is a follow-up.
