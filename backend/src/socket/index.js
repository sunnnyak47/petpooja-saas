/**
 * @fileoverview Socket.io server initialization and namespace setup.
 * Configures order and kitchen namespaces for real-time communication.
 * @module socket/index
 */

const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const appConfig = require('../config/app');
const logger = require('../config/logger');
const { isOwned } = require('../utils/tenant-scope');

/** @type {Server|null} */
let io = null;

/**
 * Attaches a Redis adapter so Socket.io events fan out across ALL backend
 * instances (Render autoscale). Without it, a KOT emitted on instance A never
 * reaches a KDS client connected to instance B — silent cross-instance loss.
 * Only attaches when a REAL Redis is configured; otherwise no-ops (single
 * instance / mock dev is unaffected).
 * @param {Server} server
 */
async function attachRedisAdapter(server) {
  const url = process.env.REDIS_URL;
  const isReal = url && url !== 'mock' && !url.includes('localhost');
  if (!isReal) {
    logger.info('Socket.io: no real Redis — running single-instance (no adapter).');
    return;
  }
  try {
    const Redis = require('ioredis');
    const { createAdapter } = require('@socket.io/redis-adapter');
    const pubClient = new Redis(url, { connectTimeout: 2000, lazyConnect: true, maxRetriesPerRequest: 1 });
    const subClient = pubClient.duplicate();
    await Promise.all([pubClient.connect(), subClient.connect()]);
    server.adapter(createAdapter(pubClient, subClient));
    logger.info('Socket.io: Redis adapter attached — multi-instance broadcast enabled.');
  } catch (err) {
    // Never let adapter failure take down realtime; fall back to single-instance.
    logger.error('Socket.io: Redis adapter setup failed, continuing single-instance.', { error: err.message });
  }
}

/**
 * Namespace middleware: every socket must present a valid access token.
 * These rooms carry orders, customers and payments; no public page uses them.
 * @param {import('socket.io').Socket} socket
 * @param {(err?: Error) => void} next
 * @returns {void}
 */
function socketAuth(socket, next) {
  const token = socket.handshake.auth?.token || socket.handshake.query?.token;
  if (!token) return next(new Error('unauthorized'));
  try {
    const decoded = jwt.verify(token, appConfig.jwt.secret);
    if (decoded.type === 'refresh') return next(new Error('unauthorized'));
    socket.data.actor = {
      id: decoded.id,
      role: decoded.role,
      outlet_id: decoded.outlet_id || null,
      head_office_id: decoded.head_office_id || null,
    };
    return next();
  } catch (_) {
    return next(new Error('unauthorized'));
  }
}

/**
 * Resolves the outlet a socket may act on, or null when it is out of scope.
 * Staff are pinned to their own outlet; owners may pick any outlet of their
 * own chain; super_admin may pick any outlet.
 * @param {import('socket.io').Socket} socket
 * @param {string} requestedOutletId
 * @returns {Promise<string|null>}
 */
async function resolveOutletId(socket, requestedOutletId) {
  const { actor } = socket.data;
  if (!['owner', 'super_admin'].includes(actor.role)) return actor.outlet_id;
  if (!requestedOutletId || typeof requestedOutletId !== 'string') return actor.outlet_id;
  try {
    return (await isOwned({ outlet_id: requestedOutletId }, actor)) ? requestedOutletId : null;
  } catch (err) {
    logger.warn('Socket outlet scope check failed', { error: err.message });
    return null;
  }
}

/**
 * Runs `action` with the scoped outlet id, or tells the client it was denied.
 * @param {import('socket.io').Socket} socket
 * @param {string} requestedOutletId
 * @param {(outletId: string) => void} action
 * @returns {Promise<void>}
 */
async function withOutlet(socket, requestedOutletId, action) {
  const scoped = await resolveOutletId(socket, requestedOutletId);
  if (!scoped) {
    socket.emit('join_denied', { outlet_id: requestedOutletId || null });
    logger.warn(`Socket ${socket.id} denied outlet ${requestedOutletId}`);
    return;
  }
  action(scoped);
}

