/**
 * @fileoverview Redis client configuration.
 *
 * When REDIS_URL is configured, a real ioredis client is used. When it is
 * absent (or the real client fails), we fall back to an IN-PROCESS TTL store
 * that actually stores values — logout/token revocation, session revocation,
 * login lockout and OTP therefore keep working on a single instance instead
 * of silently no-oping (the previous mock returned null/1 for everything,
 * which disabled all of those protections in production).
 *
 * LIMITATION: the in-process store is per-process. With more than one
 * backend instance, a token revoked on instance A is not revoked on
 * instance B, and lockout/OTP counters are not shared. Set REDIS_URL to a
 * real Redis before scaling beyond one instance. A loud warning is logged
 * at startup whenever the fallback is active in production.
 */

const Redis = require('ioredis');
const logger = require('./logger');

/** @type {object|null} */
let redisClient = null;

/**
 * The underlying (unwrapped) ioredis instance, or null when running on the
 * no-op mock. Consumers that need raw command access (e.g. the shared
 * rate-limit store) use this via getRawRedisClient() and MUST handle errors
 * themselves — the wrapper's fallback semantics do not apply to it.
 * @type {import('ioredis').Redis|null}
 */
let rawClient = null;

/** @type {'redis'|'in-process'|null} */
let redisMode = null;

/**
 * Creates an in-process Redis-compatible TTL store.
 * Supports the command subset the codebase uses: get/set/setex/del/incr/
 * expire/ttl/exists/keys/hget/hset/hdel/hgetall/publish.
 * @returns {object} Redis-like client backed by Maps
 */
function createInProcessRedis() {
  // key -> { value: string, expiresAt: number|null }
  const strings = new Map();
  // key -> Map(field -> string)
  const hashes = new Map();

  function liveEntry(key) {
    const entry = strings.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      strings.delete(key);
      return null;
    }
    return entry;
  }

  // Periodic sweep so expired keys do not accumulate forever.
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of strings) {
      if (entry.expiresAt !== null && entry.expiresAt <= now) strings.delete(key);
    }
  }, 60000);
  if (typeof sweep.unref === 'function') sweep.unref();

  return {
    status: 'in-process',
    async get(key) {
      const entry = liveEntry(key);
      return entry ? entry.value : null;
    },
    async set(key, value, ...options) {
      let expiresAt = null;
      for (let i = 0; i < options.length; i += 1) {
        const opt = String(options[i]).toUpperCase();
        if (opt === 'EX') expiresAt = Date.now() + Number(options[i + 1]) * 1000;
        if (opt === 'PX') expiresAt = Date.now() + Number(options[i + 1]);
        if (opt === 'NX' && liveEntry(key)) return null;
      }
      strings.set(key, { value: String(value), expiresAt });
      return 'OK';
    },
    async setex(key, seconds, value) {
      strings.set(key, { value: String(value), expiresAt: Date.now() + Number(seconds) * 1000 });
      return 'OK';
    },
    async del(...keys) {
      let removed = 0;
      for (const key of keys.flat()) {
        if (strings.delete(key)) removed += 1;
        if (hashes.delete(key)) removed += 1;
      }
      return removed;
    },
    async incr(key) {
      const entry = liveEntry(key);
      const next = (entry ? parseInt(entry.value, 10) || 0 : 0) + 1;
      strings.set(key, {
        value: String(next),
        expiresAt: entry ? entry.expiresAt : null,
      });
      return next;
    },
    async expire(key, seconds) {
      const entry = liveEntry(key);
      if (!entry) return 0;
      entry.expiresAt = Date.now() + Number(seconds) * 1000;
      return 1;
    },
    async ttl(key) {
      const entry = liveEntry(key);
      if (!entry) return -2;
      if (entry.expiresAt === null) return -1;
      return Math.max(0, Math.round((entry.expiresAt - Date.now()) / 1000));
    },
    async exists(...keys) {
      return keys.flat().filter((key) => liveEntry(key) || hashes.has(key)).length;
    },
    async keys(pattern = '*') {
      const regex = new RegExp(
        `^${String(pattern).split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`
      );
      return [...strings.keys()].filter((key) => liveEntry(key) && regex.test(key));
    },
    async hget(key, field) {
      const hash = hashes.get(key);
      return hash && hash.has(field) ? hash.get(field) : null;
    },
    async hset(key, field, value) {
      if (!hashes.has(key)) hashes.set(key, new Map());
      const hash = hashes.get(key);
      const isNew = !hash.has(field);
      hash.set(field, String(value));
      return isNew ? 1 : 0;
    },
    async hdel(key, ...fields) {
      const hash = hashes.get(key);
      if (!hash) return 0;
      let removed = 0;
      for (const field of fields.flat()) if (hash.delete(field)) removed += 1;
      return removed;
    },
    async hgetall(key) {
      const hash = hashes.get(key);
      return hash ? Object.fromEntries(hash) : {};
    },
    async publish() {
      // No cross-process pub/sub in-process; socket.io uses its own adapter
      // config and does not depend on this for single-instance operation.
      return 0;
    },
    on() {},
    async quit() {
      clearInterval(sweep);
      strings.clear();
      hashes.clear();
    },
    // Test/maintenance helper: wipe all keys without killing the store.
    async flushall() {
      strings.clear();
      hashes.clear();
      return 'OK';
    },
  };
}

