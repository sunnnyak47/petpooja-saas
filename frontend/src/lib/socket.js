/**
 * Authenticated Socket.io connections. The backend rejects sockets without a
 * valid access token, and access tokens live ~15 minutes, so the token is
 * resolved on EVERY (re)connect instead of being captured once at mount.
 */
import { io } from 'socket.io-client';
import api, { SOCKET_URL } from './api';

const RETRY_MS = 5000;

/** True when a JWT is missing, unreadable or expires within 30 seconds. */
function needsRefresh(token) {
  try {
    const payload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(payload)).exp * 1000 < Date.now() + 30000;
  } catch {
    return true;
  }
}

/** Current access token, refreshed through the API client's 401 flow if stale. */
async function freshToken() {
  const token = localStorage.getItem('accessToken');
  if (!token || !needsRefresh(token)) return token;
  try {
    await api.get('/auth/me', { skipColdRetry: true });
  } catch {
    // Offline or signed out: the handshake is rejected and retried below.
  }
  return localStorage.getItem('accessToken');
}

/**
 * Opens a namespace connection, joins the outlet room on every (re)connect and
 * retries when the server rejects the token.
 * @param {string} namespace - '/orders' or '/kitchen'
 * @param {string} outletId
 * @param {object} [options] - extra socket.io client options
 * @returns {import('socket.io-client').Socket}
 */
export function connectOutletSocket(namespace, outletId, options = {}) {
  const socket = io(`${SOCKET_URL}${namespace}`, {
    transports: ['websocket', 'polling'],
    withCredentials: true,
    ...options,
    auth: (cb) => { freshToken().then((token) => cb({ token })); },
  });
  let retry = null;
  let closed = false;
  socket.on('connect', () => socket.emit('join_outlet', outletId));
  // socket.io does not auto-reconnect after a server-side auth rejection.
  socket.on('connect_error', () => {
    if (closed || socket.active) return;
    clearTimeout(retry);
    retry = setTimeout(() => { if (!closed) socket.connect(); }, RETRY_MS);
  });
  const disconnect = socket.disconnect.bind(socket);
  socket.disconnect = () => {
    closed = true;
    clearTimeout(retry);
    return disconnect();
  };
  return socket;
}
