// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Returns › SKU summary: a failed request is an error with Retry, not "upload data first".
const spies = vi.hoisted(() => ({ fetchSkuReturnSummary: vi.fn(), fetchSkuOrders: vi.fn() }));
const session = vi.hoisted(() => ({ refreshKey: 0 }));
vi.mock('../api/client', () => new Proxy({}, {
  get(_target, name) {
    if (name === '__esModule') return true;
    if (name === 'then') return undefined;
    if (name in spies) return spies[name];
    return () => Promise.resolve(null);
  },
  has: () => true,
}));
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { role: 'admin', email: 'admin@example.test' } }) }));
vi.mock('../context/FilterContext', () => ({ useFilters: () => ({ filters: {}, refreshKey: session.refreshKey }) }));
vi.mock('../hooks/useAnimatedDisplayValue', () => ({ useAnimatedDisplayValue: value => value }));
vi.mock('recharts', async () => {
  const { createElement: h } = await import('react');
  const Wrap = ({ children }) => h('div', null, children);
  const Nothing = () => null;
  return new Proxy({ ResponsiveContainer: Wrap }, {
    get: (target, name) => (name in target ? target[name] : name === '__esModule' ? true : name === 'then' ? undefined : Nothing),
    has: () => true,
  });
});

const { default: ReturnsPage } = await import('../pages/ReturnsPage');

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  session.refreshKey = 0;
});

const SUMMARY = sku => ({
  months: ['2026-11'],
  data: [{ sku, masterSku: 'EJ1201-16001', month: '2026-11', gross: 10, returns: 2, rto: 1, net: 7, returnPct: 30 }],
});

const openSkuSummary = () => {
  render(<MemoryRouter useTransitions={false}><ReturnsPage /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: 'SKU summary' }));
  return screen.getByRole('region', { name: 'SKU summary' });
};

describe('Returns SKU summary', () => {
  it('shows a failed request with Retry instead of the upload hint, and keeps focus on Retry', async () => {
    spies.fetchSkuReturnSummary
      .mockRejectedValueOnce(new Error('summary unavailable'))
      .mockResolvedValueOnce({
        months: ['2026-11'],
        data: [{ sku: 'SKU-RET-1', masterSku: 'EJ1201-16001', month: '2026-11', gross: 10, returns: 2, rto: 1, net: 7, returnPct: 30 }],
      });
    const region = openSkuSummary();
    const alert = await within(region).findByRole('alert');
    expect(within(alert).getByText('summary unavailable')).toBeTruthy();
    expect(screen.queryByText('Upload orders and returns data first')).toBeNull();

    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(document.activeElement).toBe(region);
    expect(await within(region).findByText('SKU-RET-1')).toBeTruthy();
    expect(within(region).queryByRole('alert')).toBeNull();
    expect(document.activeElement).toBe(region);
  });

  it('still shows the upload hint when the summary answers with no months', async () => {
    spies.fetchSkuReturnSummary.mockResolvedValueOnce({ months: [], data: [] });
    const region = openSkuSummary();
    expect(await within(region).findByText('Upload orders and returns data first')).toBeTruthy();
    expect(within(region).queryByRole('alert')).toBeNull();
  });

  it('shows a skeleton, not the previous rows, while another view loads, and keeps the view buttons', async () => {
    spies.fetchSkuReturnSummary.mockResolvedValueOnce(SUMMARY('SKU-LISTING-1'));
    const region = openSkuSummary();
    expect(await within(region).findByText('SKU-LISTING-1')).toBeTruthy();

    let resolveNext;
    spies.fetchSkuReturnSummary.mockReturnValueOnce(new Promise(resolve => { resolveNext = resolve; }));
    fireEvent.click(within(region).getByRole('button', { name: 'Master SKU' }));
    expect(spies.fetchSkuReturnSummary).toHaveBeenLastCalledWith(expect.anything(), 'master');
    expect(within(region).queryByText('SKU-LISTING-1')).toBeNull();
    expect(region.querySelector('[aria-busy="true"]')).toBeTruthy();
    expect(within(region).getByRole('button', { name: 'Master SKU' })).toBeTruthy();

    await act(async () => { resolveNext(SUMMARY('EJ1201-16001')); });
    expect(await within(region).findByText('EJ1201-16001')).toBeTruthy();
    expect(region.querySelector('[aria-busy="true"]')).toBeNull();
  });

  it('sends the Refresh token, so a refresh is not answered from the client cache', async () => {
    session.refreshKey = 7;
    spies.fetchSkuReturnSummary.mockResolvedValueOnce(SUMMARY('SKU-RET-1'));
    openSkuSummary();
    expect(spies.fetchSkuReturnSummary).toHaveBeenCalledWith(expect.objectContaining({ _refresh: 7 }), 'listing');
  });

  it('opens a Master SKU row with the master view, so its orders are matched through the SKU mapping', async () => {
    spies.fetchSkuOrders.mockResolvedValue({ sku: 'x', data: [], total: 0, totalOrders: 0, totalInvoice: 0, totalMyShare: 0, returnCount: 0, customerReturns: 0, courierReturns: 0, returnRate: 0 });
    spies.fetchSkuReturnSummary.mockResolvedValueOnce(SUMMARY('SKU-LISTING-1'));
    const region = openSkuSummary();
    fireEvent.click(await within(region).findByRole('button', { name: /SKU-LISTING-1/ }));
    expect(spies.fetchSkuOrders).toHaveBeenLastCalledWith('SKU-LISTING-1', 1, 'listing');
    fireEvent.click(await screen.findByRole('button', { name: 'Close' }));

    spies.fetchSkuReturnSummary.mockResolvedValueOnce(SUMMARY('EJ1201-16001'));
    fireEvent.click(within(region).getByRole('button', { name: 'Master SKU' }));
    fireEvent.click(await within(region).findByRole('button', { name: /EJ1201-16001/ }));
    expect(spies.fetchSkuOrders).toHaveBeenLastCalledWith('EJ1201-16001', 1, 'master');
  });

  // Regression: the legend skipped the 8–15% amber band and drew its bands in other shades.
  it('explains every Return% colour with the same boundaries and shade as the cells', async () => {
    const row = (sku, returnPct) => ({ sku, masterSku: null, month: '2026-11', gross: 100, returns: returnPct, rto: 0, net: 100 - returnPct, returnPct });
    spies.fetchSkuReturnSummary.mockResolvedValueOnce({
      months: ['2026-11'],
      data: [row('SKU-30', 30), row('SKU-25', 25), row('SKU-15', 15), row('SKU-8', 8)],
    });
    const region = openSkuSummary();
    await within(region).findByText('SKU-30');
    const colourOf = el => el.className.match(/\btext-(rose|orange|amber|emerald)-\d+/)?.[0];
    const cell = pct => colourOf(within(region).getByText(`${pct.toFixed(1)}%`));
    const legend = text => colourOf(screen.getByText(text));
    expect(cell(30)).toBe(legend('Return% >25% = high risk'));
    expect(cell(25)).toBe(legend('Return% >15–25% = watch'));
    expect(cell(15)).toBe(legend('Return% >8–15% = moderate'));
    expect(cell(8)).toBe(legend('Return% ≤8% = healthy'));
    expect(new Set([cell(30), cell(25), cell(15), cell(8)]).size).toBe(4);
  });
});
