const mockFind = jest.fn();
jest.mock('../src/config/database', () => ({ getDbClient: () => ({ outlet: { findFirst: mockFind } }) }));
const { getSessionOutlet } = require('../src/modules/auth/auth.service');

describe('getSessionOutlet (offline bill identity for terminals)', () => {
  beforeEach(() => mockFind.mockReset());
  test('returns null without an outlet and never queries', async () => {
    expect(await getSessionOutlet(null)).toBeNull();
    expect(mockFind).not.toHaveBeenCalled();
  });
  test('Australian outlet is always 10% inclusive, with chain ABN fallback', async () => {
    mockFind.mockResolvedValue({
      id: 'o1', name: 'Perth', country: 'Australia', currency: 'AUD', address_line1: '1 Hay St', address_line2: null, abn: null,
      head_office: { region: 'IN', country_code: 'IN', abn: '51824753556', gst_inclusive: false, default_gst_slab: '5' },
    });
    expect(await getSessionOutlet('o1')).toMatchObject({
      address: '1 Hay St', region: 'AU', country_code: 'AU', gst_rate: 10, gst_inclusive: true, abn: '51824753556',
    });
  });
  test('Indian outlet keeps its chain slab, including 0%', async () => {
    const ho = { region: 'IN', country_code: 'IN', gst_inclusive: false, default_gst_slab: '18' };
    mockFind.mockResolvedValue({ id: 'o2', country: 'India', currency: 'INR', head_office: ho });
    expect(await getSessionOutlet('o2')).toMatchObject({ region: 'IN', gst_rate: 18, gst_inclusive: false });
    mockFind.mockResolvedValue({ id: 'o2', country: 'India', currency: 'INR', head_office: { ...ho, default_gst_slab: '0' } });
    expect((await getSessionOutlet('o2')).gst_rate).toBe(0);
  });
});
