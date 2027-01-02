/**
 * Batch 2 (M-P1-5): refunds — partial/full, over/double-refund impossible,
 * role/PIN gate, Razorpay gateway rail with honest failure rollback,
 * idempotency, loyalty clawback.
 */
const { processRefund } = require('../src/modules/orders/refund.service');
const { getPaymentTotals } = require('../src/modules/orders/payment-totals');

const OUTLET = '11111111-1111-4111-8111-111111111111';
const MANAGER = { id: 'mgr-1', role: 'manager', outlet_id: OUTLET };
const CASHIER = { id: 'cash-1', role: 'cashier', outlet_id: OUTLET };

function makeDb({ order = {}, payments = [], refunds = [] } = {}) {
  const db = {
    orderRow: {
      id: 'order-1', outlet_id: OUTLET, status: 'paid', is_paid: true,
      grand_total: 1000, refunded_amount: 0, customer_id: null,
      loyalty_points_used: 0, outlet: { head_office_id: 'ho-1' }, ...order,
    },
    payments: payments.map((p, i) => ({
      id: `pay-${i + 1}`, order_id: 'order-1', outlet_id: OUTLET,
      status: 'success', refund_amount: 0, is_deleted: false,
      created_at: new Date(2026, 0, 1, 0, i), ...p,
    })),
    refunds: [...refunds],
    audits: [],
    loyalty: { id: 'loy-1', customer_id: 'cust-1', current_balance: 100 },
    loyaltyTxns: [],
  };
  let seq = 0;
  const client = {
    order: {
      findFirst: async () => db.orderRow,
      update: async ({ data }) => { Object.assign(db.orderRow, data); return db.orderRow; },
    },
    payment: {
      findMany: async () => db.payments.filter((p) => !p.is_deleted),
      findFirst: async ({ where }) => db.payments.find((p) => p.id === where.id) || null,
      create: async ({ data }) => {
        const row = { id: `pay-new-${++seq}`, is_deleted: false, refund_amount: 0, created_at: new Date(), ...data };
        db.payments.push(row); return row;
      },
      update: async ({ where, data }) => {
        const row = db.payments.find((p) => p.id === where.id);
        Object.assign(row, data); return row;
      },
    },
    refund: {
      findMany: async ({ where }) => db.refunds.filter((r) => !r.is_deleted
        && (!where.status?.in || where.status.in.includes(r.status))),
      findFirst: async ({ where }) => db.refunds.find((r) => !r.is_deleted
        && r.outlet_id === where.outlet_id && r.idempotency_key === where.idempotency_key) || null,
      create: async ({ data }) => {
        const row = { id: `rfnd-${++seq}`, is_deleted: false, ...data };
        db.refunds.push(row); return row;
      },
      update: async ({ where, data }) => {
        const row = db.refunds.find((r) => r.id === where.id);
        Object.assign(row, data); return row;
      },
    },
    auditLog: { create: async ({ data }) => { db.audits.push(data); return data; } },
    loyaltyPoints: {
      findFirst: async () => db.loyalty,
      update: async ({ data }) => {
        db.loyalty.current_balance += data.current_balance.increment;
        return db.loyalty;
      },
    },
    loyaltyTransaction: {
      findMany: async () => db.loyaltyTxns.filter((t) => t.type === 'earn'),
      create: async ({ data }) => { db.loyaltyTxns.push(data); return data; },
    },
    $queryRawUnsafe: jest.fn(async () => [{ id: 'order-1' }]),
    $transaction: async (fn) => fn(client),
  };
  return { db, client };
}

const cashPaid = [{ method: 'cash', amount: 1000 }];

