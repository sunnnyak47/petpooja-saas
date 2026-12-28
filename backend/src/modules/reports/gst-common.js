/**
 * @fileoverview Shared India-GST helpers for the invoice PDF, Excel report
 * exports and the GSTR-1 (GSTN offline-tool shaped) export.
 *
 * Pure functions only — no DB, no I/O — so every rule here is unit-testable
 * without a database. Money is handled in integer paise wherever a split or
 * sum must reconcile exactly, mirroring modules/orders/tax.service.
 *
 * @module modules/reports/gst-common
 */

/** Rounds to 2dp, coercing null/undefined/NaN to 0. */
function round2(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.round(v * 100) / 100;
}

/** Currency amount -> integer paise. */
function toPaise(amount) {
  return Math.round((Number(amount) || 0) * 100);
}

/** Integer paise -> currency amount (2dp). */
function toMajor(paise) {
  return Math.round(paise) / 100;
}

/**
 * GST state codes (first two digits of a GSTIN) -> state name.
 * 25/26/28 are legacy codes kept so old GSTINs still label correctly.
 * @type {Record<string, string>}
 */
const GST_STATE_CODES = {
  '01': 'Jammu and Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab',
  '04': 'Chandigarh', '05': 'Uttarakhand', '06': 'Haryana', '07': 'Delhi',
  '08': 'Rajasthan', '09': 'Uttar Pradesh', '10': 'Bihar', '11': 'Sikkim',
  '12': 'Arunachal Pradesh', '13': 'Nagaland', '14': 'Manipur', '15': 'Mizoram',
  '16': 'Tripura', '17': 'Meghalaya', '18': 'Assam', '19': 'West Bengal',
  '20': 'Jharkhand', '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh',
  '24': 'Gujarat', '25': 'Daman and Diu', '26': 'Dadra and Nagar Haveli and Daman and Diu',
  '27': 'Maharashtra', '28': 'Andhra Pradesh (Old)', '29': 'Karnataka',
  '30': 'Goa', '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu',
  '34': 'Puducherry', '35': 'Andaman and Nicobar Islands', '36': 'Telangana',
  '37': 'Andhra Pradesh', '38': 'Ladakh', '97': 'Other Territory',
};

/** Reverse map: lower-cased state name -> GST state code. */
const STATE_NAME_TO_CODE = Object.entries(GST_STATE_CODES).reduce((acc, [code, name]) => {
  acc[name.toLowerCase()] = code;
  return acc;
}, {});
// Common spellings that differ from the GSTN label.
STATE_NAME_TO_CODE['j&k'] = '01';
STATE_NAME_TO_CODE['jammu & kashmir'] = '01';
STATE_NAME_TO_CODE['orissa'] = '21';
STATE_NAME_TO_CODE['uttaranchal'] = '05';
STATE_NAME_TO_CODE['pondicherry'] = '34';
STATE_NAME_TO_CODE['dadra and nagar haveli'] = '26';

/**
 * Normalises a GSTIN: strips spaces, upper-cases. Returns null when empty.
 * Does NOT validate the checksum — a mistyped GSTIN on file must still print
 * (the CA corrects master data); `isValidGstinFormat` is the format check.
 * @param {string} [gstin]
 * @returns {string|null}
 */
function normaliseGstin(gstin) {
  if (!gstin) return null;
  const g = String(gstin).replace(/\s+/g, '').toUpperCase();
  return g || null;
}

/**
 * GSTIN format check: 2-digit state code + 10-char PAN + entity char + 'Z' +
 * checksum char (15 chars total). Format only, not checksum/registration.
 * @param {string} [gstin]
 * @returns {boolean}
 */
function isValidGstinFormat(gstin) {
  const g = normaliseGstin(gstin);
  return !!g && /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(g)
    && !!GST_STATE_CODES[g.slice(0, 2)];
}

/** State code embedded in a GSTIN (first two digits), or null. */
function stateCodeFromGstin(gstin) {
  const g = normaliseGstin(gstin);
  if (!g || !/^\d{2}/.test(g)) return null;
  const code = g.slice(0, 2);
  return GST_STATE_CODES[code] ? code : null;
}

/**
 * Resolves a free-form state reference to a GST state code. Accepts a bare
 * code ('03'), a GSTN place-of-supply label ('03-Punjab'), or a state name
 * ('Punjab'). Returns null when unresolvable.
 * @param {string} [value]
 * @returns {string|null}
 */
