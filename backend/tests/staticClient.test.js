import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mountClient } from '../utils/staticClient.js';

// The SPA must survive a deploy: hashed bundles are cached forever, index.html
// always revalidates, and a missing bundle is a 404 (never index.html served
// as JavaScript, which surfaces as "Failed to fetch dynamically imported module").
describe('mountClient', () => {
  let dir;
  let server;
  let base;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'client-dist-'));
    fs.mkdirSync(path.join(dir, 'assets'));
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><div id="root"></div>');
    fs.writeFileSync(path.join(dir, 'assets', 'index-abc123.js'), 'console.log(1)');
    fs.writeFileSync(path.join(dir, 'favicon.svg'), '<svg/>');
    const app = express();
    app.get('/api/ping', (_req, res) => res.json({ ok: true }));
    expect(mountClient(app, dir)).toBe(true);
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(() => {
    server?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('returns false when the build directory is missing', () => {
    expect(mountClient(express(), path.join(dir, 'nope'))).toBe(false);
  });

  it('caches hashed bundles as immutable', async () => {
    const res = await fetch(`${base}/assets/index-abc123.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('immutable');
  });

  it('makes index.html and deep links revalidate on every load', async () => {
    for (const route of ['/', '/docs', '/rate-card-config', '/sor/zepto']) {
      const res = await fetch(`${base}${route}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-cache');
      expect(await res.text()).toContain('id="root"');
    }
  });

  it('answers a stale bundle request with 404 instead of index.html', async () => {
    const res = await fetch(`${base}/assets/RateCardConfigPage-old999.js`);
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain('id="root"');
  });

  it('answers other missing files with 404', async () => {
    for (const name of ['robots-missing.txt', '.hidden', 'backend/.hidden']) {
      expect((await fetch(`${base}/${name}`)).status, name).toBe(404);
    }
  });

  it('serves non-hashed public files with revalidation', async () => {
    const res = await fetch(`${base}/favicon.svg`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-cache');
  });

  it('leaves API routes untouched', async () => {
    const res = await fetch(`${base}/api/ping`);
    expect(await res.json()).toEqual({ ok: true });
  });
});