describe('manual refunds', () => {
  test('partial refund: status stays paid, balance tracked, audit written', async () => {
    const { db, client } = makeDb({ payments: cashPaid });
    const result = await processRefund({
      orderId: 'order-1',
      data: { refund_amount: 250, reason: 'wrong item', method: 'cash' },
      actor: MANAGER,
    }, { prisma: client });
    expect(result).toMatchObject({
      amount_refunded_total: 250, refundable_remaining: 750, full_refund: false, order_status: 'paid',
    });
    expect(db.orderRow.refunded_amount).toBe(250);
    expect(db.payments.some((p) => p.amount === -250 && p.status === 'refunded')).toBe(true);
    expect(db.audits.map((a) => a.action)).toContain('REFUND_PROCESSED');
  });

  test('full refund flips status; a second refund is impossible', async () => {
    const { db, client } = makeDb({ payments: cashPaid });
    const result = await processRefund({
      orderId: 'order-1',
      data: { refund_amount: 1000, reason: 'customer request' },
      actor: MANAGER,
    }, { prisma: client });
    expect(result.full_refund).toBe(true);
    expect(db.orderRow.status).toBe('refunded');
    await expect(processRefund({
      orderId: 'order-1',
      data: { refund_amount: 1, reason: 'again please' },
      actor: MANAGER,
    }, { prisma: client })).rejects.toThrow(/exceeds refundable balance 0/);
  });

  test('over-refund and zero refund rejected; cap is amount PAID not grand total', async () => {
    const { client } = makeDb({
      order: { status: 'billed', is_paid: false, grand_total: 1000 },
      payments: [{ method: 'cash', amount: 400 }],
    });
    await expect(processRefund({
      orderId: 'order-1', data: { refund_amount: 401, reason: 'too much' }, actor: MANAGER,
    }, { prisma: client })).rejects.toThrow(/exceeds refundable balance 400/);
    await expect(processRefund({
      orderId: 'order-1', data: { refund_amount: 0, reason: 'zero test' }, actor: MANAGER,
    }, { prisma: client })).rejects.toThrow(/greater than zero/);
    // Refunding the tender on an unpaid bill is allowed and re-opens balance.
    const ok = await processRefund({
      orderId: 'order-1', data: { refund_amount: 400, reason: 'guest left' }, actor: MANAGER,
    }, { prisma: client });
    expect(ok.refundable_remaining).toBe(0);
    const totals = await getPaymentTotals(client, 'order-1');
    expect(totals).toMatchObject({ paid: 400, refunded: 400, net: 0 });
  });

  test('cashier needs manager PIN; PIN authorises and is audited', async () => {
    const { db, client } = makeDb({ payments: cashPaid });
    await expect(processRefund({
      orderId: 'order-1', data: { refund_amount: 100, reason: 'quality issue' }, actor: CASHIER,
    }, { prisma: client })).rejects.toThrow(/manager\/owner role or a manager PIN/);
    const result = await processRefund({
      orderId: 'order-1',
      data: { refund_amount: 100, reason: 'quality issue', manager_pin: '1234' },
      actor: CASHIER,
    }, { prisma: client, authorizePin: async () => ({ user_id: 'mgr-9' }) });
    expect(result.refund.authorized_by).toBe('mgr-9');
    expect(db.audits[0].new_values.authorized_by).toBe('mgr-9');
  });

  test('idempotency key replays instead of double-refunding', async () => {
    const { db, client } = makeDb({ payments: cashPaid });
    const args = {
      orderId: 'order-1',
      data: { refund_amount: 300, reason: 'overcharge', idempotency_key: 'key-1' },
      actor: MANAGER,
    };
    const first = await processRefund(args, { prisma: client });
    const second = await processRefund(args, { prisma: client });
    expect(second.idempotent_replay).toBe(true);
    expect(second.refund.id).toBe(first.refund.id);
    expect(db.refunds).toHaveLength(1);
    expect(db.orderRow.refunded_amount).toBe(300);
  });

  test('cross-outlet actor gets 404 (Batch 3A: no existence leak)', async () => {
    const { client } = makeDb({ payments: cashPaid });
    await expect(processRefund({
      orderId: 'order-1', data: { refund_amount: 10, reason: 'nope nope' },
      actor: { id: 'x', role: 'manager', outlet_id: 'other-outlet' },
    }, { prisma: client })).rejects.toMatchObject({ statusCode: 404 });
  });

  test('loyalty earned points clawed back proportionally, redeemed returned on full', async () => {
    const { db, client } = makeDb({
      order: { customer_id: 'cust-1', loyalty_points_used: 50 },
      payments: cashPaid,
    });
    db.loyaltyTxns.push({ type: 'earn', points: 100, order_id: 'order-1' });
    await processRefund({
      orderId: 'order-1', data: { refund_amount: 500, reason: 'half back' }, actor: MANAGER,
    }, { prisma: client });
    expect(db.loyalty.current_balance).toBe(50); // 100 - 50 clawback
    await processRefund({
      orderId: 'order-1', data: { refund_amount: 500, reason: 'rest back' }, actor: MANAGER,
    }, { prisma: client });
    // second half: claw 50 more, return 50 redeemed -> net 50
    expect(db.loyalty.current_balance).toBe(50);
  });
});

