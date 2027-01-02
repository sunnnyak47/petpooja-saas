/**
 * @fileoverview Outlet timezone helpers. Australia spans several zones and the
 * outlet timezone decides the business day used by reports and EOD, so a Perth
 * or Brisbane outlet must not silently inherit Sydney time.
 * @module utils/timezone
 */

const STATE_ZONES = Object.freeze({
  NSW: 'Australia/Sydney', 'NEW SOUTH WALES': 'Australia/Sydney',
  ACT: 'Australia/Sydney', 'AUSTRALIAN CAPITAL TERRITORY': 'Australia/Sydney',
  VIC: 'Australia/Melbourne', VICTORIA: 'Australia/Melbourne',
  QLD: 'Australia/Brisbane', QUEENSLAND: 'Australia/Brisbane',
  WA: 'Australia/Perth', 'WESTERN AUSTRALIA': 'Australia/Perth',
  SA: 'Australia/Adelaide', 'SOUTH AUSTRALIA': 'Australia/Adelaide',
  NT: 'Australia/Darwin', 'NORTHERN TERRITORY': 'Australia/Darwin',
  TAS: 'Australia/Hobart', TASMANIA: 'Australia/Hobart',
});

const CITY_ZONES = Object.freeze({
  'Australia/Perth': ['perth', 'fremantle', 'mandurah', 'bunbury', 'geraldton', 'albany', 'kalgoorlie', 'broome', 'joondalup', 'rockingham', 'busselton', 'karratha', 'port hedland'],
  'Australia/Brisbane': ['brisbane', 'gold coast', 'sunshine coast', 'cairns', 'townsville', 'toowoomba', 'mackay', 'rockhampton', 'bundaberg', 'hervey bay', 'gladstone', 'ipswich', 'noosa', 'surfers paradise'],
  'Australia/Adelaide': ['adelaide', 'mount gambier', 'whyalla', 'glenelg', 'port lincoln', 'broken hill'],
  'Australia/Darwin': ['darwin', 'alice springs', 'palmerston', 'katherine'],
  'Australia/Hobart': ['hobart', 'launceston', 'devonport', 'burnie'],
  'Australia/Melbourne': ['melbourne', 'geelong', 'ballarat', 'bendigo', 'shepparton', 'mildura', 'st kilda'],
  'Australia/Sydney': ['sydney', 'canberra', 'newcastle', 'wollongong', 'parramatta', 'byron bay', 'coffs harbour', 'wagga wagga', 'albury'],
});

/**
 * Timezone for an Australian location, most reliable clue first.
 * @param {{pincode?: string, state?: string, city?: string}} location
 * @returns {string|null} IANA name, or null when the location is unknown
 */
function australianTimezone({ pincode, state, city } = {}) {
  const post = String(pincode || '').trim();
  if (/^\d{4}$/.test(post)) {
    if (post === '2880') return 'Australia/Adelaide'; // Broken Hill keeps SA time
    if (/^0[89]/.test(post)) return 'Australia/Darwin';
    const byDigit = {
      1: 'Australia/Sydney', 2: 'Australia/Sydney', 3: 'Australia/Melbourne', 8: 'Australia/Melbourne',
      4: 'Australia/Brisbane', 9: 'Australia/Brisbane', 5: 'Australia/Adelaide', 6: 'Australia/Perth', 7: 'Australia/Hobart',
    };
    if (byDigit[post[0]]) return byDigit[post[0]];
  }
  const byState = STATE_ZONES[String(state || '').trim().toUpperCase()];
  if (byState) return byState;
  const name = String(city || '').trim().toLowerCase();
  const hit = name && Object.entries(CITY_ZONES).find(([, cities]) => cities.includes(name));
  return hit ? hit[0] : null;
}

/**
 * True when `tz` is an IANA zone this runtime can format with.
 * @param {*} tz
 * @returns {boolean}
 */
function isValidTimezone(tz) {
  if (typeof tz !== 'string' || !tz.includes('/')) return false;
  try {
    Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = { australianTimezone, isValidTimezone };
