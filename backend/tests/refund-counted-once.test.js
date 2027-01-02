/** A refund is stored on the payment and as a negative row; reports must deduct it once. */
const { dropMirroredRefunds } = require('../src/modules/orders/payment-totals');

const prismaWith = (rows) => ({ payment: { findMany: jest.fn(async () => rows) } });
const sale = { order_id: 'o1', status: 'success', amount: 27.5, refund_amount: 5.5 };
const reversal = { order_id: 'o1', status: 'refunded', amount: -5.5, refund_amount: 0 };

test('a refund with its own negative row is removed from the payment', async () => {
  const rows = await dropMirroredRefunds(prismaWith([reversal]), [sale, reversal]);
  expect(rows.map((r) => r.refund_amount)).toEqual([0, 0]);
  expect(rows[1].amount).toBe(-5.5);
});

test('a refund recorded only on the payment (gateway webhook) is kept', async () => {
  const [row] = await dropMirroredRefunds(prismaWith([]), [sale]);
  expect(row.refund_amount).toBe(5.5);
});

test('only the part covered by negative rows is removed, across several payments', async () => {
  const second = { ...sale, amount: 22, refund_amount: 10 };
  const rows = await dropMirroredRefunds(prismaWith([{ ...reversal, amount: -8 }]), [sale, second]);
  expect(rows.map((r) => r.refund_amount)).toEqual([0, 7.5]);
});

test('nothing is looked up when there are no refunds', async () => {
  const prisma = prismaWith([]);
  await dropMirroredRefunds(prisma, [{ ...sale, refund_amount: 0 }]);
  expect(prisma.payment.findMany).not.toHaveBeenCalled();
});
