/**
 * Unit tests for useOrderActions pure helpers — transfer/assign gating and
 * the free-table picker filter (occupied tables excluded: backend seize
 * would skip them, leaving the order on an unoccupied table record).
 */
jest.mock('../src/lib/api', () => ({ __esModule: true, default: { get: jest.fn(), post: jest.fn(), patch: jest.fn() } }));
jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn().mockResolvedValue(null),
  setItem: jest.fn().mockResolvedValue(null),
  removeItem: jest.fn().mockResolvedValue(null),
}));

import {
  canManageRunningOrder, isRunningOrder, canTransferOrder, canAssignOrder,
  availableTables, tableLabel, normalizeStaff,
} from '../src/hooks/useOrderActions';

describe('gating', () => {
  test('MANAGE_ORDERS roles', () => {
    expect(canManageRunningOrder('waiter')).toBe(true);
    expect(canManageRunningOrder('kitchen_staff')).toBe(false);
    expect(canManageRunningOrder('delivery_boy')).toBe(false);
  });
  test('running statuses only', () => {
    expect(isRunningOrder({ status: 'preparing' })).toBe(true);
    expect(isRunningOrder({ status: 'completed' })).toBe(false);
    expect(isRunningOrder({ status: 'cancelled' })).toBe(false);
  });
  test('transfer needs a table, assign does not', () => {
    expect(canTransferOrder({ status: 'created', table_id: 't1' })).toBe(true);
    expect(canTransferOrder({ status: 'created', order_type: 'takeaway' })).toBe(false);
    expect(canAssignOrder({ status: 'created', order_type: 'takeaway' })).toBe(true);
    expect(canAssignOrder({ status: 'paid' })).toBe(false);
  });
});

describe('availableTables', () => {
  const tables = [
    { id: 't1', table_number: 1, status: 'occupied' },
    { id: 't2', table_number: 2, status: 'available' },
    { id: 't3', table_number: 3, status: 'occupied' },
    { id: 't4', table_number: 4, status: 'reserved' },
  ];
  test('excludes current + non-free tables', () => {
    expect(availableTables(tables, 't1').map((t) => t.id)).toEqual(['t2']);
  });
  test('tableLabel', () => {
    expect(tableLabel(tables[1])).toBe('Table 2');
    expect(tableLabel({})).toBe('Table');
  });
});

describe('normalizeStaff', () => {
  test('user_id/full_name shapes, drops id-less rows', () => {
    expect(normalizeStaff([
      { user_id: 'u1', full_name: 'Ravi', role: 'waiter' },
      { id: 'u2', name: 'Simran' },
      { name: 'No id' },
    ])).toEqual([
      { id: 'u1', name: 'Ravi', role: 'waiter' },
      { id: 'u2', name: 'Simran', role: '' },
    ]);
    expect(normalizeStaff(null)).toEqual([]);
  });
});
