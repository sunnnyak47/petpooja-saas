/**
 * @fileoverview Batch 2A outlet-scope tests: verifyOutletScope (the
 * authenticate-layer check on every authenticated route) +
 * enforceOutletScope (strict per-route variant).
 * @module tests/outlet-scope.test
 */

const OUTLET_A = '11111111-1111-4111-8111-111111111111';
const OUTLET_B = '22222222-2222-4222-8222-222222222222'; // same chain as A
const OUTLET_C = '33333333-3333-4333-8333-333333333333'; // other chain
const HO_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const HO_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

jest.mock('../src/config/database', () => {
  const mockHoByOutlet = {
    '11111111-1111-4111-8111-111111111111': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    '22222222-2222-4222-8222-222222222222': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    '33333333-3333-4333-8333-333333333333': 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  };
  return {
    getDbClient: () => ({
      outlet: {
        findFirst: jest.fn(async ({ where }) => (
          mockHoByOutlet[where.id] ? { head_office_id: mockHoByOutlet[where.id] } : null
        )),
      },
    }),
  };
});

const {
  verifyOutletScope, enforceOutletScope, _clearOutletCache,
} = require('../src/middleware/outlet-scope.middleware');

function req(user, { query = {}, body = {}, params = {}, originalUrl = '/api/orders' } = {}) {
  return { user, query, body, params, originalUrl, method: 'GET' };
}
const staff = { id: 'u1', role: 'cashier', outlet_id: OUTLET_A, head_office_id: HO_1 };
const manager = { id: 'u2', role: 'manager', outlet_id: OUTLET_A, head_office_id: HO_1 };
const owner = { id: 'u3', role: 'owner', outlet_id: OUTLET_A, head_office_id: HO_1 };
const hoStaff = { id: 'u4', role: 'manager', outlet_id: null, head_office_id: HO_1 };

beforeEach(() => _clearOutletCache());

describe('verifyOutletScope (authenticate layer)', () => {
  test('staff naming own outlet passes; no outlet passes', async () => {
    await expect(verifyOutletScope(req(staff, { query: { outlet_id: OUTLET_A } }))).resolves.toBeUndefined();
    await expect(verifyOutletScope(req(staff))).resolves.toBeUndefined();
  });

  test('staff naming sibling outlet (same chain) is denied — pinned', async () => {
    await expect(verifyOutletScope(req(manager, { body: { outlet_id: OUTLET_B } })))
      .rejects.toThrow(/another outlet/);
  });

  test('staff naming other-chain outlet is denied', async () => {
    await expect(verifyOutletScope(req(staff, { params: { outlet_id: OUTLET_C } })))
      .rejects.toThrow(/another outlet/);
  });

  test('owner may name sibling outlet in own chain, not other chain', async () => {
    await expect(verifyOutletScope(req(owner, { query: { outlet_id: OUTLET_B } }))).resolves.toBeUndefined();
    await expect(verifyOutletScope(req(owner, { query: { outlet_id: OUTLET_C } })))
      .rejects.toThrow(/another outlet/);
  });

  test('outlet-less head-office staff verified against head office', async () => {
    await expect(verifyOutletScope(req(hoStaff, { query: { outlet_id: OUTLET_B } }))).resolves.toBeUndefined();
    await expect(verifyOutletScope(req(hoStaff, { query: { outlet_id: OUTLET_C } })))
      .rejects.toThrow(/another outlet/);
  });

  test('unknown outlet id fails closed for owner', async () => {
    await expect(verifyOutletScope(req(owner, { query: { outlet_id: 'nope' } })))
      .rejects.toThrow(/another outlet/);
  });

  test('super_admin bypasses; central-kitchen chain routes defer to service', async () => {
    await expect(verifyOutletScope(req(
      { id: 'sa', role: 'super_admin' }, { query: { outlet_id: OUTLET_C } },
    ))).resolves.toBeUndefined();
    await expect(verifyOutletScope(req(manager, {
      query: { outlet_id: OUTLET_B }, originalUrl: '/api/ck/indents?outlet_id=x',
    }))).resolves.toBeUndefined();
  });

  test('verify-only: does not mutate body/query', async () => {
    const r = req(staff);
    await verifyOutletScope(r);
    expect(r.query).toEqual({});
    expect(r.body).toEqual({});
  });
});

describe('enforceOutletScope (strict per-route)', () => {
  function run(r) {
    return new Promise((resolve) => {
      enforceOutletScope(r, {}, (err) => resolve(err || null));
    });
  }

  test('staff with no outlet assigned is denied fail-closed', async () => {
    const err = await run(req(hoStaff));
    expect(err).toBeTruthy();
    expect(err.message).toMatch(/no outlet assigned/);
  });

  test('staff default injection sets own outlet on query+body', async () => {
    const r = req(staff, { body: { items: [] } });
    expect(await run(r)).toBeNull();
    expect(r.query.outlet_id).toBe(OUTLET_A);
    expect(r.body.outlet_id).toBe(OUTLET_A);
  });

  test('owner cross-chain denied, same-chain allowed', async () => {
    expect(await run(req(owner, { query: { outlet_id: OUTLET_C } }))).toBeTruthy();
    expect(await run(req(owner, { query: { outlet_id: OUTLET_B } }))).toBeNull();
  });
});
