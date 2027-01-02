/**
 * @fileoverview Add Batch 1C tests: QR guest status/pay-at-table + WhatsApp bill.
 *  - Guest token: unguessable HMAC, scoped to one order/outlet, expiry,
 *    tamper rejection, sanitised view (no tenant/internal leak)
 *  - Pay-at-table: amount bound to DB bill (guest supplies none), honest
 *    503 without Razorpay keys, pending order not payable, verify settles
 *    via processPayment only after a valid signature
 *  - WhatsApp bill: Meta API send when configured (mock fetch), honest
 *    not-configured + wa.me fallback, Meta rejection fallback, tenant scope
 * No real network/messages/payments: fetch is mocked throughout.
 * @module tests/qr-guest-whatsapp-bill.test
 */

process.env.JWT_SECRET = 'test-guest-token-secret-0123456789';
delete process.env.GUEST_ORDER_TOKEN_SECRET;

const crypto = require('crypto');

const OUTLET_A = '11111111-1111-4111-8111-111111111111';
const OUTLET_B = '99999999-9999-4999-8999-999999999999';
const HO_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORDER_ID = '44444444-4444-4444-8444-444444444441';

const mockDb = { order: null };
const mockProcessPayment = jest.fn(async () => ({ payment: { id: 'pay-record-1' } }));
const mockCreateOrder = jest.fn();

jest.mock('../src/config/database', () => ({
  getDbClient: () => ({
    order: {
      // Honours the where clause so outlet scoping is really exercised.
      findFirst: jest.fn(async ({ where }) => {
        if (!mockDb.order) return null;
        if (where.id && where.id !== mockDb.order.id) return null;
        if (where.outlet_id && where.outlet_id !== mockDb.order.outlet_id) return null;
        return mockDb.order;
      }),
    },
    payment: {
      aggregate: jest.fn(async () => ({
        _sum: { amount: (mockDb.order.payments || []).reduce((s, p) => s + Number(p.amount), 0) },
      })),
    },
    table: { findFirst: jest.fn(async () => null) },
  }),
}));
jest.mock('../src/socket/index', () => ({ getIO: () => null }));
jest.mock('../src/modules/notifications/push.service', () => ({
  sendToOutlet: jest.fn(async () => {}),
}));
jest.mock('../src/modules/orders/order.service', () => ({
  createOrder: (...args) => mockCreateOrder(...args),
  processPayment: (...args) => mockProcessPayment(...args),
  generateKOT: jest.fn(async () => {}),
  cancelOrder: jest.fn(async () => {}),
}));
jest.mock('bcrypt', () => ({
  hash: jest.fn(async () => 'hashed'),
  compare: jest.fn(async () => true),
}));

const guestService = require('../src/modules/online-orders/guest-order.service');
const onlineOrderService = require('../src/modules/online-orders/online-order.service');
const whatsappBill = require('../src/modules/integrations/whatsapp-bill.service');

function makeOrder(overrides = {}) {
  return {
    id: ORDER_ID,
    outlet_id: OUTLET_A,
    order_number: 'ORD-1001',
    invoice_number: 'INV-1001',
    status: 'billed',
    is_paid: false,
    customer_name: 'Guest One',
    customer_phone: '9876543210',
    staff_id: 'staff-secret-id',
    subtotal: 500, discount_amount: 0, cgst: 12.5, sgst: 12.5, igst: 0,
    total_tax: 25, round_off: 0, grand_total: 525,
    created_at: new Date('2026-12-28T10:00:00Z'),
    cancelled_at: null,
    order_items: [{
      name: 'Paneer Tikka', variant_name: null, quantity: 2,
      unit_price: 250, item_total: 500, status: 'served', addons: [],
      created_at: new Date('2026-12-28T10:00:00Z'),
    }],
    outlet: {
      name: 'Test Dhaba', address_line1: '1 Main Rd', address_line2: null,
      city: 'Ludhiana', phone: '0161000000', gstin: '03ABCDE1234F1Z5',
      currency: 'INR', bill_footer: null, head_office_id: HO_A,
    },
    table: { table_number: 'T4' },
    status_history: [
      { to_status: 'pending', created_at: new Date('2026-12-28T10:00:00Z') },
      { to_status: 'created', created_at: new Date('2026-12-28T10:02:00Z') },
    ],
    payments: [],
    ...overrides,
  };
}