function stateCodeFromValue(value) {
  if (!value) return null;
  const v = String(value).trim();
  const codeMatch = v.match(/^(\d{2})(?:\b|[- ])/);
  if (codeMatch && GST_STATE_CODES[codeMatch[1]]) return codeMatch[1];
  if (/^\d{2}$/.test(v) && GST_STATE_CODES[v]) return v;
  return STATE_NAME_TO_CODE[v.toLowerCase()] || null;
}

/** GSTN place-of-supply label, e.g. '03-Punjab'. Null when code unknown. */
function placeOfSupplyLabel(code) {
  return code && GST_STATE_CODES[code] ? `${code}-${GST_STATE_CODES[code]}` : null;
}

/**
 * Decides intra-state (CGST+SGST) vs inter-state (IGST) for a supply.
 *
 * Supplier state: from the outlet GSTIN, else the outlet's state name.
 * Place of supply, in priority order: explicit place_of_supply, buyer GSTIN
 * state code, buyer state name, else the supplier state (walk-in B2C at the
 * outlet — the restaurant default).
 *
 * @param {object} p
 * @param {string} [p.outletGstin]
 * @param {string} [p.outletState]
 * @param {string} [p.buyerGstin]
 * @param {string} [p.buyerState]
 * @param {string} [p.placeOfSupply] - code, 'NN-State' label, or state name
 * @returns {{supplyType: 'intra'|'inter', supplierStateCode: string|null,
 *   placeOfSupplyCode: string|null, placeOfSupply: string|null}}
 */
function resolveSupplyType(p = {}) {
  const supplierStateCode = stateCodeFromGstin(p.outletGstin)
    || stateCodeFromValue(p.outletState);
  const placeOfSupplyCode = stateCodeFromValue(p.placeOfSupply)
    || stateCodeFromGstin(p.buyerGstin)
    || stateCodeFromValue(p.buyerState)
    || supplierStateCode;
  const supplyType = supplierStateCode && placeOfSupplyCode
    && supplierStateCode !== placeOfSupplyCode ? 'inter' : 'intra';
  return {
    supplyType,
    supplierStateCode,
    placeOfSupplyCode,
    placeOfSupply: placeOfSupplyLabel(placeOfSupplyCode),
  };
}

/**
 * Splits a total GST amount into CGST/SGST (intra) or IGST (inter).
 * Paise-exact: CGST takes the odd paisa, SGST the remainder, so
 * cgst + sgst === total always (same convention as tax.service).
 * @param {number} totalTax
 * @param {'intra'|'inter'} supplyType
 * @returns {{cgst:number, sgst:number, igst:number}}
 */
function splitTax(totalTax, supplyType) {
  const paise = toPaise(totalTax);
  if (supplyType === 'inter') return { cgst: 0, sgst: 0, igst: toMajor(paise) };
  const cgstPaise = Math.round(paise / 2);
  return { cgst: toMajor(cgstPaise), sgst: toMajor(paise - cgstPaise), igst: 0 };
}

// ---------------------------------------------------------------------------
// Amount in words — Indian numbering (thousand / lakh / crore)
// ---------------------------------------------------------------------------

const ONES = [
  '', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine',
  'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen',
  'Seventeen', 'Eighteen', 'Nineteen',
];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

/** Words for 0–99. */
function twoDigitWords(n) {
  if (n < 20) return ONES[n];
  const rest = n % 10;
  return TENS[Math.floor(n / 10)] + (rest ? ` ${ONES[rest]}` : '');
}

/** Words for 0–999. */
function threeDigitWords(n) {
  const hundreds = Math.floor(n / 100);
  const rest = n % 100;
  const parts = [];
  if (hundreds) parts.push(`${ONES[hundreds]} Hundred`);
  if (rest) parts.push(twoDigitWords(rest));
  return parts.join(' ');
}

/**
 * Integer rupees -> words in the Indian system (lakh/crore, not million).
 * Crore part recurses so values above 99 crore still read correctly.
 * @param {number} n - non-negative integer
 * @returns {string}
 */
