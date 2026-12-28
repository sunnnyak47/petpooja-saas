/**
 * @fileoverview Batch 2A SaaS billing tests: trial->paid upgrade checkout
 * (server-derived amount, honest 503, signature + payment binding),
 * webhook amount binding + fail-closed signature, dunning grace write-block,
 * subscription invoice PDF.
 * @module tests/saas-billing.test
 */

const crypto = require('crypto');

const mockPlan = {
  id: 'plan-1', code: 'IN_PRO', name: 'Pro', region: 'IN', currency: 'INR',
  base_monthly_fee: 1499, tax_percent: 18, is_active: true, is_deleted: false,
};
const mockSubscription = {
  id: 'sub-1', head_office_id: 'ho-1', plan_id: 'plan-trial', plan_name: 'IN_TRIAL',
  status: 'trial', trial_ends_at: new Date(Date.now() + 86400000), is_deleted: false,
};
let mockInvoiceStore = null;
const mockAuditCreate = jest.fn(async () => ({}));
const mockSubUpdate = jest.fn(async ({ data }) => { Object.assign(mockSubscription, data); return mockSubscription; });

jest.mock('../src/config/database', () => ({
  getDbClient: () => ({
    billingPlan: {
      findFirst: jest.fn(async ({ where }) => (where.code === mockPlan.code ? mockPlan : null)),
      findMany: jest.fn(async () => [mockPlan]),
    },
    headOffice: { findFirst: jest.fn(async () => ({ region: 'IN', currency: 'INR' })) },
    subscription: {
      findFirst: jest.fn(async () => mockSubscription),
      update: mockSubUpdate,
    },
    subscriptionInvoice: {
      findFirst: jest.fn(async ({ where }) => {
        if (!mockInvoiceStore) return null;
        if (where.id && where.id !== mockInvoiceStore.id) return null;
        if (where.head_office_id && where.head_office_id !== mockInvoiceStore.head_office_id) return null;
        return mockInvoiceStore;
      }),
      create: jest.fn(async ({ data }) => {
        mockInvoiceStore = {
          id: 'inv-1', ...data,
          lines: (data.lines?.create || []).map((l, i) => ({ id: `line-${i}`, ...l })),
          head_office: { id: 'ho-1', name: 'Test Restaurant', legal_name: null, contact_email: 'a@b.c', gstin: null },
        };
        delete mockInvoiceStore.lines.create;
        return mockInvoiceStore;
      }),
      update: jest.fn(async ({ data }) => { Object.assign(mockInvoiceStore, data); return mockInvoiceStore; }),
    },
    subscriptionInvoiceLine: {
      deleteMany: jest.fn(async () => ({})),
      create: jest.fn(async () => ({})),
    },
    auditLog: { create: mockAuditCreate },
    $transaction: jest.fn(async (fn) => fn({
      subscriptionInvoice: {
        update: jest.fn(async ({ data }) => { Object.assign(mockInvoiceStore, data); return mockInvoiceStore; }),
      },
      subscriptionInvoiceLine: {
        deleteMany: jest.fn(async () => ({})),
        create: jest.fn(async () => ({})),
      },
      subscription: { update: mockSubUpdate },
      auditLog: { create: mockAuditCreate },
    })),
  }),
}));

const upgrade = require('../src/modules/headoffice/billing.upgrade.service');
const collection = require('../src/modules/headoffice/billing.collection.service');
const invoicePdf = require('../src/modules/headoffice/billing.invoice-pdf.service');
const { evaluateSubscription } = require('../src/middleware/planLimit.middleware');

beforeEach(() => {
  jest.clearAllMocks();
  mockInvoiceStore = null;
  mockSubscription.status = 'trial';
  mockSubscription.plan_id = 'plan-trial';
  delete process.env.RAZORPAY_KEY_ID;
  delete process.env.RAZORPAY_KEY_SECRET;
  delete process.env.RAZORPAY_WEBHOOK_SECRET;
  global.fetch = jest.fn();
});

