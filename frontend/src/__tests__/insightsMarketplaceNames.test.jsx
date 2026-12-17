// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { marketplaceLabel, marketplaceName } from '../utils/marketplaceLabels';

// Seller Intelligence shows marketplace names, never the stored Myntra account ids.
const spies = vi.hoisted(() => ({ fetchInsightsMarketplaceSummary: vi.fn(), fetchFulfilmentPl: vi.fn() }));
vi.mock('../api/client', () => new Proxy({}, {
  get(_target, name) {
    if (name === '__esModule') return true;
    if (name === 'then') return undefined;
    if (name in spies) return spies[name];
    return () => Promise.resolve(null);
  },
  has: () => true,
}));
vi.mock('../context/FilterContext', () => ({ useFilters: () => ({ filters: {}, refreshKey: 0 }) }));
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

const { default: InsightsPage } = await import('../pages/InsightsPage');

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const renderPage = () => render(<MemoryRouter useTransitions={false}><InsightsPage /></MemoryRouter>);

describe('Insights marketplace names', () => {
  it('maps ids to names and keeps unknown ids', () => {
    expect(marketplaceName('myntra_vb')).toBe('Myntra (VB)');
    expect(marketplaceName(' MYNTRA_EJ ')).toBe('Myntra (EJ)');
    expect(marketplaceName('shopsy')).toBe('shopsy');
    expect(marketplaceLabel('myntra_ej')).toBe('Showing data for Myntra (EJ)');
  });

  it('names the Myntra accounts on the overview cards', async () => {
    spies.fetchInsightsMarketplaceSummary.mockResolvedValue({ marketplaces: [
      { marketplace: 'myntra_vb', revenue: 1000, orders: 5, total_fees: 100, return_rate: 10 },
      { marketplace: 'myntra_ej', revenue: 800, orders: 4, total_fees: 80, return_rate: 5 },
    ] });
    renderPage();
    expect(await screen.findByText('Myntra (VB)')).toBeTruthy();
    expect(screen.getByText('Myntra (EJ)')).toBeTruthy();
    expect(screen.queryByText(/myntra_(vb|ej)/i)).toBeNull();
  });

  it('names every marketplace of a merged fulfilment card and of each category row', async () => {
    spies.fetchInsightsMarketplaceSummary.mockResolvedValue({ marketplaces: [] });
    spies.fetchFulfilmentPl.mockResolvedValue({
      byFulfilment: [
        { ft: 'FBF', marketplace: 'myntra_vb', orders: 2, revenue: 500, total_fees: 50, settlement: 400, returns: 0 },
        { ft: 'FBF', marketplace: 'flipkart', orders: 3, revenue: 700, total_fees: 70, settlement: 600, returns: 1 },
      ],
      byCategoryFt: [
        { category: 'Kurtas', ft: 'FBF', marketplace: 'myntra_ej', orders: 1, revenue: 300, total_fees: 30, settlement: 250, returns: 0 },
      ],
    });
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: /Fulfilment P&L/ }));
    expect(await screen.findByText('Myntra (VB), Flipkart')).toBeTruthy();
    expect(screen.getByText('Myntra (EJ)')).toBeTruthy();
    expect(screen.queryByText(/myntra_(vb|ej)/i)).toBeNull();
  });
});
