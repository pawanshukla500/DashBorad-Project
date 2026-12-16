import { describe, expect, it, vi } from 'vitest';
import { gzipSync } from 'node:zlib';
import { createSpApiClient, collectPages, redactForLog, SpApiError } from '../services/amazonSpApi/client.js';
import { createCredentialProvider, secretNames, SecretsError } from '../services/amazonSpApi/secrets.js';

const CREDS = { clientId: 'cid', clientSecret: 'csecret', refreshToken: 'rtoken' };
const json = (body, status = 200, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: name => headers[name.toLowerCase()] ?? null },
  json: async () => body,
});

function makeClient(handler, options = {}) {
  let clock = 1_000_000;
  const fetchImpl = vi.fn(async (url, init) => {
    if (String(url).startsWith('https://api.amazon.com/auth/o2/token')) return json({ access_token: 'AT', expires_in: 3600 });
    return handler(String(url), init);
  });
  const sleep = vi.fn(async ms => { clock += ms; });
  const client = createSpApiClient({ getCredentials: async () => CREDS, fetchImpl, sleep, now: () => clock, ...options });
  return { client, fetchImpl, sleep };
}

describe('SP-API client', () => {
  it('rejects a non-Amazon endpoint', () => {
    expect(() => createSpApiClient({ getCredentials: async () => CREDS, endpoint: 'https://evil.example.com' })).toThrow(/sellingpartnerapi/);
  });

  it('reuses the LWA access token and sends it in x-amz-access-token', async () => {
    const { client, fetchImpl } = makeClient(async () => json({ ok: true }));
    await client.request('getReport', 'GET', '/x');
    await client.request('getReport', 'GET', '/y');
    const tokenCalls = fetchImpl.mock.calls.filter(([u]) => String(u).includes('auth/o2/token'));
    expect(tokenCalls).toHaveLength(1);
    expect(fetchImpl.mock.calls.at(-1)[1].headers['x-amz-access-token']).toBe('AT');
  });

  it('retries a 429 with Retry-After and then succeeds', async () => {
    let calls = 0;
    const { client, sleep } = makeClient(async () => (++calls === 1 ? json({ errors: [{ code: 'QuotaExceeded' }] }, 429, { 'retry-after': '7' }) : json({ ok: true })));
    await expect(client.request('getReport', 'GET', '/x')).resolves.toEqual({ ok: true });
    expect(sleep).toHaveBeenCalledWith(7000);
  });

  it('pauses after every request, even between different operations, and never between calls of none', async () => {
    const { client, sleep } = makeClient(async () => json({ ok: true }));
    await client.request('getReport', 'GET', '/a');
    expect(sleep).not.toHaveBeenCalled(); // first call goes straight out
    await client.request('getOrder', 'GET', '/b'); // an operation with no per-operation gap
    expect(sleep).toHaveBeenCalledWith(1000);
  });

  it('slows down to the rate Amazon reports in x-amzn-RateLimit-Limit', async () => {
    const { client, sleep } = makeClient(async () => json({ ok: true }, 200, { 'x-amzn-ratelimit-limit': '0.2' }));
    await client.request('getOrder', 'GET', '/a');
    await client.request('getOrder', 'GET', '/b');
    expect(sleep).toHaveBeenCalledWith(5000); // 1 / 0.2 per second
  });

  it('does not retry a 400 and keeps secrets out of the message', async () => {
    const { client, fetchImpl } = makeClient(async () => json({ errors: [{ code: 'InvalidInput', message: 'bad window' }] }, 400));
    const error = await client.request('getReport', 'GET', '/x').catch(e => e);
    expect(error).toBeInstanceOf(SpApiError);
    expect(error.retriable).toBe(false);
    expect(error.message).not.toMatch(/AT|rtoken|csecret/);
    expect(fetchImpl.mock.calls.filter(([u]) => !String(u).includes('auth/o2'))).toHaveLength(1);
  });

  it('fails an LWA error without retrying and without leaking the refresh token', async () => {
    const fetchImpl = vi.fn(async () => json({ error: 'invalid_grant', error_description: 'revoked' }, 400));
    const client = createSpApiClient({ getCredentials: async () => CREDS, fetchImpl, sleep: async () => {} });
    const error = await client.request('getReport', 'GET', '/x').catch(e => e);
    expect(error.message).toContain('invalid_grant');
    expect(error.message).not.toContain('rtoken');
  });

  it('gives up after the retry budget on persistent 503', async () => {
    const { client } = makeClient(async () => json({}, 503));
    await expect(client.request('getReport', 'GET', '/x')).rejects.toMatchObject({ status: 503, retriable: true });
  });

  it('downloads a report in memory and gunzips it; CANCELLED means no data', async () => {
    const tsv = 'a\tb\n1\t2\n';
    const { client } = makeClient(async url => {
      if (url.endsWith('/reports')) return json({ reportId: 'R1' });
      if (url.includes('/reports/R1')) return json({ processingStatus: 'DONE', reportDocumentId: 'D1' });
      if (url.includes('/documents/D1')) return json({ url: 'https://s3.example/doc', compressionAlgorithm: 'GZIP' });
      if (url === 'https://s3.example/doc') return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => gzipSync(Buffer.from(tsv)) };
      throw new Error(`unexpected ${url}`);
    });
    const result = await client.fetchReport({ reportType: 'X' });
    expect(result.status).toBe('DONE');
    expect(result.buffer.toString()).toBe(tsv);

    const { client: cancelled } = makeClient(async url => (url.endsWith('/reports') ? json({ reportId: 'R2' }) : json({ processingStatus: 'CANCELLED' })));
    await expect(cancelled.fetchReport({ reportType: 'X' })).resolves.toMatchObject({ status: 'CANCELLED', buffer: null });
  });

  it('refuses a gzip that expands past the size limit', async () => {
    const { client } = makeClient(async url => {
      if (url.endsWith('/reports')) return json({ reportId: 'R1' });
      if (url.includes('/reports/R1')) return json({ processingStatus: 'DONE', reportDocumentId: 'D1' });
      if (url.includes('/documents/D1')) return json({ url: 'https://s3.example/doc', compressionAlgorithm: 'GZIP' });
      return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => gzipSync(Buffer.alloc(10_000, 'a')) };
    }, { maxReportBytes: 1_000 });
    await expect(client.fetchReport({ reportType: 'X' })).rejects.toMatchObject({ code: 'REPORT_TOO_LARGE' });
  });

  it('collects every page and stops on a missing token', async () => {
    const pages = { null: { items: [1, 2], next: 'a' }, a: { items: [3], next: null } };
    await expect(collectPages(async token => pages[token])).resolves.toEqual([1, 2, 3]);
    await expect(collectPages(async () => ({ items: [], next: 'loop' }), { maxPages: 3 })).rejects.toMatchObject({ code: 'PAGINATION_LIMIT' });
  });

  it('redacts secret-looking keys for logging', () => {
    expect(redactForLog({ a: 1, refresh_token: 'x', nested: { client_secret: 'y' } })).toEqual({ a: 1, refresh_token: '[redacted]', nested: { client_secret: '[redacted]' } });
  });
});