function indianNumberWords(n) {
  const num = Math.floor(Math.abs(Number(n) || 0));
  if (num === 0) return 'Zero';
  if (num >= 10000000) { // 1 crore
    const crore = Math.floor(num / 10000000);
    const rest = num % 10000000;
    return `${indianNumberWords(crore)} Crore${rest ? ` ${indianNumberWords(rest)}` : ''}`;
  }
  const parts = [];
  const lakh = Math.floor(num / 100000);
  const thousand = Math.floor((num % 100000) / 1000);
  const rest = num % 1000;
  if (lakh) parts.push(`${twoDigitWords(lakh)} Lakh`);
  if (thousand) parts.push(`${twoDigitWords(thousand)} Thousand`);
  if (rest) parts.push(threeDigitWords(rest));
  return parts.join(' ');
}

/**
 * Invoice amount in words, e.g. 123456.50 ->
 * "Rupees One Lakh Twenty Three Thousand Four Hundred Fifty Six and Paise Fifty Only".
 * @param {number} amount
 * @returns {string}
 */
function amountInWordsIndian(amount) {
  const paiseTotal = toPaise(amount);
  const rupees = Math.floor(paiseTotal / 100);
  const paise = paiseTotal % 100;
  let words = `Rupees ${indianNumberWords(rupees)}`;
  if (paise) words += ` and Paise ${twoDigitWords(paise)}`;
  return `${words} Only`;
}

/** Indian digit grouping for display: 1234567.5 -> "12,34,567.50". */
function formatIndianNumber(amount) {
  const v = round2(amount);
  const sign = v < 0 ? '-' : '';
  const [intPart, decPart] = Math.abs(v).toFixed(2).split('.');
  let grouped = intPart;
  if (intPart.length > 3) {
    const last3 = intPart.slice(-3);
    let head = intPart.slice(0, -3);
    const chunks = [];
    while (head.length > 2) {
      chunks.unshift(head.slice(-2));
      head = head.slice(0, -2);
    }
    if (head) chunks.unshift(head);
    grouped = `${chunks.join(',')},${last3}`;
  }
  return `${sign}${grouped}.${decPart}`;
}

/**
 * Escapes one CSV cell (quotes when the value contains , " or a newline).
 * @param {*} value
 * @returns {string}
 */
function csvCell(value) {
  if (value === null || value === undefined) return '';
  const s = String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Joins rows of cells into a CSV string with CRLF line endings. */
function toCsv(rows) {
  return rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

/**
 * Validates a YYYY-MM-DD date-range pair for exports and resolves it to
 * half-open UTC instants at outlet-local day boundaries (via report-helpers'
 * getDateRange, the same boundaries the on-screen reports use).
 * Defaults: from = first of current month, to = today (matches gstr.controller).
 * Throws a plain Error with `statusCode = 400` on malformed/inverted ranges;
 * caps the span at 366 days so one export cannot scan unbounded history.
 * @param {string} [from]
 * @param {string} [to]
 * @param {string} [tz] - IANA outlet timezone
 * @returns {{from: string, to: string, start: Date, end: Date, tz: string}}
 */
function parseDateRange(from, to, tz) {
  const { getDateRange, dayKeyInTz } = require('./report-helpers');
  const valid = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
  if ((from && !valid(from)) || (to && !valid(to))) {
    const err = new Error('from/to must be YYYY-MM-DD dates');
    err.statusCode = 400;
    throw err;
  }
  const todayKey = dayKeyInTz(new Date(), tz);
  const toStr = to || todayKey;
  const fromStr = from || `${toStr.slice(0, 8)}01`;
  if (toStr < fromStr) {
    const err = new Error('to must be on or after from');
    err.statusCode = 400;
    throw err;
  }
  const spanDays = (Date.parse(`${toStr}T00:00:00Z`) - Date.parse(`${fromStr}T00:00:00Z`)) / 86400000 + 1;
  if (spanDays > 366) {
    const err = new Error('Date range too large: maximum 366 days per export');
    err.statusCode = 400;
    throw err;
  }
  const { start, end, tz: resolvedTz } = getDateRange(fromStr, toStr, tz);
  return { from: fromStr, to: toStr, start, end, tz: resolvedTz };
}

module.exports = {
  round2,
  toPaise,
  toMajor,
  GST_STATE_CODES,
  STATE_NAME_TO_CODE,
  normaliseGstin,
  isValidGstinFormat,
  stateCodeFromGstin,
  stateCodeFromValue,
  placeOfSupplyLabel,
  resolveSupplyType,
  splitTax,
  indianNumberWords,
  amountInWordsIndian,
  formatIndianNumber,
  csvCell,
  toCsv,
  parseDateRange,
};
