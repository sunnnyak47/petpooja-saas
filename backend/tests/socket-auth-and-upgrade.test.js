/**
 * Real-socket regression tests: websocket transport must work alongside the
 * raw /ws server, and outlet rooms must be closed to anonymous/foreign sockets.
 */
const http = require('http');
const jwt = require('jsonwebtoken');
const { WebSocketServer, WebSocket } = require('ws');
const { io: connect } = require('socket.io-client');

const mockChains = { o1: 'ho1', o2: 'ho1', x1: 'ho2' };
jest.mock('../src/middleware/outlet-scope.middleware', () => ({
  lookupOutletHeadOffice: async (id) => mockChains[id] || null,
}));

const appConfig = require('../src/config/app');
const { initializeSocket } = require('../src/socket');
const { routeUpgrades } = require('../src/socket/upgradeRouter');

const sign = (claims, opts = {}) => jwt.sign({ id: 'u', ...claims }, appConfig.jwt.secret, { expiresIn: '5m', ...opts });
let server; let io; let base; const open = [];

const client = (ns, token) => {
  const s = connect(`http://${base}${ns}`, { transports: ['websocket'], reconnection: false, auth: token ? { token } : {} });
  open.push(s);
  return s;
};
const once = (s, ev) => new Promise((resolve) => { s.once(ev, resolve); });
const roomSize = (ns, room) => io.of(ns).adapter.rooms.get(room)?.size || 0;

beforeAll((done) => {
  server = http.createServer();
  io = initializeSocket(server);
  const wss = new WebSocketServer({ noServer: true });
  wss.on('connection', (ws) => ws.send('hello'));
  routeUpgrades(server, wss, '/ws');
  server.listen(0, '127.0.0.1', () => { base = `127.0.0.1:${server.address().port}`; done(); });
});
afterEach(() => { open.splice(0).forEach((s) => s.disconnect()); });
afterAll((done) => { io.close(() => done()); });

test('websocket transport and raw /ws both connect on the same server', async () => {
  const s = client('/orders', sign({ role: 'cashier', outlet_id: 'o1' }));
  await once(s, 'connect');
  const raw = new WebSocket(`ws://${base}/ws?token=x`);
  const msg = await new Promise((resolve, reject) => { raw.on('message', (d) => resolve(String(d))); raw.on('error', reject); });
  raw.close();
  expect(s.connected).toBe(true);
  expect(msg).toBe('hello');
});

test.each([['no token', undefined], ['garbage', 'abc'], ['expired', sign({ role: 'owner' }, { expiresIn: -10 })]])(
  'rejects %s', async (_n, token) => {
    for (const ns of ['/orders', '/kitchen']) {
      const err = await once(client(ns, token), 'connect_error');
      expect(err.message).toBe('unauthorized');
    }
  }
);

test('staff are pinned to their own outlet', async () => {
  const s = client('/orders', sign({ role: 'cashier', outlet_id: 'o1' }));
  await once(s, 'connect');
  s.emit('join_outlet', 'x1');
  await new Promise((r) => { setTimeout(r, 100); });
  expect(roomSize('/orders', 'outlet:x1')).toBe(0);
  expect(roomSize('/orders', 'outlet:o1')).toBe(1);
});

test('owner may join own-chain outlets but not another chain', async () => {
  const s = client('/orders', sign({ role: 'owner', outlet_id: 'o1', head_office_id: 'ho1' }));
  await once(s, 'connect');
  const denied = once(s, 'join_denied');
  s.emit('join_outlet', 'o2');
  s.emit('join_outlet', 'x1');
  expect(await denied).toEqual({ outlet_id: 'x1' });
  expect(roomSize('/orders', 'outlet:o2')).toBe(1);
  expect(roomSize('/orders', 'outlet:x1')).toBe(0);
});
