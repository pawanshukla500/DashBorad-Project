// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openApiDocument } from '../../../backend/services/apiCatalog.js';

const api = vi.hoisted(() => ({ fetchOpenApi: vi.fn(), invalidateApiReadCache: vi.fn() }));
vi.mock('../api/client', () => api);
// The page is public: it must render without either provider, so a use of them here fails the test.
vi.mock('../context/AuthContext', () => ({ AuthProvider: () => { throw new Error('signed-in shell'); }, useAuth: () => { throw new Error('signed-in shell'); } }));

const { default: App } = await import('../App');
const { curlFor, fieldTree, operationsOf } = await import('../pages/ApiDocsPage');

afterEach(() => { cleanup(); api.fetchOpenApi.mockReset(); });
const show = (url = '/docs') => render(<MemoryRouter initialEntries={[url]} useTransitions={false}><App /></MemoryRouter>);

describe('API documentation page', () => {
  it('opens without a sign-in, lists every endpoint and finds one', async () => {
    api.fetchOpenApi.mockResolvedValue(openApiDocument);
    show();
    const total = operationsOf(openApiDocument).length;
    expect(await screen.findByText(`${total} of ${total} endpoints`, undefined, { timeout: 5_000 })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Find an endpoint'), { target: { value: 'openapi.json' } });
    expect(screen.getByText(`1 of ${total} endpoints`)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Find an endpoint'), { target: { value: 'zzzz' } });
    expect(screen.getByText(/No endpoint matches/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show everything' }));
    expect(screen.getByText(`${total} of ${total} endpoints`)).toBeTruthy();
  }, 15_000);

  it('shows what each kind of key can call, which endpoint does what, and where an AI agent should look', async () => {
    api.fetchOpenApi.mockResolvedValue(openApiDocument);
    const { container } = show();
    const role = await screen.findByLabelText('What can my key call?', undefined, { timeout: 5_000 });
    const count = () => Number(screen.getByText(/^\d+ of \d+ endpoints/).textContent.split(' ')[0]);
    const counts = ['viewer', 'analyst', 'operator'].map(value => { fireEvent.change(role, { target: { value } }); return count(); });
    const callable = roles => operationsOf(openApiDocument).filter(op => !op.role || (op.apiKey && roles.includes(op.role))).length;
    expect(counts).toEqual([callable(['viewer']), callable(['viewer', 'analyst']), callable(['viewer', 'analyst', 'operator'])]);
    expect(container.querySelectorAll('details').length).toBe(count());
    fireEvent.click(screen.getByRole('button', { name: 'Show everything' }));
    for (const link of container.querySelectorAll('nav a')) expect(container.querySelector(link.getAttribute('href')), link.textContent).toBeTruthy();
    fireEvent.click(screen.getByRole('link', { name: /List orders\b.*GET \/api\/orders/ }));
    expect(container.querySelector('#getApiOrders')).toBeTruthy();
    expect(container.querySelector('#getApiOrders').textContent).toContain('finalInvoiceAmount');
    expect(screen.getByRole('link', { name: /\/llms\.txt$/ }).getAttribute('href')).toBe('/llms.txt');
    expect(screen.getByText('RateLimit-Limit', { exact: false })).toBeTruthy();
    expect(container.querySelector('#getApiRateCardCommissions summary').textContent).toContain('Deprecated · Any key');
  }, 15_000);

  it('brings the guide back for a link into it while a filter hides it', async () => {
    api.fetchOpenApi.mockResolvedValue(openApiDocument);
    const { container } = show();
    fireEvent.change(await screen.findByLabelText('Find an endpoint', undefined, { timeout: 5_000 }), { target: { value: 'meesho' } });
    expect(container.querySelector('#guide-limits')).toBeNull();
    const menu = screen.getByRole('button', { name: 'Contents' });
    fireEvent.click(menu);
    fireEvent.keyDown(screen.getByRole('link', { name: 'Limits' }), { key: 'Escape' });
    expect(menu.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(menu);
    fireEvent.click(screen.getByRole('link', { name: 'Limits' }));
    expect(container.querySelector('#guide-limits')).toBeTruthy();
    expect(screen.getByLabelText('Find an endpoint').value).toBe('');
  }, 15_000);

  it('opens the endpoint a link points at', async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    api.fetchOpenApi.mockResolvedValue(openApiDocument);
    const { container } = show('/docs#getApiSummary');
    await screen.findByLabelText('Find an endpoint', undefined, { timeout: 5_000 });
    expect([...container.querySelectorAll('details[open]')].map(details => details.id)).toEqual(['getApiSummary']);
    expect(scroll).toHaveBeenCalled();
    delete Element.prototype.scrollIntoView;
  }, 15_000);

  it('says so when the documentation cannot be loaded', async () => {
    api.fetchOpenApi.mockRejectedValue(new Error('Network Error'));
    show();
    expect((await screen.findByRole('alert')).textContent).toContain('Network Error');
  });

  it('writes a request that can be run, with the key taken from the environment', () => {
    const find = (method, path) => operationsOf(openApiDocument).find(op => op.method === method && op.path === path);
    expect(curlFor(find('GET', '/api/summary'), 'https://x.test')).toBe([
      'curl -G "https://x.test/api/summary"', '-d "startDate=2026-04-01"', '-d "endDate=2026-04-30"', '-d "marketplace=flipkart"', '-H "Authorization: Bearer $RECONCENTRAL_API_KEY"',
    ].join(' \\\n  '));
    expect(curlFor(find('GET', '/api/health'), 'https://x.test')).toBe('curl "https://x.test/api/health"');
    expect(curlFor(find('GET', '/api/amazon-sync/order/{orderId}'), 'https://x.test')).toContain('"https://x.test/api/amazon-sync/order/<orderId>"');
  });

  it('sends query values in the address, never in the body', () => {
    const withQuery = operationsOf(openApiDocument).filter(op => op.parameters.some(p => p.in === 'query' && (p.required || p.example)));
    expect(new Set(withQuery.map(op => op.method))).toEqual(new Set(['GET', 'POST', 'DELETE']));
    for (const op of withQuery) {
      const [first, ...rest] = curlFor(op, 'https://x.test').split(' \\\n  ');
      if (op.method === 'GET') expect(first).toMatch(/^curl -G "[^?]+"$/);
      else {
        expect(first).toMatch(/^curl -X \w+ "[^?]+\?[^"]+"$/);
        const names = op.parameters.filter(p => p.in === 'query').map(p => p.name);
        expect(rest.filter(line => line.startsWith('-d') && names.some(name => line.includes(name)))).toEqual([]);
      }
    }
  });

  it('sets out response fields one on each line, and loses none', () => {
    expect(fieldTree('{ total: number, data: [{ sku, tags: [text], more: {…} }] }')).toBe([
      '{', '  total: number', '  data: [{', '    sku: text', '    tags: [text]', '    more: {…}', '  }]', '}',
    ].join('\n'));
    const lists = operationsOf(openApiDocument).map(op => op.responses[200]['x-fields']).filter(Boolean);
    expect(lists.length).toBeGreaterThan(100);
    const bare = text => text.replace(/: text$/gm, '').replace(/[\s,]+/g, '');
    for (const list of lists) {
      expect(bare(fieldTree(list))).toBe(bare(list));
      expect(fieldTree(list)).not.toContain(', ');
    }
  });
});
