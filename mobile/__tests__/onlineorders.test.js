/**
 * Unit tests for useOnlineOrders pure helpers — aggregator action gating
 * (backend has no status guard, so this is the safety), QR pending filter,
 * elapsed/urgency, payload builders, simulation detection, role gates.
 */
jest.mock('../src/lib/api', () => ({ __esModule: true, default: { get: jest.fn(), post: jest.fn(), put: jest.fn() } }));
jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn().mockResolvedValue(null),
  setItem: jest.fn().mockResolvedValue(null),
  removeItem: jest.fn().mockResolvedValue(null),
}));

import {
  platformLabel, statusLabel, aggregatorActions, isSimulatedOrder,
  isQrOrder, pendingQrOrders, elapsedMinutes, urgencyLevel,
  acceptPayload, rejectPayload, canActOnAggregator, canActOnQr, summarizeInbox,
} from '../src/hooks/useOnlineOrders';

describe('aggregatorActions — client-side status guard', () => {
  test('new orders can be accepted/rejected only', () => {
    expect(aggregatorActions({ status: 'created' })).toEqual(['accept', 'reject']);
    expect(aggregatorActions({ status: 'pending' })).toEqual(['accept', 'reject']);
  });
  test('accepted/preparing can only be marked ready (no re-accept, no reject)', () => {
    expect(aggregatorActions({ status: 'confirmed' })).toEqual(['ready']);
    expect(aggregatorActions({ status: 'preparing' })).toEqual(['ready']);
  });
  test('ready/terminal orders offer nothing', () => {
    expect(aggregatorActions({ status: 'ready' })).toEqual([]);
    expect(aggregatorActions({ status: 'cancelled' })).toEqual([]);
    expect(aggregatorActions({})).toEqual([]);
  });
});

describe('simulation + platform labels', () => {
  test('sim_ external id is labelled simulated', () => {
    expect(isSimulatedOrder({ aggregator_order_id: 'sim_swiggy_123' })).toBe(true);
    expect(isSimulatedOrder({ aggregator_order_id: 'SW12345' })).toBe(false);
    expect(isSimulatedOrder({})).toBe(false);
  });
  test('platformLabel', () => {
    expect(platformLabel('swiggy')).toBe('Swiggy');
    expect(platformLabel('uber_eats')).toBe('Uber Eats');
    expect(platformLabel(null)).toBe('Online');
  });
  test('statusLabel', () => {
    expect(statusLabel('created')).toBe('New');
    expect(statusLabel('ready')).toBe('Ready for pickup');
  });
});

describe('QR pending filter', () => {
  const rows = [
    { id: '1', status: 'pending', order_type: 'qr_order', created_at: '2026-12-29T10:05:00Z' },
    { id: '2', status: 'pending', source: 'qr', order_type: 'takeaway', created_at: '2026-12-29T10:01:00Z' },
    { id: '3', status: 'pending', order_type: 'dine_in', created_at: '2026-12-29T10:00:00Z' },
    { id: '4', status: 'created', order_type: 'qr_order', created_at: '2026-12-29T09:00:00Z' },
  ];
  test('keeps pending QR only, oldest first', () => {
    expect(pendingQrOrders(rows).map((o) => o.id)).toEqual(['2', '1']);
    expect(isQrOrder(rows[2])).toBe(false);
  });
});

describe('elapsed + urgency', () => {
  const now = new Date('2026-12-29T10:20:00Z').getTime();
  test('elapsedMinutes', () => {
    expect(elapsedMinutes('2026-12-29T10:05:00Z', now)).toBe(15);
    expect(elapsedMinutes('2026-12-29T10:25:00Z', now)).toBe(0);
    expect(elapsedMinutes(null, now)).toBe(0);
  });
  test('urgencyLevel thresholds', () => {
    expect(urgencyLevel(3)).toBe('normal');
    expect(urgencyLevel(5)).toBe('warning');
    expect(urgencyLevel(10)).toBe('urgent');
  });
});

describe('payload builders', () => {
  test('acceptPayload clamps to Joi 1..120, omits junk', () => {
    expect(acceptPayload(20)).toEqual({ prep_time: 20 });
    expect(acceptPayload(999)).toEqual({ prep_time: 120 });
    expect(acceptPayload(0)).toEqual({});
    expect(acceptPayload('x')).toEqual({});
  });
  test('rejectPayload always sends a reason (QR Joi requires it)', () => {
    expect(rejectPayload('  Item unavailable ')).toEqual({ reason: 'Item unavailable' });
    expect(rejectPayload('')).toEqual({ reason: 'Rejected by restaurant' });
    expect(rejectPayload(null).reason.length).toBeGreaterThan(0);
  });
});

describe('role gates mirror backend', () => {
  test('aggregator MANAGE_ORDERS incl. waiter, excl. kitchen/delivery', () => {
    expect(canActOnAggregator('waiter')).toBe(true);
    expect(canActOnAggregator('cashier')).toBe(true);
    expect(canActOnAggregator('kitchen_staff')).toBe(false);
    expect(canActOnAggregator('delivery_boy')).toBe(false);
    expect(canActOnAggregator('nonsense')).toBe(false);
  });
  test('QR hasRole(owner,manager,cashier) excl. waiter', () => {
    expect(canActOnQr('owner')).toBe(true);
    expect(canActOnQr('manager')).toBe(true);
    expect(canActOnQr('waiter')).toBe(false);
    expect(canActOnQr('kitchen_staff')).toBe(false);
  });
});

test('summarizeInbox', () => {
  const agg = [{ status: 'created' }, { status: 'confirmed' }, { status: 'ready' }];
  expect(summarizeInbox(agg, [{}, {}])).toEqual({
    aggregatorNew: 1, aggregatorPreparing: 1, aggregatorReady: 1, qrPending: 2,
  });
});