const COMMANDS = [
  'get', 'set', 'setex', 'del', 'incr', 'expire', 'ttl', 'exists', 'keys',
  'hget', 'hset', 'hdel', 'hgetall', 'publish',
];

/**
 * Wraps a real ioredis client. On the first command failure the wrapper
 * permanently switches to the in-process store (and replays that command
 * against it) so auth-critical operations — revocation, lockout, OTP —
 * never silently no-op. It does not flip back if Redis recovers, because
 * state written to the in-process store during the outage must stay
 * authoritative for this process; restart to return to real Redis.
 * @param {object} client - real ioredis client
 * @returns {object} safe wrapper
 */
function wrapWithFallback(client) {
  const fallback = createInProcessRedis();
  let useFallback = false;

  const safe = {};
  COMMANDS.forEach((cmd) => {
    safe[cmd] = async (...args) => {
      if (useFallback) return fallback[cmd](...args);
      try {
        return await client[cmd](...args);
      } catch (err) {
        useFallback = true;
        redisMode = 'in-process';
        logger.error(
          `Redis '${cmd}' failed (${err.message}) — switching to IN-PROCESS store. `
          + 'Revocation/lockout/OTP keep working on THIS instance only; '
          + 'fix REDIS_URL and restart to return to shared Redis.'
        );
        return fallback[cmd](...args);
      }
    };
  });

  safe.on = (event, handler) => {
    if (typeof client.on === 'function') client.on(event, handler);
  };
  safe.quit = async () => {
    try { await fallback.quit(); } catch (_) { /* ignore */ }
    if (typeof client.quit === 'function') {
      try { await client.quit(); } catch (_) { /* ignore */ }
    }
  };
  Object.defineProperty(safe, 'status', {
    get: () => (useFallback ? 'in-process' : (client.status || 'wrapped')),
  });

  return safe;
}

/**
 * Returns the shared Redis client, initialising it on first call.
 * REDIS_URL unset/'mock' → in-process TTL store (loud warning in prod).
 * @returns {object} Redis client or in-process store
 */
function getRedisClient() {
  if (redisClient) return redisClient;

  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl || redisUrl === 'mock') {
    redisMode = 'in-process';
    if (process.env.NODE_ENV === 'production') {
      logger.error(
        'REDIS_URL is not configured — using IN-PROCESS store for token '
        + 'revocation, session revocation, login lockout and OTP. This is '
        + 'correct ONLY for a single backend instance; set REDIS_URL before scaling.'
      );
    } else {
      logger.warn('REDIS_URL not set — using in-process store (single-instance only).');
    }
    redisClient = createInProcessRedis();
    return redisClient;
  }

  const realClient = new Redis(redisUrl, {
    maxRetriesPerRequest: 0,      // don't retry per-command
    enableOfflineQueue: false,    // fail fast
    lazyConnect: true,
    connectTimeout: 2000,         // fail connection fast (2s)
    commandTimeout: 2000,         // fail commands fast (2s)
    retryStrategy: (times) => {
      if (times > 3) {
        logger.error('Redis connection failed permanently — commands will use the in-process store.');
        return null;
      }
      return Math.min(times * 200, 1000);
    },
  });

  realClient.on('error', (err) => {
    logger.warn(`Redis connection error: ${err.message}`);
  });
  realClient.on('connect', () => {
    logger.info('Redis connected.');
  });

  rawClient = realClient;
  redisMode = 'redis';
  redisClient = wrapWithFallback(realClient);
  return redisClient;
}

/** @returns {'redis'|'in-process'|null} Which backing store is active. */
function getRedisMode() {
  return redisMode;
}

/**
 * Returns the underlying ioredis instance, or null when Redis is not
 * configured (mock mode). Unlike getRedisClient(), errors are NOT swallowed:
 * callers (e.g. the shared rate-limit store) must degrade gracefully on their
 * own. Check `client.status === 'ready'` before relying on it.
 * @returns {import('ioredis').Redis|null}
 */
function getRawRedisClient() {
  if (!redisClient) getRedisClient();
  return rawClient;
}

/**
 * Gracefully disconnects Redis / clears the in-process store.
 * @returns {Promise<void>}
 */
async function disconnectRedis() {
  if (redisClient) {
    try {
      if (typeof redisClient.quit === 'function') await redisClient.quit();
    } catch (_) { /* ignore */ }
  }
  redisClient = null;
  rawClient = null;
  redisMode = null;
}

module.exports = {
  getRedisClient, getRawRedisClient, disconnectRedis, createInProcessRedis, getRedisMode,
};