const savedEnv = { ...process.env };
beforeEach(() => {
  jest.clearAllMocks();
  mockDb.order = makeOrder();
  process.env.JWT_SECRET = 'test-guest-token-secret-0123456789';
  delete process.env.RAZORPAY_KEY_ID;
  delete process.env.RAZORPAY_KEY_SECRET;
  delete process.env.WHATSAPP_META_TOKEN;
  delete process.env.WHATSAPP_PHONE_NUMBER_ID;
  delete process.env.WHATSAPP_TOKEN;
  delete process.env.WHATSAPP_PHONE_ID;
});
afterAll(() => { process.env = savedEnv; });

/* ── Guest token + status ─────────────────────────────────────────────── */

describe('guest token scoping', () => {
  test('minted token verifies back to exactly that order/outlet', () => {
    const token = guestService.mintGuestToken(ORDER_ID, OUTLET_A);
    expect(token).toBeTruthy();
    expect(token).not.toContain(ORDER_ID);
    const verified = guestService.verifyGuestToken(token);
    expect(verified.orderId).toBe(ORDER_ID);
    expect(verified.outletId).toBe(OUTLET_A);
    expect(verified.expiresAt).toBeGreaterThan(Date.now());
  });

  test('tampered payload or signature is rejected', () => {
    const token = guestService.mintGuestToken(ORDER_ID, OUTLET_A);
    const [payload, sig] = token.split('.');
    const forgedPayload = Buffer.from(JSON.stringify({
      v: 1, oid: ORDER_ID, out: OUTLET_B, exp: Date.now() + 3600e3, nonce: 'x',
    })).toString('base64url');
    expect(() => guestService.verifyGuestToken(`${forgedPayload}.${sig}`)).toThrow(/invalid or has expired/);
    expect(() => guestService.verifyGuestToken(`${payload}.${sig.slice(0, -2)}aa`)).toThrow(/invalid or has expired/);
    expect(() => guestService.verifyGuestToken('not-a-token')).toThrow(/invalid or has expired/);
    expect(() => guestService.verifyGuestToken('')).toThrow(/invalid or has expired/);
  });

  test('expired token is rejected', () => {
    const token = guestService.mintGuestToken(ORDER_ID, OUTLET_A, Date.now() - 25 * 3600e3);
    expect(() => guestService.verifyGuestToken(token)).toThrow(/invalid or has expired/);
  });

  test('token for another outlet cannot read this order (no cross-tenant leak)', async () => {
    const foreignToken = guestService.mintGuestToken(ORDER_ID, OUTLET_B);
    await expect(guestService.getGuestOrderStatus(foreignToken)).rejects.toThrow(/Order not found/);
  });

  test('status view has timeline + bill and leaks no internal fields', async () => {
    const token = guestService.mintGuestToken(ORDER_ID, OUTLET_A);
    const view = await guestService.getGuestOrderStatus(token);
    expect(view.order_number).toBe('ORD-1001');
    expect(view.status).toBe('billed');
    expect(view.bill.grand_total).toBe(525);
    expect(view.amount_due).toBe(525);
    expect(view.can_pay).toBe(true);
    expect(view.items).toHaveLength(1);
    const billed = view.timeline.find((s) => s.status === 'billed');
    const pending = view.timeline.find((s) => s.status === 'pending');
    expect(billed.state).toBe('current');
    expect(pending.state).toBe('done');
    expect(pending.at).toBeTruthy();
    const serialised = JSON.stringify(view);
    expect(serialised).not.toContain('9876543210'); // customer phone
    expect(serialised).not.toContain('staff-secret-id');
    expect(serialised).not.toContain(OUTLET_A);
    expect(serialised).not.toContain(HO_A);
    expect(serialised).not.toContain(ORDER_ID);
  });

  test('QR place-order response carries the guest token + status path', async () => {
    mockCreateOrder.mockResolvedValue({ id: ORDER_ID, order_number: 'ORD-1001', total_amount: 525 });
    const placed = await onlineOrderService.placeCustomerOrder({
      outlet_id: OUTLET_A, customer_name: 'Guest One', customer_phone: '9876543210',
      items: [{ menu_item_id: '22222222-2222-4222-8222-222222222222', quantity: 2 }],
    });
    expect(placed.guest_token).toBeTruthy();
    expect(placed.guest_status_path).toContain('/order-status?token=');
    expect(guestService.verifyGuestToken(placed.guest_token).orderId).toBe(ORDER_ID);
  });
});