describe('priceForPlan', () => {
  test('base + GST, server-derived', () => {
    expect(upgrade.priceForPlan(mockPlan)).toEqual({
      subtotal: 1499, taxPercent: 18, taxAmount: 269.82, total: 1768.82, currency: 'INR',
    });
  });
});

describe('createUpgradeCheckout', () => {
  test('unconfigured Razorpay → 503 with invoice record, no fake order', async () => {
    await expect(upgrade.createUpgradeCheckout({
      headOfficeId: 'ho-1', planCode: 'IN_PRO', actorId: 'u1',
    })).rejects.toMatchObject({ statusCode: 503 });
    expect(mockInvoiceStore.invoice_kind).toBe('upgrade');
    expect(Number(mockInvoiceStore.total)).toBe(1768.82);
    expect(mockInvoiceStore.razorpay_order_id).toBeUndefined();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('configured → Razorpay order for exact server amount', async () => {
    process.env.RAZORPAY_KEY_ID = 'rzp_test_x';
    process.env.RAZORPAY_KEY_SECRET = 'secret-x';
    global.fetch.mockResolvedValue({
      ok: true, json: async () => ({ id: 'order_123' }),
    });
    const res = await upgrade.createUpgradeCheckout({
      headOfficeId: 'ho-1', planCode: 'IN_PRO', actorId: 'u1',
    });
    expect(res.razorpay_order_id).toBe('order_123');
    expect(res.amount).toBe(1768.82);
    const sentBody = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(sentBody.amount).toBe(176882);
    expect(sentBody.currency).toBe('INR');
  });
});

describe('verifyUpgradePayment', () => {
  async function setupCheckout() {
    process.env.RAZORPAY_KEY_ID = 'rzp_test_x';
    process.env.RAZORPAY_KEY_SECRET = 'secret-x';
    global.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'order_123' }) });
    await upgrade.createUpgradeCheckout({ headOfficeId: 'ho-1', planCode: 'IN_PRO' });
  }
  const sign = (orderId, paymentId) => crypto.createHmac('sha256', 'secret-x')
    .update(`${orderId}|${paymentId}`).digest('hex');

  test('valid signature + captured exact amount → plan switch, trial ended, audit', async () => {
    await setupCheckout();
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        id: 'pay_1', order_id: 'order_123', amount: 176882, currency: 'INR', status: 'captured',
      }),
    });
    const invoice = await upgrade.verifyUpgradePayment({
      headOfficeId: 'ho-1', invoiceId: 'inv-1',
      razorpayOrderId: 'order_123', razorpayPaymentId: 'pay_1',
      razorpaySignature: sign('order_123', 'pay_1'),
    });
    expect(invoice.status).toBe('paid');
    expect(mockSubscription.status).toBe('active');
    expect(mockSubscription.plan_id).toBe('plan-1');
    expect(mockSubscription.trial_ends_at).toBeNull();
    expect(mockAuditCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ action: 'SUBSCRIPTION_UPGRADED' }),
    }));
  });

  test('bad signature rejected before any activation', async () => {
    await setupCheckout();
    await expect(upgrade.verifyUpgradePayment({
      headOfficeId: 'ho-1', invoiceId: 'inv-1',
      razorpayOrderId: 'order_123', razorpayPaymentId: 'pay_1',
      razorpaySignature: 'deadbeef',
    })).rejects.toThrow(/signature/);
    expect(mockSubscription.status).toBe('trial');
  });

  test('amount mismatch (paid less) rejected', async () => {
    await setupCheckout();
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        id: 'pay_1', order_id: 'order_123', amount: 100, currency: 'INR', status: 'captured',
      }),
    });
    await expect(upgrade.verifyUpgradePayment({
      headOfficeId: 'ho-1', invoiceId: 'inv-1',
      razorpayOrderId: 'order_123', razorpayPaymentId: 'pay_1',
      razorpaySignature: sign('order_123', 'pay_1'),
    })).rejects.toThrow(/does not match/);
    expect(mockSubscription.status).toBe('trial');
  });

  test('cross-tenant invoice id → not found', async () => {
    await setupCheckout();
    await expect(upgrade.verifyUpgradePayment({
      headOfficeId: 'ho-other', invoiceId: 'inv-1',
      razorpayOrderId: 'order_123', razorpayPaymentId: 'pay_1',
      razorpaySignature: sign('order_123', 'pay_1'),
    })).rejects.toThrow(/not found/i);
  });
});

