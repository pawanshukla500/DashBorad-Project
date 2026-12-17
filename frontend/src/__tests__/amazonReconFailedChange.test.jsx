// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Payment Check › Amazon: a failed change of month or account must not present the
// previous selection's ledger as "the last verified payment report" for the new one.
const api = vi.hoisted(() => ({ fetchAmazonReconciliation: vi.fn() }));
vi.mock('../api/client', () => new Proxy({}, {
  get(_target, name) {
    if (name === '__esModule') return true;
    if (name === 'then') return undefined;
    if (name in api) return api[name];
    return () => Promise.resolve(null);
  },
  has: () => true,
}));
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { role: 'admin', email: 'admin@example.test' } }) }));
vi.mock('../context/FilterContext', () => ({ useFilters: () => ({ filters: {}, refreshKey: 0 }) }));
vi.mock('../hooks/useAnimatedDisplayValue', () => ({ useAnimatedDisplayValue: value => value }));

const { AmazonReconciliationPanel } = await import('../pages/AmazonReconciliationPanel');

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

// Illustrative figures only.
const ledger = saleLines => ({
  summary: { grossSales: 1000, saleLines, actualFees: 200, expectedFees: 180, configuredComparisons: 2, potentialOvercharge: 20, unconfiguredCharges: 0, fbaLines: 1, flexLines: 0, refundLines: 0 },
  feeBreakdown: [], rows: [], pagination: { page: 1, pageSize: 100, total: 0 },
});

describe('Payment Check › Amazon', () => {
  it('a failed month change shows only the error with Retry, not the previous month as "the last verified report"', async () => {
    api.fetchAmazonReconciliation
      .mockResolvedValueOnce(ledger(7))
      .mockRejectedValueOnce(new Error('ledger unavailable'))
      .mockResolvedValueOnce(ledger(9));
    render(<MemoryRouter useTransitions={false}><AmazonReconciliationPanel /></MemoryRouter>);
    expect(await screen.findByText('7 sale lines')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'All data' }));
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('ledger unavailable')).toBeTruthy();
    expect(screen.queryByText(/Showing the last verified payment report/)).toBeNull();
    expect(screen.queryByText('7 sale lines')).toBeNull();

    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('9 sale lines')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
