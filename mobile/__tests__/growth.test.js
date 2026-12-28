/**
 * Batch 8 Track C pure helpers: announcements, support tickets, feature
 * access, AU/Tyro integration status honesty, settings payload.
 */
import {
  unwrapList, sortAnnouncements, resolveHeadOfficeId, buildTicketPayload,
  buildReplyPayload, sortTickets, ticketStatusMeta, buildFeatureAccess,
  buildAuStatusCards, buildTyroCard, buildSettingsPayload, settingBool,
} from '../src/lib/growth';

describe('announcements', () => {
  it('filters inactive/expired and sorts newest first', () => {
    const now = Date.parse('2026-12-29T00:00:00Z');
    const list = [
      { id: 'old', created_at: '2026-12-01T00:00:00Z', is_active: true },
      { id: 'new', created_at: '2026-12-28T00:00:00Z', is_active: true },
      { id: 'off', created_at: '2026-12-28T00:00:00Z', is_active: false },
      { id: 'exp', created_at: '2026-12-28T00:00:00Z', expires_at: '2026-12-01T00:00:00Z' },
    ];
    expect(sortAnnouncements(list, now).map((a) => a.id)).toEqual(['new', 'old']);
  });
  it('resolves head office id from user or outlet fallbacks', () => {
    expect(resolveHeadOfficeId({ head_office_id: 'a' }, null)).toBe('a');
    expect(resolveHeadOfficeId({ outlet: { head_office_id: 'b' } }, null)).toBe('b');
    expect(resolveHeadOfficeId({}, { head_office_id: 'c' })).toBe('c');
    expect(resolveHeadOfficeId({}, null)).toBeNull();
  });
  it('unwraps list bodies', () => {
    expect(unwrapList({ data: [1] })).toEqual([1]);
    expect(unwrapList({ data: { tickets: [2] } })).toEqual([2]);
    expect(unwrapList(null)).toEqual([]);
  });
});

describe('support tickets', () => {
  it('validates against backend schema limits', () => {
    expect(buildTicketPayload({ subject: 'Hi', body: 'long enough' }).ok).toBe(false);
    expect(buildTicketPayload({ subject: 'Help me', body: 'no' }).ok).toBe(false);
    expect(buildTicketPayload({ subject: 'Help me', body: 'long enough', priority: 'P1' }).ok).toBe(false);
    const ok = buildTicketPayload({ subject: ' Help me ', body: ' long enough ', priority: 'HIGH' });
    expect(ok).toEqual({ ok: true, payload: { subject: 'Help me', body: 'long enough', priority: 'HIGH' } });
  });
  it('reply payload trims and rejects empty', () => {
    expect(buildReplyPayload('  ').ok).toBe(false);
    expect(buildReplyPayload(' thanks ')).toEqual({ ok: true, payload: { body: 'thanks' } });
  });
  it('sorts open first, then recent; status labels', () => {
    const sorted = sortTickets([
      { id: '1', status: 'RESOLVED', updated_at: '2026-12-28' },
      { id: '2', status: 'OPEN', updated_at: '2026-12-20' },
      { id: '3', status: 'IN_PROGRESS', updated_at: '2026-12-27' },
    ]);
    expect(sorted.map((t) => t.id)).toEqual(['2', '3', '1']);
    expect(ticketStatusMeta('IN_PROGRESS').label).toBe('In progress');
  });
});

describe('feature access', () => {
  it('chain flag false beats plan, true beats missing plan', () => {
    const rows = buildFeatureAccess({ crm: false, fraud: true }, ['pos', 'crm']);
    const by = Object.fromEntries(rows.map((r) => [r.key, r]));
    expect(by.crm.enabled).toBe(false);
    expect(by.fraud.enabled).toBe(true);
    expect(by.pos.enabled).toBe(true);
    expect(by.reports.enabled).toBe(false);
  });
  it("plan 'all' enables everything without a chain flag", () => {
    expect(buildFeatureAccess({}, ['all']).every((r) => r.enabled)).toBe(true);
  });
});

describe('AU integration status honesty', () => {
  it('MYOB connected only when server says so; google never connected', () => {
    const cards = buildAuStatusCards({
      myob: { connected: true, name: 'MYOB' },
      square: { connected: false, name: 'Square' },
      google_reviews: { connected: true, config_saved: true, name: 'Google Reviews' },
    });
    const by = Object.fromEntries(cards.map((c) => [c.id, c]));
    expect(by.myob.connected).toBe(true);
    expect(by.square.connected).toBe(false);
    expect(by.google_reviews.connected).toBe(false);
    expect(by.google_reviews.notLive).toBe(true);
    expect(by.google_reviews.statusMessage).toMatch(/not live/);
  });
  it('tyro paired = connected, saved-only = configured', () => {
    expect(buildTyroCard({ mid: '1', tid: '12345678', paired: true }).connected).toBe(true);
    const saved = buildTyroCard({ mid: '1', tid: '12345678', paired: false });
    expect(saved.connected).toBe(false);
    expect(saved.configured).toBe(true);
    expect(buildTyroCard({}).configured).toBe(false);
  });
});

describe('settings payload', () => {
  it('includes only edited non-empty keys, region tax fields', () => {
    const built = buildSettingsPayload(
      { outlet_name: ' Cafe ', phone: '', gstin: '29ABC', abn: '123', service_charge_pct: '5', accept_upi: true, print_logo: null },
      false,
    );
    expect(built.ok).toBe(true);
    expect(built.settings).toEqual({
      outlet_name: 'Cafe', gstin: '29ABC', service_charge_pct: '5', accept_upi: 'true',
    });
  });
  it('rejects out-of-range service charge and empty saves', () => {
    expect(buildSettingsPayload({ service_charge_pct: '25' }).ok).toBe(false);
    expect(buildSettingsPayload({ phone: ' ' }).ok).toBe(false);
  });
  it('settingBool reads string booleans, null when unset', () => {
    expect(settingBool({ a: 'true' }, 'a')).toBe(true);
    expect(settingBool({ a: 'false' }, 'a')).toBe(false);
    expect(settingBool({}, 'a')).toBeNull();
  });
});