describe('collection webhook + payment link honesty', () => {
  test('webhook signature fails closed without secret', () => {
    expect(collection.verifyWebhookSignature('abc', '{}')).toBe(false);
  });

  test('webhook amount mismatch does not mark paid', async () => {
    mockInvoiceStore = {
      id: 'inv-9', invoice_number: 'MSRM-1', head_office_id: 'ho-1',
      subscription_id: 'sub-1', total: 1768.82, currency: 'INR',
      status: 'issued', invoice_kind: 'usage', razorpay_order_id: 'plink_1',
    };
    const res = await collection.handleWebhookEvent({
      event: 'payment_link.paid',
      payload: {
        payment_link: { entity: { id: 'plink_1', amount: 100, currency: 'INR', notes: { invoice_id: 'inv-9' } } },
        payment: { entity: { id: 'pay_9' } },
      },
    });
    expect(res).toEqual({ handled: false, reason: 'amount_mismatch' });
    expect(mockInvoiceStore.status).toBe('issued');
  });

  test('payment link without keys → 503, no mock link', async () => {
    mockInvoiceStore = {
      id: 'inv-9', invoice_number: 'MSRM-1', head_office_id: 'ho-1',
      total: 100, currency: 'INR', status: 'issued', invoice_kind: 'usage',
    };
    await expect(collection.createPaymentLink('inv-9'))
      .rejects.toMatchObject({ statusCode: 503 });
  });
});

describe('dunning grace write-block (evaluateSubscription)', () => {
  const past = new Date(Date.now() - 86400000);
  const future = new Date(Date.now() + 86400000);
  test('past_due within grace allows writes; after grace blocks', () => {
    expect(evaluateSubscription({ status: 'past_due', grace_until: future }).blocked).toBe(false);
    expect(evaluateSubscription({ status: 'past_due', grace_until: past }))
      .toMatchObject({ blocked: true, code: 'SUBSCRIPTION_PAST_DUE' });
  });
  test('grace state blocks once window elapsed (cron-independent)', () => {
    expect(evaluateSubscription({ status: 'grace', grace_until: future }).blocked).toBe(false);
    expect(evaluateSubscription({ status: 'grace', grace_until: past }).blocked).toBe(true);
  });
  test('suspended blocks; active/trial-in-window allow', () => {
    expect(evaluateSubscription({ status: 'suspended' }).blocked).toBe(true);
    expect(evaluateSubscription({ status: 'active' }).blocked).toBe(false);
    expect(evaluateSubscription({ status: 'trial', trial_ends_at: future }).blocked).toBe(false);
  });
});

describe('subscription invoice PDF', () => {
  test('renders a real PDF buffer', async () => {
    const buffer = await invoicePdf.renderInvoicePdf({
      invoice_number: 'MSRM-202612-UABC123', billing_period: '2026-12',
      invoice_kind: 'upgrade', status: 'paid', currency: 'INR',
      subtotal: 1499, tax_percent: 18, tax_amount: 269.82, total: 1768.82,
      issued_at: new Date(), paid_at: new Date(), razorpay_payment_id: 'pay_1',
      lines: [{ description: 'Pro plan — monthly mockSubscription', quantity: 1, amount: 1499 }],
      head_office: { name: 'Test Restaurant', contact_email: 'a@b.c' },
    });
    expect(buffer.slice(0, 4).toString()).toBe('%PDF');
    expect(buffer.length).toBeGreaterThan(1000);
  });
});
