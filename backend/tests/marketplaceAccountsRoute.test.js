import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encryptCredential } from '../utils/credentialCrypto.js';
import { DEFAULT_MARKETPLACE_METADATA } from '../routes/marketplaceAccounts.js';

let mockAccounts = [];
let queries = [];
let currentUserRole = 'admin';

// The fake pool applies the route's real INSERT ... ON CONFLICT and UPDATE
// text (column lists, VALUES and SET expressions), so a test fails when the
// SQL itself would overwrite a stored value or flip is_active.
function splitTopLevel(list) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < list.length; i += 1) {
    if (list[i] === '(') depth += 1;
    else if (list[i] === ')') depth -= 1;
    else if (list[i] === ',' && depth === 0) {
      parts.push(list.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(list.slice(start).trim());
  return parts;
}

function evaluate(expr, params, row = {}, excluded = {}) {
  const ev = e => evaluate(e.trim(), params, row, excluded);
  let m;
  if ((m = expr.match(/^COALESCE\(([\s\S]*)\)$/i))) {
    for (const part of splitTopLevel(m[1])) {
      const value = ev(part);
      if (value != null) return value;
    }
    return null;
  }
  if ((m = expr.match(/^CASE WHEN ([\s\S]+?) IS NOT NULL THEN ([\s\S]+?) ELSE ([\s\S]+) END$/i))) {
    return ev(m[1]) != null ? ev(m[2]) : ev(m[3]);
  }
  if ((m = expr.match(/^\$(\d+)(::jsonb)?$/))) {
    const value = params[Number(m[1]) - 1];
    return m[2] && value != null ? JSON.parse(value) : value;
  }
  if ((m = expr.match(/^'([^']*)'(::jsonb)?$/))) return m[2] ? JSON.parse(m[1]) : m[1];
  if ((m = expr.match(/^EXCLUDED\.(\w+)$/i))) return excluded[m[1]];
  if ((m = expr.match(/^marketplace_accounts\.(\w+)$/i))) return row[m[1]];
  if (/^true$/i.test(expr)) return true;
  if (/^false$/i.test(expr)) return false;
  if (/^NOW\(\)$/i.test(expr)) return new Date().toISOString();
  throw new Error(`fake pool cannot evaluate: ${expr}`);
}

// SET expressions all see the row as it was before the statement.
function applySet(setList, params, row, excluded) {
  const before = { ...row };
  for (const part of splitTopLevel(setList)) {
    const [, column, expr] = part.match(/^(\w+)\s*=\s*([\s\S]+)$/);
    row[column] = evaluate(expr.trim(), params, before, excluded);
  }
}

vi.mock('../db/index.js', () => ({
  isDbConfigured: async () => true,
  getPool: () => ({
    query: vi.fn(async (sql, params = []) => {
      queries.push(sql);
      let m;
      if ((m = sql.match(/INSERT INTO marketplace_accounts \(([^)]*)\)\s*VALUES \(([\s\S]*)\)\s*ON CONFLICT \(marketplace, account_id\)\s*DO UPDATE SET([\s\S]*?)RETURNING/i))) {
        const columns = splitTopLevel(m[1]);
        const values = splitTopLevel(m[2]);
        const excluded = Object.fromEntries(columns.map((column, i) => [column, evaluate(values[i], params)]));
        const existing = mockAccounts.find(a => a.marketplace === excluded.marketplace && a.account_id === excluded.account_id);
        if (!existing) {
          const row = { id: Math.max(0, ...mockAccounts.map(a => a.id)) + 1, ...excluded };
          mockAccounts.push(row);
          return { rows: [row] };
        }
        applySet(m[3], params, existing, excluded);
        return { rows: [existing] };
      }
      if ((m = sql.match(/UPDATE marketplace_accounts\s+SET([\s\S]*?)WHERE id = \$(\d+)/i))) {
        const row = mockAccounts.find(a => a.id === Number(params[Number(m[2]) - 1]));
        if (!row) return { rows: [], rowCount: 0 };
        applySet(m[1], params, row, {});
        return { rows: [row], rowCount: 1 };
      }
      if (/FROM marketplace_accounts\s+WHERE id = \$1\b/i.test(sql)) {
        return { rows: mockAccounts.filter(a => a.id === Number(params[0])) };
      }
      if (/FROM marketplace_accounts/i.test(sql)) {
        const listed = /WHERE is_active = true OR \(marketplace = 'myntra' AND account_id IN \('myntra_vb', 'myntra_ej'\)\)/.test(sql)
          ? mockAccounts.filter(a => a.is_active || (a.marketplace === 'myntra' && ['myntra_vb', 'myntra_ej'].includes(a.account_id)))
          : mockAccounts;
        return { rows: listed };
      }
      return { rows: [] };
    }),
  }),
}));

vi.mock('../utils/authMiddleware.js', () => ({
  requireRole: (...allowedRoles) => (req, res, next) => {
    if (allowedRoles.includes(currentUserRole)) {
      req.user = { role: currentUserRole, username: 'tester', email: 'test@example.com' };
      return next();
    }
    return res.status(403).json({ error: `Access denied. Required role: ${allowedRoles.join(' or ')}` });
  },
  requireAdmin: (req, res, next) => {
    if (currentUserRole === 'admin') {
      req.user = { role: 'admin', username: 'admin', email: 'admin@example.com' };
      return next();
    }
    return res.status(403).json({ error: 'Access denied. Required role: admin' });
  },
}));

const { default: marketplaceAccountsRouter } = await import('../routes/marketplaceAccounts.js');

let server;
let baseUrl;

beforeEach(async () => {
  currentUserRole = 'admin';
  mockAccounts = [
    {
      id: 1,
      marketplace: 'flipkart',
      account_id: 'default',
      display_name: 'Flipkart',
      seller_id: null,
      login_id: 'flipkart_user',
      password_encrypted: encryptCredential('fkSecret123'),
      portal_url: 'https://seller.flipkart.com/',
      logo_url: 'https://cdn.brandfetch.io/idWdImNSUt/w/128/h/128/fallback/lettermark/icon.webp',
      auth_type: 'password',
      metadata: {},
      is_active: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      updated_by: 'admin',
    },
    {
      id: 2,
      marketplace: 'myntra',
      account_id: 'myntra_vb',
      display_name: 'Myntra (VB)',
      seller_id: '10708',
      login_id: 'myntra_vb_user',
      password_encrypted: encryptCredential('vbPass456'),
      portal_url: 'https://partners.myntra.com/',
      logo_url: 'https://cdn.brandfetch.io/idDW82Qwj2/w/128/h/128/fallback/lettermark/icon.webp',
      auth_type: 'password',
      metadata: {},
      is_active: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      updated_by: 'admin',
    },
    {
      id: 3,
      marketplace: 'myntra',
      account_id: 'myntra_ej',
      display_name: 'Myntra (EJ)',
      seller_id: '45833',
      login_id: 'myntra_ej_user',
      password_encrypted: encryptCredential('ejPass789'),
      portal_url: 'https://partners.myntra.com/',
      logo_url: 'https://cdn.brandfetch.io/idDW82Qwj2/w/128/h/128/fallback/lettermark/icon.webp',
      auth_type: 'password',
      metadata: {},
      is_active: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      updated_by: 'admin',
    },
    {
      id: 4,
      marketplace: 'flipkart',
      account_id: 'FK Outlet',
      display_name: 'FK Outlet',
      seller_id: 'FKO-1',
      login_id: 'outlet_user',
      password_encrypted: encryptCredential('outletPass'),
      portal_url: 'https://outlet.example.test/portal',
      logo_url: 'https://outlet.example.test/logo.png',
      auth_type: 'otp',
      metadata: { region: 'north' },
      is_active: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      updated_by: 'admin',
    },
  ];
  queries = [];

  const app = express();
  app.use(express.json());
  app.use('/api/marketplace-accounts', marketplaceAccountsRouter);
  server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/api/marketplace-accounts`;
});

afterEach(() => new Promise(resolve => server.close(resolve)));

describe('Marketplace Accounts REST API Endpoints', () => {
  it('GET /api/marketplace-accounts returns list with masked passwords and logos', async () => {
    const res = await fetch(baseUrl);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.accounts).toHaveLength(4);

    const fk = data.accounts.find(a => a.marketplace === 'flipkart' && a.account_id === 'default');
    expect(fk.has_password).toBe(true);
    expect(fk.password_masked).toBe('••••••••');
    // Ensure plaintext password is NOT in response
    expect(fk.password).toBeUndefined();
    expect(fk.password_encrypted).toBeUndefined();
    expect(fk.logo_url).toContain('cdn.brandfetch.io');
  });

  it('GET /api/marketplace-accounts/:id/reveal reveals decrypted password to authorized operator', async () => {
    currentUserRole = 'operator';
    const res = await fetch(`${baseUrl}/2/reveal`);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.id).toBe(2);
    expect(data.account_id).toBe('myntra_vb');
    expect(data.password).toBe('vbPass456');
  });

  it('GET /api/marketplace-accounts/:id/reveal refuses viewers without permission', async () => {
    currentUserRole = 'viewer';
    const res = await fetch(`${baseUrl}/2/reveal`);
    expect(res.status).toBe(403);
  });

  it('POST /api/marketplace-accounts enforces Myntra dual-account seller IDs (VB 10708, EJ 45833)', async () => {
    currentUserRole = 'admin';
    const res = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        marketplace: 'myntra',
        account_id: 'myntra_vb',
        display_name: 'Myntra (VB)',
        login_id: 'new_vb_login',
        password: 'newSecretPassword!',
      }),
    });

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.account.seller_id).toBe('10708');

    // Reveal to ensure password was encrypted and decrypts properly
    const revealRes = await fetch(`${baseUrl}/2/reveal`);
    const revealData = await revealRes.json();
    expect(revealData.password).toBe('newSecretPassword!');
  });
});

const send = (method, urlPath, body) => fetch(`${baseUrl}${urlPath}`, {
  method,
  headers: { 'Content-Type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const row = id => mockAccounts.find(a => a.id === id);
const writes = () => queries.filter(sql => /\b(INSERT|UPDATE|DELETE)\b/i.test(sql));

describe('GET /api/marketplace-accounts access', () => {
  it('refuses viewers: rows carry login and seller ids', async () => {
    currentUserRole = 'viewer';
    expect((await fetch(baseUrl)).status).toBe(403);
  });

  it('lets analysts read the list', async () => {
    currentUserRole = 'analyst';
    const res = await fetch(baseUrl);
    expect(res.status).toBe(200);
    expect((await res.json()).accounts.map(a => a.id)).toEqual([1, 2, 3, 4]);
  });

  it('lists deactivated accounts only with include_inactive=1', async () => {
    row(4).is_active = false;
    expect((await (await fetch(baseUrl)).json()).accounts.map(a => a.id)).toEqual([1, 2, 3]);
    const all = await (await fetch(`${baseUrl}?include_inactive=1`)).json();
    expect(all.accounts.find(a => a.id === 4)).toMatchObject({ account_id: 'FK Outlet', is_active: false });
  });

  // Only Myntra's VB / EJ stay listed while inactive; the same key elsewhere is an ordinary account.
  it('hides an inactive non-Myntra account named myntra_vb from the plain list', async () => {
    row(4).account_id = 'myntra_vb';
    row(4).is_active = false;
    expect((await (await fetch(baseUrl)).json()).accounts.map(a => a.id)).toEqual([1, 2, 3]);
  });
});

describe('DELETE /api/marketplace-accounts/:id', () => {
  it('soft-deactivates the account and keeps the row and its credentials', async () => {
    const stored = row(4).password_encrypted;
    const res = await send('DELETE', '/4');
    expect(res.status).toBe(200);
    expect(row(4)).toMatchObject({ is_active: false, password_encrypted: stored, login_id: 'outlet_user' });
    expect(queries.some(sql => /DELETE\s+FROM/i.test(sql))).toBe(false);
  });

  it('answers 404 for an unknown id', async () => {
    const res = await send('DELETE', '/99');
    expect(res.status).toBe(404);
    expect(writes()).toEqual([]);
  });

  it('answers 400 for an id that is not a positive whole number', async () => {
    for (const id of ['abc', '0', '1;drop', '-1', '99999999999999999999']) {
      expect((await send('DELETE', `/${encodeURIComponent(id)}`)).status).toBe(400);
    }
    expect(queries).toEqual([]);
  });

  it('accepts production-size BIGINT account ids (19 digits)', async () => {
    const res = await send('DELETE', '/1201998811011645441');
    expect(res.status).toBe(404);
    expect(queries.at(-1)).toMatch(/SELECT id, marketplace, account_id FROM marketplace_accounts WHERE id = \$1/);
  });

  it('refuses to deactivate a default account or Myntra VB / EJ', async () => {
    for (const id of [1, 2, 3]) {
      const res = await send('DELETE', `/${id}`);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'Default and Myntra VB/EJ accounts cannot be deactivated' });
      expect(row(id).is_active).toBe(true);
    }
    expect(writes()).toEqual([]);
  });

  it('is admin only', async () => {
    currentUserRole = 'operator';
    expect((await send('DELETE', '/4')).status).toBe(403);
    expect(row(4).is_active).toBe(true);
  });
});

describe('POST /api/marketplace-accounts', () => {
  it('rejects malformed marketplaces or display names and any Myntra account but VB / EJ, and Shopsy as a channel, saving nothing', async () => {
    for (const body of [
      { marketplace: 'myntra', account_id: 'myntra_x' },
      { marketplace: 'myntra', account_id: 'default' },
      { marketplace: 'myntra' },
      { marketplace: 'Bad Market!', account_id: 'x' },
      { marketplace: 'myntra_vb', account_id: 'x' },
      { marketplace: 'Shopsy', account_id: 'x' },
      { marketplace: 'x'.repeat(33), account_id: 'x' },
      { marketplace: 'amazon', account_id: 'x', display_name: 42 },
      { marketplace: 'amazon', account_id: 'x', display_name: { name: 'x' } },
    ]) {
      expect((await send('POST', '', body)).status).toBe(400);
    }
    expect(writes()).toEqual([]);
    expect(mockAccounts).toHaveLength(4);
  });

  it('accepts any well-formed new marketplace and fills a new row with the defaults', async () => {
    const res = await send('POST', '', { marketplace: 'amazon', account_id: 'AMZ Two', display_name: 'AMZ Two' });
    expect(res.status).toBe(200);
    expect(mockAccounts.find(a => a.account_id === 'AMZ Two')).toMatchObject({
      marketplace: 'amazon',
      is_active: true,
      auth_type: 'password',
      metadata: {},
      portal_url: DEFAULT_MARKETPLACE_METADATA.amazon.portal_url,
      logo_url: DEFAULT_MARKETPLACE_METADATA.amazon.logo_url,
    });
    expect((await send('POST', '', { marketplace: 'jiomart', account_id: 'JM North', display_name: 'JM North' })).status).toBe(200);
    expect(mockAccounts.find(a => a.account_id === 'JM North')).toMatchObject({ portal_url: null, logo_url: null });
  });

  it('restores a deactivated account and keeps every field the request omits', async () => {
    row(4).is_active = false;
    const before = { ...row(4) };
    const res = await send('POST', '', { marketplace: 'flipkart', account_id: 'FK Outlet', display_name: 'FK Outlet' });
    expect(res.status).toBe(200);
    expect(row(4)).toMatchObject({
      is_active: true,
      portal_url: before.portal_url,
      logo_url: before.logo_url,
      login_id: before.login_id,
      seller_id: before.seller_id,
      password_encrypted: before.password_encrypted,
      auth_type: 'otp',
      metadata: { region: 'north' },
    });
  });

  // Regression: an omitted display_name renamed 'FK Outlet' to the marketplace
  // default 'Flipkart', so two Flipkart cards and picker pills read the same.
  it('keeps the stored display name when the request omits or blanks it', async () => {
    for (const body of [
      { marketplace: 'flipkart', account_id: 'FK Outlet', login_id: 'new_login' },
      { marketplace: 'flipkart', account_id: 'FK Outlet', display_name: '   ' },
    ]) {
      const res = await send('POST', '', body);
      expect(res.status).toBe(200);
      expect((await res.json()).account.display_name).toBe('FK Outlet');
    }
    expect(row(4)).toMatchObject({ display_name: 'FK Outlet', login_id: 'new_login' });
    expect((await send('POST', '', { marketplace: 'flipkart', account_id: 'FK Outlet', display_name: ' FK North ' })).status).toBe(200);
    expect(row(4).display_name).toBe('FK North');
  });

  it('names a new row after the marketplace when no display name is sent', async () => {
    expect((await send('POST', '', { marketplace: 'amazon', account_id: 'AMZ Three' })).status).toBe(200);
    expect(mockAccounts.find(a => a.account_id === 'AMZ Three').display_name).toBe(DEFAULT_MARKETPLACE_METADATA.amazon.display_name);
    expect((await send('POST', '', { marketplace: 'jiomart', account_id: 'JM South' })).status).toBe(200);
    expect(mockAccounts.find(a => a.account_id === 'JM South').display_name).toBe('jiomart');
  });
});

describe('only DELETE changes is_active', () => {
  it('an operator cannot deactivate Myntra VB through PUT or POST', async () => {
    currentUserRole = 'operator';
    expect((await send('PUT', '/2', { is_active: false })).status).toBe(200);
    expect(row(2).is_active).toBe(true);
    expect((await send('POST', '', { marketplace: 'myntra', account_id: 'myntra_vb', is_active: false })).status).toBe(200);
    expect(row(2)).toMatchObject({ is_active: true, seller_id: '10708', display_name: 'Myntra (VB)' });
  });

  it('PUT refuses a blank display name', async () => {
    for (const display_name of ['', '   ', null]) {
      const res = await send('PUT', '/4', { display_name });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Display name is required' });
    }
    expect(row(4).display_name).toBe('FK Outlet');
  });

  it('PUT updates the fields it is given', async () => {
    expect((await send('PUT', '/4', { display_name: ' FK Outlet North ', portal_url: 'https://north.example.test/' })).status).toBe(200);
    expect(row(4)).toMatchObject({ display_name: 'FK Outlet North', portal_url: 'https://north.example.test/', login_id: 'outlet_user', is_active: true });
  });
});

describe('no code hard-deletes marketplace accounts', () => {
  const roots = ['..', '../../desktop'].map(rel => fileURLToPath(new URL(`${rel}/`, import.meta.url)));
  const SKIP = new Set(['node_modules', 'tests', 'dist-release']);
  function sourceFiles(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return SKIP.has(entry.name) || entry.name.startsWith('.') ? [] : sourceFiles(full);
      return /\.(c|m)?js$/.test(entry.name) ? [full] : [];
    });
  }

  it('finds no DELETE FROM marketplace_accounts in backend or desktop code', () => {
    const files = roots.flatMap(sourceFiles);
    expect(files.length).toBeGreaterThan(50);
    const offenders = files.filter(file => /DELETE\s+FROM\s+marketplace_accounts/i.test(fs.readFileSync(file, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
