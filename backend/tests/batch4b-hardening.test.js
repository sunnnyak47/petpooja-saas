/**
 * Batch 4B hardening: security headers, Sentry honest-off, log hygiene.
 * Pure unit tests — no DB/network.
 */
const { additionalHeaders } = require('../src/middleware/security.middleware');

describe('additionalHeaders', () => {
  test('sets hardened headers and drops X-Powered-By', () => {
    const headers = {};
    const res = {
      setHeader: (k, v) => { headers[k] = v; },
      removeHeader: (k) => { headers[k] = undefined; },
    };
    let nextCalled = false;
    additionalHeaders({}, res, () => { nextCalled = true; });
    expect(nextCalled).toBe(true);
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
    expect(headers['X-Frame-Options']).toBe('DENY');
    expect(headers['X-XSS-Protection']).toBe('0');
    expect(headers['X-DNS-Prefetch-Control']).toBe('off');
    expect(headers['X-Download-Options']).toBe('noopen');
    expect(headers['X-Permitted-Cross-Domain-Policies']).toBe('none');
    expect(headers['Cross-Origin-Opener-Policy']).toBe('same-origin');
    expect(headers['X-Powered-By']).toBeUndefined();
  });
});

describe('sentry hook', () => {
  test('honest-off without SENTRY_DSN; capture is a safe no-op', () => {
    delete process.env.SENTRY_DSN;
    jest.resetModules();
    const sentry = require('../src/config/sentry');
    expect(sentry.sentryState()).toBe('off');
    expect(() => sentry.captureException(new Error('boom'), { path: '/x' })).not.toThrow();
  });
});

describe('request logging hygiene', () => {
  test('prod logger emits structured JSON with path only (no query string)', async () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    jest.resetModules();
    const logger = require('../src/config/logger');
    const lines = [];
    const origInfo = logger.info.bind(logger);
    logger.info = (msg) => { lines.push(String(msg)); };
    const express = require('express');
    const request = require('supertest');
    const { httpLogger } = require('../src/middleware/logger.middleware');
    const app = express();
    app.use((req, res, next) => { req.id = 'req-1'; next(); });
    app.use(httpLogger());
    app.get('/metrics', (req, res) => res.json({ ok: true }));
    await request(app).get('/metrics?token=SUPERSECRET').expect(200);
    // morgan logs on response finish; give it a tick
    await new Promise((r) => setTimeout(r, 50));
    logger.info = origInfo;
    process.env.NODE_ENV = prevEnv;
    const line = lines.find((l) => l.includes('http_request'));
    expect(line).toBeTruthy();
    expect(line).not.toContain('SUPERSECRET');
    const parsed = JSON.parse(line);
    expect(parsed.path).toBe('/metrics');
    expect(parsed.status).toBe(200);
    expect(parsed.request_id).toBe('req-1');
  });
});
