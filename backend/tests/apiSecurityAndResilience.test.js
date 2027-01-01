import { describe, expect, it, beforeAll, afterAll, vi } from 'vitest';
import { app, setDatabaseSchemaReadyForTesting, publicDatabaseStatus, healthCheckHandler } from '../server.js';
import { getDatabaseStatus, isDbConfigured, resolvePgConfig } from '../db/index.js';
import { auth } from '../utils/firebaseAdmin.js';

// Always this dummy URL, even when backend/.env supplies a real one: `.invalid`
// (RFC 6761) never resolves, so the result does not depend on whatever listens
// on 127.0.0.1:5432 (e.g. the SSH tunnel to production).
const DUMMY_DATABASE_URL = 'postgresql://test_ci_user:test_ci_dummy_pass@recon-ci.invalid:5432/recon_ci';

describe('API Security and Database Resilience Suite', () => {
  const originalDbUrl = process.env.DATABASE_URL;

  beforeAll(() => {
    setDatabaseSchemaReadyForTesting(true);
    process.env.DATABASE_URL = DUMMY_DATABASE_URL;
  });

  afterAll(() => {
    setDatabaseSchemaReadyForTesting(false);
    if (originalDbUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = originalDbUrl;
    }
  });
  describe('Database Resilience & Transport Security', () => {
    it('successfully resolves database configuration from environment cascade', async () => {
      const configured = await isDbConfigured();
      expect(configured).toBe(true);

      const status = getDatabaseStatus();
      expect(status.configured).toBe(true);
      expect(status.transport).toBeDefined();
      expect(status.transport).toHaveProperty('productionReady');
      // Passwords or sensitive connection strings must never be leaked in status
      expect(status).not.toHaveProperty('password');
      if (process.env.DATABASE_URL) {
        try {
          const parsed = new URL(process.env.DATABASE_URL);
          if (parsed.password) {
            expect(JSON.stringify(status)).not.toContain(parsed.password);
          }
        } catch { /* ignore URL parse errors */ }
      }
    });

    it('verifies resolvePgConfig enforces secure connection options', () => {
      const config = resolvePgConfig();
      expect(config).toBeDefined();
      expect(config.keepAlive).toBe(true);
      expect(config.keepAliveInitialDelayMillis).toBe(10_000);
      expect(config.connectionTimeoutMillis).toBeGreaterThanOrEqual(5_000);
      expect(config.statement_timeout).toBeGreaterThanOrEqual(5_000);
    });
  });

  describe('API Security & Authentication Boundaries', () => {
    it('blocks unauthenticated access to protected report and mutation endpoints', async () => {
      const server = app.listen(0);
      const port = server.address().port;
      const baseUrl = `http://127.0.0.1:${port}`;

      try {
        // Protected endpoints should require Firebase token and return 401
        const endpoints = [
          { url: `${baseUrl}/api/summary`, method: 'GET' },
          { url: `${baseUrl}/api/export/monthly-summary`, method: 'GET' },
          { url: `${baseUrl}/api/sor/myntra-jabong/ledger`, method: 'GET' },
          { url: `${baseUrl}/api/marketplace-accounts`, method: 'GET' },
          { url: `${baseUrl}/api/rate-card/config`, method: 'GET' },
        ];

        for (const ep of endpoints) {
          const res = await fetch(ep.url, { method: ep.method });
          expect(res.status, `Endpoint ${ep.url} should reject unauthenticated request`).toBe(401);
          const data = await res.json();
          expect(data).toHaveProperty('error');
        }
      } finally {
        server.close();
      }
    });

    it('health check endpoints return safe public status without sensitive credentials', async () => {
      const server = app.listen(0);
      const port = server.address().port;
      const baseUrl = `http://127.0.0.1:${port}`;

      try {
        const res = await fetch(`${baseUrl}/health`);
        // The dummy host can never connect, so this is always the degraded path.
        expect(res.status).toBe(503);
        const data = await res.json();
        expect(data).toHaveProperty('status', 'degraded');
        expect(data).toHaveProperty('dbConnected', false);
        expect(data).toHaveProperty('dataSource', 'sql');
        
        // Ensure no internal DB URL with credentials leaks to external callers
        const bodyStr = JSON.stringify(data);
        expect(bodyStr).not.toContain('postgres://');
        expect(bodyStr).not.toContain('postgresql://');
        expect(bodyStr).not.toContain('password');
        if (process.env.DATABASE_URL) {
          try {
            const parsed = new URL(process.env.DATABASE_URL);
            if (parsed.password) {
              expect(bodyStr).not.toContain(parsed.password);
            }
            expect(bodyStr).not.toContain(process.env.DATABASE_URL);
          } catch { /* ignore URL parse errors */ }
        }

        // Exercise public health projection branch directly to verify internal diagnostic field omission
        const internalDiagnosticDetail = {
          configured: true,
          connected: true,
          lastSuccessAt: Date.now(),
          schemaReady: true,
          engine: 'postgresql',
          transport: { tlsEnabled: true, productionReady: true },
          pool: { totalCount: 5, idleCount: 4, waitingCount: 0 },
          internalError: 'PostgreSQL connection timeout on internal socket',
          lastError: 'connection refused 200.141.1.119:5433',
        };
        const publicProjection = publicDatabaseStatus(internalDiagnosticDetail);
        expect(publicProjection).toEqual({
          configured: true,
          connected: true,
          lastSuccessAt: internalDiagnosticDetail.lastSuccessAt,
          schemaReady: true,
          engine: 'postgresql',
        });
        expect(publicProjection).not.toHaveProperty('transport');
        expect(publicProjection).not.toHaveProperty('pool');
        expect(publicProjection).not.toHaveProperty('internalError');
        expect(publicProjection).not.toHaveProperty('lastError');

        // Exercise the handler from a simulated non-loopback public caller address
        let publicHandlerResponse = null;
        const mockPublicRes = {
          status(code) {
            return {
              json(payload) {
                publicHandlerResponse = { status: code, payload };
              },
            };
          },
        };
        await healthCheckHandler({ socket: { remoteAddress: '203.0.113.1' } }, mockPublicRes);
        expect(publicHandlerResponse).toBeDefined();
        expect(publicHandlerResponse.payload).toBeDefined();
        expect(publicHandlerResponse.payload.database).toBeDefined();
        expect(publicHandlerResponse.payload.database).not.toHaveProperty('transport');
        expect(publicHandlerResponse.payload.database).not.toHaveProperty('pool');
        expect(publicHandlerResponse.payload.database).not.toHaveProperty('lastError');
      } finally {
        server.close();
      }
    }, 15_000);

    it('serves the API documentation to anyone, and lets no page run foreign scripts', async () => {
      const server = app.listen(0);
      try {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/openapi.json`);
        expect(response.status).toBe(200);
        expect((await response.json()).openapi).toBe('3.1.0');
        const policy = response.headers.get('content-security-policy');
        expect(policy).toContain("default-src 'self'");
        expect(policy.match(/script-src[^;]*/)[0]).not.toMatch(/unsafe|\*|data:/);
      } finally {
        server.close();
      }
    });

    it('handles malformed JSON payloads gracefully without exposing stack traces', async () => {
      const server = app.listen(0);
      const port = server.address().port;
      const baseUrl = `http://127.0.0.1:${port}`;

      try {
        const res = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{ malformed json: true, ',
        });

        // Malformed JSON should return 400 Bad Request
        expect(res.status).toBe(400);
        const data = await res.json();
        expect(data).toHaveProperty('error');
        expect(data).not.toHaveProperty('stack');
      } finally {
        server.close();
      }
    });

    it('reads a request without a body, and a list in the address, the way the routes expect', async () => {
      const admin = { uid: 'no-body', email: 'admin@example.com', recon_role: 'admin' };
      const spies = [vi.spyOn(auth, 'verifyIdToken').mockResolvedValue(admin), vi.spyOn(auth, 'getUser').mockResolvedValue({})];
      const server = app.listen(0);
      try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api/charges`, { method: 'POST', headers: { Authorization: 'Bearer test' } });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toMatch(/^key and label are required/);
      } finally {
        server.close();
        spies.forEach(spy => spy.mockRestore());
      }
      expect(app.get('query parser fn')('marketplace[]=amazon&marketplace[]=ajio')).toEqual({ marketplace: ['amazon', 'ajio'] });
    });

    it('answers 400, never a server error, for a repeated filter, a NUL character, a bad id or an empty rate check', async () => {
      const admin = { uid: 'bad-input', email: 'admin@example.com', recon_role: 'admin' };
      const spies = [vi.spyOn(auth, 'verifyIdToken').mockResolvedValue(admin), vi.spyOn(auth, 'getUser').mockResolvedValue({})];
      const server = app.listen(0);
      try {
        for (const [method, path] of [
          ['GET', '/api/reconcile/by-order?orderId=A&orderId=B'],
          ['GET', '/api/top-products?marketplace[a]=amazon'],
          ['GET', '/api/order/A%00'],
          ['PUT', '/api/marketplace-accounts/abc'],
          ['POST', '/api/rate-card/daily-validation/evaluate'],
        ]) {
          const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
            method,
            headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' },
            body: method === 'GET' ? undefined : '{}',
          });
          expect(res.status, path).toBe(400);
        }
      } finally {
        server.close();
        spies.forEach(spy => spy.mockRestore());
      }
    });
  });
});
