/**
 * Batch 7 Track C — mobile platform pure logic:
 * wsUrl derivation, offline queue policy, sync-result classification,
 * printer HTML escaping, table-QR scheme/path rules.
 */
import { deriveWsUrl } from '../src/lib/wsUrl';
import { shouldQueueOffline, classifySyncResults } from '../src/lib/offlinePolicy';
import { escapeHtml, buildReceiptHtml, buildKotHtml } from '../src/lib/printer';
import { parseTableQr } from '../src/lib/tableQr';

jest.mock('expo-print', () => ({ printAsync: jest.fn() }));
jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn(), setItem: jest.fn(),
}));

describe('deriveWsUrl', () => {
  test.each([
    ['https://petpooja-saas.onrender.com', 'wss://petpooja-saas.onrender.com/ws'],
    ['https://staging.example.com/', 'wss://staging.example.com/ws'],
    ['http://192.168.1.5:5000', 'ws://192.168.1.5:5000/ws'],
    ['http://localhost:5000/', 'ws://localhost:5000/ws'],
  ])('%s → %s', (input, expected) => {
    expect(deriveWsUrl(input)).toBe(expected);
  });
});

describe('shouldQueueOffline', () => {
  test('transport failures queue (no server verdict)', () => {
    expect(shouldQueueOffline(new Error('Network Error'))).toBe(true);
    expect(shouldQueueOffline({ status: null })).toBe(true);
    expect(shouldQueueOffline(undefined)).toBe(true);
  });
  test('5xx / 408 / 429 queue', () => {
    for (const status of [500, 502, 503, 408, 429]) {
      expect(shouldQueueOffline({ status })).toBe(true);
    }
  });
  test('other 4xx surface instead of poisoning the queue', () => {
    for (const status of [400, 401, 403, 404, 409, 422]) {
      expect(shouldQueueOffline({ status })).toBe(false);
    }
  });
});

describe('classifySyncResults', () => {
  const batch = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  test('positional synced/exists/failed', () => {
    const r = classifySyncResults(
      [{ id: 'srv-1', status: 'synced' }, { id: 'b', status: 'exists' }, { id: 'c', status: 'failed', error: 'bad item' }],
      batch,
    );
    expect(r.synced).toEqual([{ localId: 'a', cloudId: 'srv-1' }, { localId: 'b', cloudId: 'b' }]);
    expect(r.failed).toEqual([{ localId: 'c', reason: 'bad item' }]);
    expect(r.unreported).toEqual([]);
  });
  test('short response leaves tail unreported, never synced', () => {
    const r = classifySyncResults([{ id: 'srv-1', status: 'synced' }], batch);
    expect(r.synced).toHaveLength(1);
    expect(r.unreported).toEqual(['b', 'c']);
  });
  test('empty/garbage response syncs nothing', () => {
    expect(classifySyncResults(null, batch).synced).toEqual([]);
    expect(classifySyncResults([], batch).unreported).toEqual(['a', 'b', 'c']);
    expect(classifySyncResults([{ status: 'weird' }], batch).failed).toHaveLength(1);
  });
});

describe('printer HTML escaping', () => {
  test('escapeHtml neutralises markup', () => {
    expect(escapeHtml('<b>"x"</b> & \'y\'')).toBe('&lt;b&gt;&quot;x&quot;&lt;/b&gt; &amp; &#39;y&#39;');
    expect(escapeHtml(null)).toBe('');
  });
  test('receipt/KOT escape operator-controlled names', () => {
    const receipt = buildReceiptHtml({
      outletName: '<script>alert(1)</script>',
      items: [{ name: 'Paneer <b>Tikka</b>', qty: 1, price: 200 }],
      subtotal: 200, total: 200, customerName: 'A & B',
    });
    expect(receipt).not.toContain('<script>');
    expect(receipt).toContain('&lt;script&gt;');
    expect(receipt).toContain('Paneer &lt;b&gt;Tikka&lt;/b&gt;');
    expect(receipt).toContain('A &amp; B');
    const kot = buildKotHtml({ outletName: 'X', items: [{ name: '<img src=x>', qty: 2 }], notes: '<b>spicy</b>' });
    expect(kot).not.toContain('<img');
    expect(kot).toContain('&lt;b&gt;spicy&lt;/b&gt;');
  });
});

describe('parseTableQr — Batch 7 rules', () => {
  test('accepts current app scheme and legacy scheme', () => {
    expect(parseTableQr('msrm-owner://table/OUT1/TBL2')).toEqual({ outletId: 'OUT1', tableId: 'TBL2' });
    expect(parseTableQr('petpooja://table/OUT1/TBL2')).toEqual({ outletId: 'OUT1', tableId: 'TBL2' });
  });
  test('rejects non-ordering URLs carrying outlet/table params', () => {
    expect(parseTableQr('https://evil.example.com/promo?outlet=O9&table=T1')).toBeNull();
    expect(parseTableQr('outlet=O9&table=T1')).toBeNull();
  });
  test('still accepts ordering URLs', () => {
    expect(parseTableQr('https://x.io/#/order?outlet=O9&table=T1')).toEqual({ outletId: 'O9', tableId: 'T1' });
    expect(parseTableQr('https://x.io/order?outlet=O9&table=T1')).toEqual({ outletId: 'O9', tableId: 'T1' });
  });
});
