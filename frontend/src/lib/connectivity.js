/**
 * connectivity — single source of truth for "can the POS reach the API?"
 *
 * The old gate was `IS_ELECTRON && !isOnline` where isOnline came from
 * navigator.onLine / the Electron TCP probe. That misses the common outage:
 * Wi-Fi is up, the API (Render / DNS / captive portal) is unreachable, so
 * every POS button took the cloud path and spun on a 90s timeout + a 60s
 * warmup + a 60s cold-retry before failing (~210s), and the timeout error
 * was not even recognised as a network error (the api interceptor stripped
 * err.code), so the offline fallback never fired. On the web there was no
 * offline branch at all.
 *
 * This module tracks API reachability from real request outcomes:
 *   - any HTTP response (even 4xx) proves the API is reachable;
 *   - a transport failure / gateway 502-504 marks it unreachable until a
 *     later request succeeds or the browser/bridge reports connectivity.
 * POS code asks isOfflineMode() instead of guessing from navigator.onLine.
 */

let apiUnreachable = false;
let bridgeOnline = null; // null = unknown / no desktop bridge
const listeners = new Set();

function emit() {
  const state = getConnectivity();
  listeners.forEach((fn) => { try { fn(state); } catch { /* listener error */ } });
}

/** True when running inside the Electron desktop wrapper (preload bridge). */
export function hasDesktopBridge() {
  return typeof window !== 'undefined'
    && !!window.electron
    && typeof window.electron.invoke === 'function';
}

/**
 * True for transport-level failures: the request never got an application
 * HTTP response. Includes timeouts (message-only after interceptor) and
 * gateway 502/503/504 (edge up, app down — request never reached the app,
 * so queueing it offline with a client UUID is safe/idempotent).
 */
export function isTransportError(err) {
  if (!err) return false;
  if (err.isTransportError) return true;
  const status = err.status ?? err.response?.status;
  if (status === 502 || status === 503 || status === 504) return true;
  if (err.response || status) return false; // real HTTP response from the app
  return err.code === 'ERR_NETWORK'
    || err.code === 'ECONNABORTED'
    || err.message === 'Network Error'
    || /timeout/i.test(err.message || '')
    || /network/i.test(err.message || '');
}

export function markApiReachable() {
  if (apiUnreachable) { apiUnreachable = false; emit(); }
}

export function markApiUnreachable() {
  if (!apiUnreachable) { apiUnreachable = true; emit(); }
}

export function setBridgeOnline(online) {
  const next = online == null ? null : !!online;
  if (bridgeOnline !== next) { bridgeOnline = next; emit(); }
  if (next === true) markApiReachable();
}

export function getConnectivity() {
  const browserOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
  const online = browserOnline && bridgeOnline !== false && !apiUnreachable;
  return { online, browserOnline, bridgeOnline, apiUnreachable, desktop: hasDesktopBridge() };
}

/** POS should use the local engine (desktop IPC or localStorage queue). */
export function isOfflineMode() {
  return !getConnectivity().online;
}

export function subscribeConnectivity(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

if (typeof window !== 'undefined') {
  window.addEventListener('offline', emit);
  window.addEventListener('online', () => { markApiReachable(); emit(); });
  if (hasDesktopBridge()) {
    window.electron.getOnlineStatus?.()
      .then((o) => setBridgeOnline(!!o))
      .catch(() => {});
    window.electron.onConnectivityChange?.(({ online }) => setBridgeOnline(!!online));
  }
}
