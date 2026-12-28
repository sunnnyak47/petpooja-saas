/**
 * wsUrl — derive the native WebSocket endpoint from the API origin.
 *
 * The backend serves a raw WebSocket at `<origin>/ws` (backend/src/app.js)
 * alongside Socket.IO. Mobile previously hardcoded the production wss URL in
 * two hooks, so a build pointed at staging/local via EXPO_PUBLIC_API_URL
 * still sent its auth token to production and listened to the wrong outlet
 * stream. Derive it from the same origin the REST client uses instead.
 *
 * Pure + unit-tested (no RN imports).
 *
 * @param {string} apiOrigin e.g. 'https://petpooja-saas.onrender.com'
 * @returns {string} e.g. 'wss://petpooja-saas.onrender.com/ws'
 */
export function deriveWsUrl(apiOrigin) {
  const origin = String(apiOrigin || '').replace(/\/+$/, '');
  if (origin.startsWith('https://')) return `wss://${origin.slice('https://'.length)}/ws`;
  if (origin.startsWith('http://')) return `ws://${origin.slice('http://'.length)}/ws`;
  return `${origin}/ws`;
}
