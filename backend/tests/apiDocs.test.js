// The public documentation, as a person, an AI agent and a program that runs no scripts each receive it.
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mountApiDocs } from '../routes/apiDocs.js';
import { ENDPOINTS, INTERNAL_ENDPOINTS, openApiDocument } from '../services/apiCatalog.js';

const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'api-docs-'));
fs.copyFileSync(new URL('../../frontend/index.html', import.meta.url), path.join(dist, 'index.html'));
const servers = [];
const listen = async clientDist => {
  const app = express();
  mountApiDocs(app, clientDist);
  app.use((_req, res) => res.status(404).send('not here'));
  const server = createServer(app);
  servers.push(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
};
let base;
const get = async (url, headers) => {
  const response = await fetch(base + url, { headers });
  return { status: response.status, type: response.headers.get('content-type'), vary: response.headers.get('vary'), text: await response.text() };
};
beforeAll(async () => { base = await listen(dist); });
afterAll(async () => {
  await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
  fs.rmSync(dist, { recursive: true });
});

describe('public API documentation', () => {
  it('gives an AI agent the overview: how to call, the limits, and every endpoint a key can call', async () => {
    const { status, type, text } = await get('/llms.txt');
    expect([status, type]).toEqual([200, 'text/markdown; charset=utf-8']);
    expect(text).toContain('Authorization: Bearer');
    expect(text).toContain('RateLimit-Remaining');
    for (const { method, path: route, apiKey, deprecated } of ENDPOINTS) {
      expect(text.includes(`- \`${method} ${route.replace(/:(\w+)/g, '{$1}')}\` (`), `${method} ${route}`).toBe(Boolean((apiKey || route === '/api/health' || route === '/api/openapi.json') && !deprecated));
    }
  });

  it('links to sections that exist, which together document every endpoint', async () => {
    const { text } = await get('/llms.txt');
    const links = [...new Set([...text.matchAll(/\((http[^)]+\.md)\)/g)].map(([, link]) => link))];
    expect(links.length).toBeGreaterThan(5);
    for (const link of links) expect((await fetch(link)).status, link).toBe(200);
    const all = (await get('/docs.md')).text;
    for (const { method, path: route } of ENDPOINTS) expect(all).toContain(`### ${method} ${route.replace(/:(\w+)/g, '{$1}')}\n`);
    expect((await get('/docs/no-such-section.md')).status).toBe(404);
  });

  it('serves /docs as a page whose text is readable without scripts, and as Markdown when asked', async () => {
    const page = await get('/docs', { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' });
    expect(page.type).toContain('text/html');
    expect(page.vary).toContain('Accept');
    expect(page.text).toContain('<title>ReconCentral API documentation</title>');
    expect(page.text).toContain('rel="alternate" type="text/markdown" href="/llms.txt"');
    expect(page.text).toContain('JetBrains+Mono:wght@400;500');
    expect(page.text).toMatch(/<div id="root"><pre><code># ReconCentral API[\s\S]+GET \/api\/summary/);
    expect((await get('/docs')).type).toContain('text/html');
    expect((await get('/docs', { accept: 'text/markdown' })).text).toMatch(/^# ReconCentral API/);
  });

  it('repeats no address that is not a plain host name, and leaves /docs to the app when there is no build', async () => {
    const { text } = await new Promise((resolve, reject) => {
      import('node:http').then(({ get: request }) => request(`${base}/docs`, { headers: { host: 'x")<script>alert(1)</script>' } }, response => {
        let body = '';
        response.on('data', chunk => { body += chunk; }).on('end', () => resolve({ text: body }));
      }).on('error', reject));
    });
    expect(text).not.toContain('alert(1)');
    expect(text).toContain('curl "/api/summary');
    const bare = await listen(path.join(dist, 'missing'));
    expect((await fetch(`${bare}/docs`)).status).toBe(404);
    expect((await fetch(`${bare}/llms.txt`)).status).toBe(200);
  });

  it('names no internal endpoint', async () => {
    const paths = [...(await get('/docs.md')).text.matchAll(/### \w+ (\S+)/g)].map(([, route]) => route.replace(/\{(\w+)\}/g, ':$1'));
    expect(paths.filter(route => INTERNAL_ENDPOINTS.some(pattern => pattern.test(route)))).toEqual([]);
    expect(paths).toHaveLength(Object.values(openApiDocument.paths).flatMap(Object.keys).length);
  });
});