/**
 * Initializes Socket.io on the HTTP server with CORS and namespace setup.
 * Creates /orders and /kitchen namespaces with room-based routing.
 * @param {import('http').Server} httpServer - Node HTTP server instance
 * @returns {Server} The Socket.io server instance
 */
function initializeSocket(httpServer) {
  io = new Server(httpServer, {
    cors: {
      // Same exact-origin allowlist as the HTTP API (config/cors.js). The old
      // check accepted ANY *.vercel.app origin with credentials — a hole.
      origin: function (origin, callback) {
        callback(null, require('../config/cors').isOriginAllowed(origin));
      },
      methods: ['GET', 'POST'],
      credentials: true,
    },
    pingTimeout: 60000,
    pingInterval: 25000,
    transports: ['websocket', 'polling'],
  });

  // Multi-instance broadcast (no-op without a real Redis). Fire-and-forget so
  // server boot isn't blocked on Redis connect.
  attachRedisAdapter(io);

  /* -- Orders Namespace -- */
  const ordersNs = io.of('/orders');
  ordersNs.use(socketAuth);
  ordersNs.on('connection', (socket) => {
    logger.info(`Orders socket connected: ${socket.id}`);

    socket.on('join_outlet', (outletId) => withOutlet(socket, outletId, (scoped) => {
      socket.join(`outlet:${scoped}`);
      logger.debug(`Socket ${socket.id} joined outlet:${scoped}`);
    }));

    socket.on('leave_outlet', (outletId) => withOutlet(socket, outletId, (scoped) => {
      socket.leave(`outlet:${scoped}`);
    }));

    socket.on('disconnect', (reason) => {
      logger.debug(`Orders socket disconnected: ${socket.id}, reason: ${reason}`);
    });
  });

  /* -- Kitchen Namespace -- */
  const kitchenNs = io.of('/kitchen');
  kitchenNs.use(socketAuth);
  kitchenNs.on('connection', (socket) => {
    logger.info(`Kitchen socket connected: ${socket.id}`);

    socket.on('join_outlet', (outletId) => withOutlet(socket, outletId, (scoped) => {
      socket.join(`outlet:${scoped}`);
      logger.debug(`Kitchen socket ${socket.id} joined outlet:${scoped}`);
    }));

    socket.on('join_station', (data) => {
      const [outletId, station] = typeof data === 'string'
        ? data.split(':')
        : [data?.outletId, data?.station];
      return withOutlet(socket, outletId, (scoped) => {
        socket.join(`outlet:${scoped}`);
        if (station) socket.join(`station:${scoped}:${station}`);
        logger.debug(`Kitchen socket ${socket.id} joined outlet:${scoped}, station:${station || 'ALL'}`);
      });
    });

    socket.on('kot_item_ready', (data) => withOutlet(socket, data?.outletId, (scoped) => {
      ordersNs.to(`outlet:${scoped}`).emit('kot_item_ready', data);
      logger.debug('KOT item ready event relayed', { kotId: data?.kotId, itemId: data?.itemId });
    }));

    socket.on('kot_complete', (data) => withOutlet(socket, data?.outletId, (scoped) => {
      ordersNs.to(`outlet:${scoped}`).emit('order_status_change', data);
      logger.debug('KOT complete event relayed', { kotId: data?.kotId });
    }));

    socket.on('disconnect', (reason) => {
      logger.debug(`Kitchen socket disconnected: ${socket.id}, reason: ${reason}`);
    });
  });

  logger.info('Socket.io initialized with /orders and /kitchen namespaces');
  return io;
}

/**
 * Returns the current Socket.io server instance.
 * @returns {Server|null}
 */
function getIO() {
  return io;
}

module.exports = { initializeSocket, getIO };
