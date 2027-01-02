/**
 * "Today" in the web/desktop app must be the outlet's date, never the UTC date
 * (UTC is still yesterday during breakfast service in Australia).
 */
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '../../frontend/src');
const code = fs.readFileSync(path.join(SRC, 'lib/outletDate.js'), 'utf8').replace(/^export /gm, '');
// eslint-disable-next-line no-new-func
const lib = new Function(`${code}; return { dateKey, outletDayRange };`)();

const files = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (
  e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]));

describe('outlet business date', () => {
  test.each([
    ['2027-01-02T20:30:00Z', 'Australia/Sydney', '2027-01-03'], // 7:30am breakfast
    ['2027-01-02T23:00:00Z', 'Australia/Perth', '2027-01-03'],
    ['2027-01-02T15:59:59Z', 'Australia/Perth', '2027-01-02'],
    ['2027-01-02T18:30:00Z', 'Asia/Kolkata', '2027-01-03'],
  ])('%s in %s is %s', (iso, tz, key) => expect(lib.dateKey(new Date(iso), tz)).toBe(key));

  test('day range is the outlet midnight to midnight, including daylight-saving days', () => {
    expect(lib.outletDayRange(new Date('2027-01-02T23:00:00Z'), 'Australia/Perth'))
      .toEqual({ from: '2027-01-02T16:00:00.000Z', to: '2027-01-03T15:59:59.999Z' });
    // Sydney leaves daylight saving on 4 April 2027: a 25-hour day.
    const { from, to } = lib.outletDayRange(new Date('2027-04-04T02:00:00Z'), 'Australia/Sydney');
    expect([from, to]).toEqual(['2027-04-03T13:00:00.000Z', '2027-04-04T13:59:59.999Z']);
  });

  test('no screen derives a date from the UTC clock', () => {
    const offenders = files(SRC).filter((f) => /\.(jsx?|tsx?)$/.test(f) && !f.endsWith('offlineStore.js') && !f.endsWith('outletDate.js'))
      .filter((f) => /toISOString\(\)\.(slice\(0, ?10\)|split\('T'\)\[0\])/.test(fs.readFileSync(f, 'utf8')))
      .map((f) => path.relative(SRC, f));
    expect(offenders).toEqual([]);
  });
});
