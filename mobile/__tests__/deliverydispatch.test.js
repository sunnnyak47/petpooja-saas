/**
 * Unit tests for useDeliveryDispatch pure helpers — quote/create payload
 * validation (mirrors dispatch.validation Joi), cancel gating, simulation
 * detection, role gate.
 */
jest.mock('../src/lib/api', () => ({ __esModule: true, default: { get: jest.fn(), post: jest.fn() } }));
jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn().mockResolvedValue(null),
  setItem: jest.fn().mockResolvedValue(null),
  removeItem: jest.fn().mockResolvedValue(null),
}));

import {
  providerLabel, dispatchStatusLabel, canCancelDispatch, isSimulatedDispatch,
  isSimulatedQuote, canManageDispatch, buildQuotePayload, buildCreatePayload,
  summarizeDispatches,
} from '../src/hooks/useDeliveryDispatch';

describe('labels + cancel gate', () => {
  test('provider/status labels', () => {
    expect(providerLabel('uber_direct')).toBe('Uber Direct');
    expect(providerLabel('doordash_drive')).toBe('DoorDash Drive');
    expect(dispatchStatusLabel('created')).toBe('Booked');
    expect(dispatchStatusLabel('canceled')).toBe('Cancelled');
  });
  test('cancel blocked only for delivered/canceled (backend rule)', () => {
    expect(canCancelDispatch({ status: 'created' })).toBe(true);
    expect(canCancelDispatch({ status: 'dropoff' })).toBe(true);
    expect(canCancelDispatch({ status: 'delivered' })).toBe(false);
    expect(canCancelDispatch({ status: 'canceled' })).toBe(false);
  });
});

describe('simulation detection', () => {
  test('dispatch', () => {
    expect(isSimulatedDispatch({ raw: { simulated: true } })).toBe(true);
    expect(isSimulatedDispatch({ external_id: 'sim_uber_direct_abc' })).toBe(true);
    expect(isSimulatedDispatch({ external_id: 'del_123', tracking_url: 'https://uber.com/track' })).toBe(false);
  });
  test('quote', () => {
    expect(isSimulatedQuote({ simulated: true })).toBe(true);
    expect(isSimulatedQuote({ quote_id: 'simq_uber_direct_1' })).toBe(true);
    expect(isSimulatedQuote({ simulated: false, quote_id: 'q_1' })).toBe(false);
  });
});

describe('role gate — MANAGE_PAYMENTS', () => {
  test('owner/manager/cashier yes, waiter/kitchen/delivery no', () => {
    expect(canManageDispatch('manager')).toBe(true);
    expect(canManageDispatch('cashier')).toBe(true);
    expect(canManageDispatch('waiter')).toBe(false);
    expect(canManageDispatch('delivery_boy')).toBe(false);
  });
});

describe('buildQuotePayload', () => {
  test('valid', () => {
    const { errors, payload } = buildQuotePayload({
      outletId: 'o1', provider: 'uber_direct', dropoffAddress: ' 12 King St, Sydney ',
    });
    expect(errors).toEqual([]);
    expect(payload).toEqual({ outlet_id: 'o1', provider: 'uber_direct', dropoff_address: '12 King St, Sydney' });
  });
  test('invalid provider/address', () => {
    expect(buildQuotePayload({ provider: 'swiggy', dropoffAddress: 'x' }).payload).toBeNull();
    expect(buildQuotePayload({ provider: 'uber_direct', dropoffAddress: '' }).errors.length).toBe(1);
  });
});

describe('buildCreatePayload', () => {
  const form = {
    outletId: 'o1', provider: 'doordash_drive', dropoffName: 'Alex',
    dropoffPhone: '+61400000000', dropoffAddress: '12 King St, Sydney',
  };
  test('valid without quote', () => {
    const { errors, payload } = buildCreatePayload(form, null);
    expect(errors).toEqual([]);
    expect(payload.dropoff_name).toBe('Alex');
    expect(payload.fee).toBeUndefined();
  });
  test('carries quoted fee/currency/quote_id', () => {
    const { payload } = buildCreatePayload(form, { quote_id: 'simq_x', fee: 11.4, currency: 'AUD' });
    expect(payload).toMatchObject({ quote_id: 'simq_x', fee: 11.4, currency: 'AUD' });
  });
  test('missing name/phone/address rejected', () => {
    const { errors, payload } = buildCreatePayload({ provider: 'uber_direct' }, null);
    expect(payload).toBeNull();
    expect(errors.length).toBe(3);
  });
});

test('summarizeDispatches', () => {
  const rows = [{ status: 'created' }, { status: 'dropoff' }, { status: 'delivered' }, { status: 'canceled' }, { status: 'failed' }];
  expect(summarizeDispatches(rows)).toEqual({ total: 5, active: 2, delivered: 1, cancelled: 1, failed: 1 });
});
