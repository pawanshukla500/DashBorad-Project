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
const { curlFor, operationsOf } = await import('../pages/ApiDocsPage');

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
    expect(screen.getByText('No endpoint matches “zzzz”.')).toBeTruthy();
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
    expect(curlFor(find('GET', '/api/summary'), 'https://x.test')).toMatch(/^curl "https:\/\/x\.test\/api\/summary\?startDate=2026-04-01&endDate=2026-04-30[^"]*" \\\n {2}-H "Authorization: Bearer \$RECONCENTRAL_API_KEY"$/);
    expect(curlFor(find('GET', '/api/health'), 'https://x.test')).toBe('curl "https://x.test/api/health"');
    expect(curlFor(find('GET', '/api/amazon-sync/order/{orderId}'), 'https://x.test')).toContain('"https://x.test/api/amazon-sync/order/<orderId>"');
  });
});