/* ── Pay at table ─────────────────────────────────────────────────────── */

describe('guest pay-at-table', () => {
  test('missing Razorpay keys -> honest 503, no mock checkout', async () => {
    const token = guestService.mintGuestToken(ORDER_ID, OUTLET_A);
    await expect(guestService.createGuestPayment(token))
      .rejects.toMatchObject({ statusCode: 503, message: expect.stringMatching(/not configured/) });
  });

  test('amount is bound to the DB bill minus tenders (guest supplies none)', async () => {
    process.env.RAZORPAY_KEY_ID = 'rzp_test_dummy';
    process.env.RAZORPAY_KEY_SECRET = 'dummy-secret';
    mockDb.order = makeOrder({ payments: [{ amount: 125, method: 'cash', processed_at: new Date() }] });
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'order_rzp_9', amount: 40000, currency: 'INR', receipt: ORDER_ID, status: 'created' }),
    });
    const token = guestService.mintGuestToken(ORDER_ID, OUTLET_A);
    const result = await guestService.createGuestPayment(token);
    expect(result.amount_due).toBe(400);
    const sentBody = JSON.parse(fetchSpy.mock.calls[0][1].body);
    expect(sentBody.amount).toBe(40000); // ₹525 − ₹125 tendered, in paise
    expect(sentBody.notes.order_id).toBe(ORDER_ID);
    fetchSpy.mockRestore();
  });

  test('unconfirmed (pending) and already-paid orders cannot start payment', async () => {
    process.env.RAZORPAY_KEY_ID = 'rzp_test_dummy';
    process.env.RAZORPAY_KEY_SECRET = 'dummy-secret';
    const token = guestService.mintGuestToken(ORDER_ID, OUTLET_A);
    mockDb.order = makeOrder({ status: 'pending' });
    await expect(guestService.createGuestPayment(token)).rejects.toThrow(/not confirmed yet/);
    mockDb.order = makeOrder({ is_paid: true });
    await expect(guestService.createGuestPayment(token)).rejects.toThrow(/already paid/);
  });

  test('verify: bad signature never settles; valid signature settles server amount', async () => {
    process.env.RAZORPAY_KEY_ID = 'rzp_test_dummy';
    process.env.RAZORPAY_KEY_SECRET = 'dummy-secret';
    const token = guestService.mintGuestToken(ORDER_ID, OUTLET_A);
    await expect(guestService.verifyGuestPayment(token, {
      razorpay_order_id: 'order_rzp_9', razorpay_payment_id: 'pay_9', razorpay_signature: 'bogus',
    })).rejects.toThrow(/verification failed/);
    expect(mockProcessPayment).not.toHaveBeenCalled();

    const signature = crypto.createHmac('sha256', 'dummy-secret')
      .update('order_rzp_9|pay_9').digest('hex');
    const result = await guestService.verifyGuestPayment(token, {
      razorpay_order_id: 'order_rzp_9', razorpay_payment_id: 'pay_9', razorpay_signature: signature,
    });
    expect(result.verified).toBe(true);
    expect(result.amount_paid).toBe(525);
    // processPayment re-verifies the captured gateway payment + records it.
    expect(mockProcessPayment).toHaveBeenCalledWith(
      ORDER_ID,
      expect.objectContaining({ method: 'upi_razorpay', amount: 525, razorpay_payment_id: 'pay_9' }),
      null,
      OUTLET_A
    );
  });
});