describe('SP-API credential provider', () => {
  const secretClient = (store, calls = []) => ({
    accessSecretVersion: vi.fn(async ({ name }) => {
      calls.push(name);
      const value = store[name.split('/secrets/')[1].split('/')[0]];
      if (value === undefined) throw Object.assign(new Error('NOT_FOUND ' + name), { code: 5 });
      return [{ payload: { data: Buffer.from(value) } }];
    }),
  });

  it('reads the three secrets from Secret Manager and caches them', async () => {
    const calls = [];
    const names = secretNames({});
    const client = secretClient({ [names.clientId]: 'cid', [names.clientSecret]: 'cs', [names.refreshToken]: 'rt' }, calls);
    const get = createCredentialProvider({ env: { GCP_PROJECT_ID: 'proj', AMAZON_SPAPI_SECRET_VERSION: '3' }, clientFactory: async () => client });
    await expect(get()).resolves.toEqual({ clientId: 'cid', clientSecret: 'cs', refreshToken: 'rt' });
    await get();
    expect(calls).toHaveLength(3);
    expect(calls[0]).toBe('projects/proj/secrets/amazon-spapi-lwa-client-id/versions/3');
  });

  it('fails closed when a secret is missing and never falls back to env', async () => {
    const get = createCredentialProvider({
      env: { GCP_PROJECT_ID: 'proj', LWA_CLIENT_ID: 'x', LWA_CLIENT_SECRET: 'y', SP_API_REFRESH_TOKEN: 'z' },
      clientFactory: async () => secretClient({}),
    });
    await expect(get()).rejects.toBeInstanceOf(SecretsError);
  });

  it('refuses env credentials in production unless explicitly allowed', async () => {
    const env = { NODE_ENV: 'production', LWA_CLIENT_ID: 'x', LWA_CLIENT_SECRET: 'y', SP_API_REFRESH_TOKEN: 'z' };
    await expect(createCredentialProvider({ env })()).rejects.toThrow(/Secret Manager/);
    await expect(createCredentialProvider({ env: { ...env, AMAZON_SPAPI_ALLOW_ENV: 'true' } })()).resolves.toMatchObject({ clientId: 'x' });
  });

  it('uses env in development', async () => {
    await expect(createCredentialProvider({ env: { LWA_CLIENT_ID: 'a', LWA_CLIENT_SECRET: 'b', SP_API_REFRESH_TOKEN: 'c' } })()).resolves.toEqual({ clientId: 'a', clientSecret: 'b', refreshToken: 'c' });
  });
});
