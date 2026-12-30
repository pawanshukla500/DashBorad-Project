// The public API documentation is also the list of endpoints an API key may call, so it must match the real routes and the
// real role checks: a new route that is not documented, or a changed role, fails here.
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../utils/firebaseAdmin.js', () => ({
  auth: { verifyIdToken: async token => ({ uid: token, email: `${token}@example.com`, recon_role: token }), getUser: async () => ({}) },
  getStorageBucket: () => ({}),
}));
vi.mock('../services/reportCache.js', async original => ({
  ...(await original()), reportCacheMiddleware: () => (_req, _res, next) => next(), invalidateReportCache: () => {},
}));

const { mountApiRoutes } = await import('../routes/index.js');
const { ENDPOINTS, INTERNAL_ENDPOINTS, apiKeyCanCall, openApiDocument } = await import('../services/apiCatalog.js');
const { mountedRoutes, samplePath, stubbedApp } = await import('./helpers/mountedRoutes.js');

const ROLES = ['viewer', 'analyst', 'operator', 'admin'];
const PUBLIC = ['GET /api/health', 'GET /api/openapi.json'];
const name = ({ method, path }) => `${method} ${path}`;
const isInternal = path => INTERNAL_ENDPOINTS.some(pattern => pattern.test(path));
// SOR checks the portal and the stream before it answers.
const sample = path => samplePath(path.replace(':portal', 'zepto').replace(':stream', 'invoice'));

describe('API catalogue', () => {
  const routes = [...new Map(mountedRoutes(mountApiRoutes).map(route => [name(route), route])).values()];
  let server;
  let base;
  beforeAll(async () => {
    server = createServer(stubbedApp(mountApiRoutes));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(() => new Promise(resolve => server.close(resolve)));

  it('documents every mounted route except the internal ones, and nothing else', () => {
    expect(routes.length).toBeGreaterThan(200);
    const documented = ENDPOINTS.map(name).filter(key => !PUBLIC.includes(key)).sort();
    expect(documented).toEqual(routes.filter(route => !isInternal(route.path)).map(name).sort());
  });

  it('states the least role each route really enforces', async () => {
    const enforced = {};
    for (const { method, path } of ENDPOINTS.filter(endpoint => !PUBLIC.includes(name(endpoint)))) {
      for (const role of ROLES) {
        const response = await fetch(base + sample(path), { method, headers: { authorization: `Bearer ${role}` } });
        const reached = await response.text();
        if (response.status !== 200) continue;
        expect(reached).toBe(`reached ${method} ${path}`);
        enforced[`${method} ${path}`] = role;
        break;
      }
    }
    expect(enforced).toEqual(Object.fromEntries(ENDPOINTS.filter(endpoint => endpoint.role).map(endpoint => [name(endpoint), endpoint.role])));
  }, 60_000);

  it('refuses every route without a sign-in or a key, except the two sign-in steps', async () => {
    const open = [];
    for (const { method, path } of routes) {
      const response = await fetch(base + sample(path), { method });
      if (response.status !== 401) open.push(`${response.status} ${method} ${path}`);
    }
    // These two verify the Firebase token in their own handler, which is stubbed here.
    expect(open).toEqual(['200 POST /api/auth/sync-user', '200 POST /api/auth/desktop-login']);
  }, 60_000);

  it('lets a key call only documented endpoints that need less than an administrator', () => {
    const allowed = routes.filter(route => apiKeyCanCall(route.method, sample(route.path))).map(name).sort();
    expect(allowed).toEqual(ENDPOINTS.filter(endpoint => endpoint.apiKey).map(name).sort());
    expect(ENDPOINTS.filter(endpoint => endpoint.apiKey && endpoint.role === 'admin')).toEqual([]);
    for (const [method, path] of [['GET', '/api/api-keys'], ['POST', '/api/api-keys'], ['GET', '/api/auth/me'],
      ['GET', '/api/auth/desktop-config'], ['GET', '/api/marketplace-accounts/1/reveal'], ['GET', '/api/agent/status'], ['GET', '/api/unknown']]) {
      expect(apiKeyCanCall(method, path)).toBe(false);
    }
    expect(apiKeyCanCall('GET', '/API/Summary/')).toBe(true);
    expect(apiKeyCanCall('HEAD', '/api/summary')).toBe(true);
    expect(apiKeyCanCall('POST', '/api/summary')).toBe(false);
  });

  it('describes every parameter, resolves every reference and names no internal endpoint', () => {
    const operations = Object.values(openApiDocument.paths).flatMap(methods => Object.values(methods));
    expect(new Set(operations.map(operation => operation.operationId)).size).toBe(ENDPOINTS.length);
    for (const operation of operations) {
      expect(operation.summary, operation.operationId).toBeTruthy();
      for (const parameter of operation.parameters) expect(parameter.description, `${operation.operationId} ${parameter.name}`).toBeTruthy();
      for (const { schema } of Object.values(operation.requestBody?.content || {})) {
        for (const [field, property] of Object.entries(schema.properties)) expect(property.description, `${operation.operationId} ${field}`).toBeTruthy();
      }
    }
    for (const [, target] of JSON.stringify(openApiDocument).matchAll(/"\$ref":"#\/([^"]+)"/g)) {
      expect(target.split('/').reduce((node, key) => node?.[key], openApiDocument), target).toBeTruthy();
    }
    expect(Object.keys(openApiDocument.paths).filter(path => isInternal(path.replace(/\{(\w+)\}/g, ':$1')))).toEqual([]);
  });
});
