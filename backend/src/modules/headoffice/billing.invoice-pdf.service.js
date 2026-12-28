/**
 * @fileoverview Subscription (SaaS) invoice PDF (Batch 2A).
 *
 * Renders a SubscriptionInvoice record (usage rollup or upgrade purchase)
 * as an A4 PDF with pdfkit, reusing the GST invoice helpers for Indian
 * number formatting / amount-in-words. This is a billing document for the
 * platform subscription — not a restaurant GST tax invoice and not an
 * e-invoice (no IRN/QR). Seller GSTIN prints only when configured via
 * PLATFORM_GSTIN; otherwise the field is omitted rather than invented.
 *
 * @module modules/headoffice/billing.invoice-pdf.service
 */

const { getDbClient } = require('../../config/database');
const { NotFoundError } = require('../../utils/errors');
const { amountInWordsIndian, formatIndianNumber, round2 } = require('../reports/gst-common');

/**
 * Loads an invoice with lines + tenant, tenant-scoped unless super_admin.
 * @param {string} invoiceId
 * @param {string|null} headOfficeId - caller tenant (null = platform admin)
 * @returns {Promise<object>}
 */
async function loadInvoice(invoiceId, headOfficeId) {
  const prisma = getDbClient();
  const invoice = await prisma.subscriptionInvoice.findFirst({
    where: {
      id: invoiceId,
      is_deleted: false,
      ...(headOfficeId ? { head_office_id: headOfficeId } : {}),
    },
    include: {
      lines: { orderBy: { sort_order: 'asc' } },
      head_office: {
        select: {
          id: true, name: true, legal_name: true, contact_email: true,
          contact_phone: true, gstin: true,
        },
      },
      subscription: { select: { plan_name: true, status: true } },
    },
  });
  if (!invoice) throw new NotFoundError('Invoice not found');
  return invoice;
}

/**
 * Renders the invoice model to a PDF Buffer.
 * @param {object} invoice - loaded invoice (see loadInvoice)
 * @returns {Promise<Buffer>}
 */
function renderInvoicePdf(invoice) {
  const PDFDocument = require('pdfkit');
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', margin: 48 });
      const chunks = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const currency = invoice.currency || 'INR';
      const money = (n) => `${currency} ${formatIndianNumber(round2(n))}`;
      const platformName = process.env.PLATFORM_NAME || 'MSRM';
      const platformGstin = process.env.PLATFORM_GSTIN || null;

      doc.fontSize(18).font('Helvetica-Bold').text(platformName, { continued: false });
      doc.fontSize(11).font('Helvetica').text('Subscription Invoice');
      if (platformGstin) doc.text(`GSTIN: ${platformGstin}`);
      doc.moveDown();

      doc.fontSize(10);
      doc.text(`Invoice No: ${invoice.invoice_number}`);
      doc.text(`Billing period: ${invoice.billing_period}`);
      doc.text(`Type: ${invoice.invoice_kind === 'upgrade' ? 'Plan upgrade' : 'Usage'}`);
      doc.text(`Status: ${String(invoice.status).toUpperCase()}`);
      if (invoice.issued_at) doc.text(`Issued: ${new Date(invoice.issued_at).toDateString()}`);
      if (invoice.due_at) doc.text(`Due: ${new Date(invoice.due_at).toDateString()}`);
      if (invoice.paid_at) doc.text(`Paid: ${new Date(invoice.paid_at).toDateString()}`);
      doc.moveDown();

      doc.font('Helvetica-Bold').text('Billed to');
      doc.font('Helvetica');
      const ho = invoice.head_office || {};
      doc.text(ho.legal_name || ho.name || 'Restaurant');
      if (ho.gstin) doc.text(`GSTIN: ${ho.gstin}`);
      if (ho.contact_email) doc.text(ho.contact_email);
      doc.moveDown();

      // Line items
      doc.font('Helvetica-Bold');
      doc.text('Description', 48, doc.y, { width: 320, continued: true });
      doc.text('Qty', { width: 60, align: 'right', continued: true });
      doc.text('Amount', { width: 110, align: 'right' });
      doc.font('Helvetica');
      doc.moveTo(48, doc.y + 2).lineTo(547, doc.y + 2).stroke();
      doc.moveDown(0.5);

      const lines = invoice.lines && invoice.lines.length
        ? invoice.lines
        : [{ description: 'Subscription charges', quantity: 1, amount: invoice.subtotal }];
      for (const line of lines) {
        const y = doc.y;
        doc.text(String(line.description || ''), 48, y, { width: 320 });
        doc.text(String(line.quantity ?? 1), 368, y, { width: 60, align: 'right' });
        doc.text(money(line.amount), 428, y, { width: 110, align: 'right' });
        doc.moveDown(0.3);
      }

      doc.moveTo(48, doc.y + 2).lineTo(547, doc.y + 2).stroke();
      doc.moveDown(0.5);
      const totals = [
        ['Subtotal', invoice.subtotal],
        [`Tax (${Number(invoice.tax_percent || 0)}%)`, invoice.tax_amount],
      ];
      for (const [label, value] of totals) {
        const y = doc.y;
        doc.text(label, 368, y, { width: 60, align: 'right' });
        doc.text(money(value), 428, y, { width: 110, align: 'right' });
        doc.moveDown(0.3);
      }
      doc.font('Helvetica-Bold');
      const y = doc.y;
      doc.text('Total', 368, y, { width: 60, align: 'right' });
      doc.text(money(invoice.total), 428, y, { width: 110, align: 'right' });
      doc.font('Helvetica');
      doc.moveDown();

      if (currency === 'INR') {
        doc.text(`Amount in words: ${amountInWordsIndian(round2(invoice.total))}`);
        doc.moveDown();
      }
      if (invoice.razorpay_payment_id) {
        doc.text(`Payment reference: ${invoice.razorpay_payment_id}`);
      }
      doc.fontSize(8).fillColor('#666666')
        .text('Computer-generated subscription invoice. This is not an e-invoice (no IRN).');

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

/**
 * Tenant-scoped invoice PDF for download.
 * @param {string} invoiceId
 * @param {string|null} headOfficeId
 * @returns {Promise<{buffer:Buffer, filename:string}>}
 */
async function getInvoicePdf(invoiceId, headOfficeId) {
  const invoice = await loadInvoice(invoiceId, headOfficeId);
  const buffer = await renderInvoicePdf(invoice);
  return { buffer, filename: `${invoice.invoice_number}.pdf` };
}

module.exports = { loadInvoice, renderInvoicePdf, getInvoicePdf };
