/**
 * "Mark free" tapped offline is replayed later. If the table has been seated
 * again by then, the open order must keep its table.
 */
const mockTable = { findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn() };
const mockOrder = { findFirst: jest.fn() };
jest.mock('../src/config/database', () => ({
  getDbClient: () => ({ table: mockTable, order: mockOrder }),
}));
jest.mock('../src/socket', () => ({ getIO: () => null }), { virtual: true });

const { markTableFree } = require('../src/modules/orders/table.service');

const row = { id: 't1', outlet_id: 'o1', table_number: '1', status: 'dirty', is_deleted: false };

beforeEach(() => {
  jest.clearAllMocks();
  mockTable.findFirst.mockResolvedValue(row);
  mockTable.findUnique.mockResolvedValue(row);
  mockTable.update.mockImplementation(async ({ data }) => ({ ...row, ...data }));
});

test('a cleaned table with no open order is freed', async () => {
  mockOrder.findFirst.mockResolvedValue(null);
  const result = await markTableFree('t1', { role: 'owner', outlet_id: 'o1' });
  expect(result.status).toBe('available');
});

test('a table seated again keeps its open order', async () => {
  mockOrder.findFirst.mockResolvedValue({ id: 'order-1' });
  const result = await markTableFree('t1', { role: 'owner', outlet_id: 'o1' });
  expect(mockTable.update).not.toHaveBeenCalled();
  expect(result.status).toBe('dirty');
});
