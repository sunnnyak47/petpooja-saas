/**
 * Business dates in the outlet's own timezone.
 *
 * `new Date().toISOString().slice(0, 10)` is the UTC date: in Sydney it is
 * yesterday until 10-11am, in Perth until 8am. Every screen that needs "today"
 * as a date must use these helpers instead.
 */

/** IANA timezone of the signed-in outlet; undefined = this device's own. */
export function outletTimezone() {
  try {
    const user = JSON.parse(localStorage.getItem('user') || 'null');
    const tz = user?.outlet?.timezone || undefined;
    if (tz) new Intl.DateTimeFormat('en-CA', { timeZone: tz });
    return tz;
  } catch { return undefined; }
}

/** The outlet's wall clock as a Date whose local getters read outlet time. */
export function outletNow(instant = new Date(), timeZone = outletTimezone()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric',
  }).formatToParts(instant).map((p) => [p.type, Number(p.value)]));
  return new Date(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

/** YYYY-MM-DD from a Date's own calendar fields (no timezone conversion). */
export function ymd(date) {
  const two = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

/** Outlet calendar date (YYYY-MM-DD) of a moment in time. */
export function dateKey(instant = new Date(), timeZone = outletTimezone()) {
  return ymd(outletNow(instant, timeZone));
}

/** Outlet's today as YYYY-MM-DD, optionally shifted by whole days. */
export function todayKey(offsetDays = 0, timeZone = outletTimezone()) {
  const d = outletNow(new Date(), timeZone);
  d.setDate(d.getDate() + offsetDays);
  return ymd(d);
}

/** Start and end instants (ISO) of the outlet's current day. */
export function outletDayRange(now = new Date(), timeZone = outletTimezone()) {
  const key = dateKey(now, timeZone);
  // The outlet's UTC offset at a moment, used to turn its midnight into UTC.
  const startOf = (dayKey) => {
    const [y, m, d] = dayKey.split('-').map(Number);
    const utc = Date.UTC(y, m - 1, d);
    const wallAsUtc = (ms) => {
      const w = outletNow(new Date(ms), timeZone);
      return Date.UTC(w.getFullYear(), w.getMonth(), w.getDate(), w.getHours(), w.getMinutes(), w.getSeconds());
    };
    let ms = utc - (wallAsUtc(utc) - utc);
    ms = utc - (wallAsUtc(ms) - ms); // settle across a daylight-saving change
    return ms;
  };
  const [y, m, d] = key.split('-').map(Number);
  const next = ymd(new Date(y, m - 1, d + 1));
  return { from: new Date(startOf(key)).toISOString(), to: new Date(startOf(next) - 1).toISOString() };
}