/* ── WhatsApp bill ────────────────────────────────────────────────────── */

describe('WhatsApp bill (Meta API, never Baileys)', () => {
  const cashier = { role: 'cashier', outlet_id: OUTLET_A };

  test('unconfigured -> honest not-configured + wa.me fallback, no fetch', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch');
    const result = await whatsappBill.sendWhatsAppBill({ orderId: ORDER_ID, caller: cashier });
    expect(result.configured).toBe(false);
    expect(result.sent).toBe(false);
    expect(result.channel).toBe('wa_me_fallback');
    expect(result.wa_me_url).toContain('https://wa.me/919876543210?text=');
    expect(decodeURIComponent(result.wa_me_url)).toContain('ORD-1001');
    expect(decodeURIComponent(result.wa_me_url)).toContain('₹525.00');
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  test('configured -> Meta template send with bill params, token not returned', async () => {
    process.env.WHATSAPP_META_TOKEN = 'meta-dummy-token';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '1234567890';
    process.env.WHATSAPP_BILL_TEMPLATE = 'bill_receipt';
    const fetchImpl = jest.fn(async () => ({
      ok: true, status: 200,
      json: async () => ({ messages: [{ id: 'wamid.123' }] }),
    }));
    const result = await whatsappBill.sendWhatsAppBill({ orderId: ORDER_ID, caller: cashier, fetchImpl });
    expect(result.sent).toBe(true);
    expect(result.channel).toBe('meta_whatsapp_api');
    expect(result.message_id).toBe('wamid.123');
    expect(JSON.stringify(result)).not.toContain('meta-dummy-token');
    const [url, opts] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://graph.facebook.com/v21.0/1234567890/messages');
    expect(opts.headers.Authorization).toBe('Bearer meta-dummy-token');
    const body = JSON.parse(opts.body);
    expect(body.messaging_product).toBe('whatsapp');
    expect(body.to).toBe('919876543210');
    expect(body.template.name).toBe('bill_receipt');
    const params = body.template.components[0].parameters.map((p) => p.text);
    expect(params).toEqual(['Test Dhaba', 'ORD-1001', '₹525.00', '₹525.00 due']);
  });

  test('Meta rejection -> sent:false with wa.me fallback (no fake success)', async () => {
    process.env.WHATSAPP_META_TOKEN = 'meta-dummy-token';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '1234567890';
    const fetchImpl = jest.fn(async () => ({
      ok: false, status: 400,
      json: async () => ({ error: { message: 'Template name does not exist' } }),
    }));
    const result = await whatsappBill.sendWhatsAppBill({ orderId: ORDER_ID, caller: cashier, fetchImpl });
    expect(result.configured).toBe(true);
    expect(result.sent).toBe(false);
    expect(result.message).toMatch(/rejected by Meta/);
    expect(result.wa_me_url).toContain('https://wa.me/');
  });

  test('staff from another outlet gets 404 (Batch 3A); owner of the chain allowed', async () => {
    await expect(whatsappBill.sendWhatsAppBill({
      orderId: ORDER_ID, caller: { role: 'cashier', outlet_id: OUTLET_B },
    })).rejects.toMatchObject({ statusCode: 404 });
    await expect(whatsappBill.sendWhatsAppBill({
      orderId: ORDER_ID, caller: { role: 'owner', head_office_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
    })).rejects.toMatchObject({ statusCode: 404 });
    const ok = await whatsappBill.sendWhatsAppBill({
      orderId: ORDER_ID, caller: { role: 'owner', head_office_id: HO_A },
    });
    expect(ok.order_number).toBe('ORD-1001');
  });

  test('explicit phone overrides order phone; missing phone is a 400', async () => {
    const result = await whatsappBill.sendWhatsAppBill({
      orderId: ORDER_ID, phone: '9812345678', caller: cashier,
    });
    expect(result.sent_to).toBe('919812345678');
    mockDb.order = makeOrder({ customer_phone: null });
    await expect(whatsappBill.sendWhatsAppBill({ orderId: ORDER_ID, caller: cashier }))
      .rejects.toThrow(/valid customer WhatsApp number/);
  });
});