describe('Razorpay gateway refunds', () => {
  const gatewayPaid = [{
    method: 'upi_razorpay', amount: 1000, transaction_id: 'pay_ABC123',
    gateway_response: { gateway: 'razorpay', razorpay_payment_id: 'pay_ABC123' },
  }];

  test('original-method refund goes through Razorpay API and records everything', async () => {
    const { db, client } = makeDb({ payments: gatewayPaid });
    const razorpayRefund = jest.fn(async () => ({ id: 'rfnd_GW1', status: 'processed', amount: 40000 }));
    const result = await processRefund({
      orderId: 'order-1',
      data: { refund_amount: 400, reason: 'quality issue', idempotency_key: 'gw-key' },
      actor: MANAGER,
    }, { prisma: client, razorpayRefund });
    expect(razorpayRefund).toHaveBeenCalledWith('pay_ABC123', 400, 'quality issue', { idempotencyKey: 'gw-key' });
    expect(result.refund).toMatchObject({ status: 'processed', gateway_refund_id: 'rfnd_GW1' });
    expect(db.payments.some((p) => p.amount === -400 && p.transaction_id === 'rfnd_GW1')).toBe(true);
    expect(db.payments[0].refund_amount).toBe(400);
  });

  test('gateway failure rolls the reservation back — money refundable again, no fake success', async () => {
    const { db, client } = makeDb({ payments: gatewayPaid });
    const razorpayRefund = jest.fn(async () => { throw new Error('gateway down'); });
    await expect(processRefund({
      orderId: 'order-1', data: { refund_amount: 1000, reason: 'full back' }, actor: MANAGER,
    }, { prisma: client, razorpayRefund })).rejects.toThrow(/Razorpay refund failed/);
    expect(db.refunds[0].status).toBe('failed');
    expect(db.orderRow.refunded_amount).toBe(0);
    expect(db.orderRow.status).toBe('paid');
    expect(db.payments[0].refund_amount).toBe(0);
    const totals = await getPaymentTotals(client, 'order-1');
    expect(totals.refunded).toBe(0);
  });

  test('unconfigured Razorpay is an honest 503 before any DB write', async () => {
    const { db, client } = makeDb({ payments: gatewayPaid });
    const prevId = process.env.RAZORPAY_KEY_ID;
    const prevSecret = process.env.RAZORPAY_KEY_SECRET;
    delete process.env.RAZORPAY_KEY_ID;
    delete process.env.RAZORPAY_KEY_SECRET;
    try {
      await expect(processRefund({
        orderId: 'order-1', data: { refund_amount: 100, reason: 'test refund' }, actor: MANAGER,
      }, { prisma: client })).rejects.toMatchObject({ statusCode: 503 });
    } finally {
      if (prevId) process.env.RAZORPAY_KEY_ID = prevId;
      if (prevSecret) process.env.RAZORPAY_KEY_SECRET = prevSecret;
    }
    expect(db.refunds).toHaveLength(0);
  });

  test('gateway refund cannot exceed that payment\'s refundable balance', async () => {
    const { client } = makeDb({
      payments: [...gatewayPaid, { method: 'cash', amount: 500 }],
      order: { grand_total: 1500 },
    });
    await expect(processRefund({
      orderId: 'order-1',
      data: { refund_amount: 1200, reason: 'too much', method: 'razorpay' },
      actor: MANAGER,
    }, { prisma: client, razorpayRefund: jest.fn() })).rejects.toThrow(/gateway payment/);
  });
});
