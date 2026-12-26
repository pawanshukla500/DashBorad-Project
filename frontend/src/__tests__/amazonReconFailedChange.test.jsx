// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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

  it('shows no figures of the previous month while the next one loads', async () => {
    let answer;
    api.fetchAmazonReconciliation
      .mockResolvedValueOnce(ledger(7))
      .mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
    render(<MemoryRouter useTransitions={false}><AmazonReconciliationPanel /></MemoryRouter>);
    expect(screen.getByRole('button', { name: 'Refreshing…' }).disabled).toBe(true);
    expect(await screen.findByText('7 sale lines')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Refresh' }).disabled).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'All data' }));
    expect(await screen.findByText(/Loading Amazon settlement ledger/)).toBeTruthy();
    expect(screen.queryByText('7 sale lines')).toBeNull();
    answer(ledger(9));
    expect(await screen.findByText('9 sale lines')).toBeTruthy();
  });

  it('a page that fails to load keeps the page already shown, and can be asked for again', async () => {
    const page = (number, saleLines) => ({ ...ledger(saleLines), pagination: { page: number, pageSize: 100, total: 300 } });
    api.fetchAmazonReconciliation
      .mockResolvedValueOnce(page(1, 7))
      .mockRejectedValueOnce(new Error('ledger unavailable'))
      .mockRejectedValueOnce(new Error('still unavailable'))
      .mockResolvedValueOnce(page(2, 7));
    render(<MemoryRouter useTransitions={false}><AmazonReconciliationPanel /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
    expect(await screen.findByText('Showing the last verified payment report. Refresh failed: ledger unavailable')).toBeTruthy();
    expect(screen.getByText('7 sale lines')).toBeTruthy();
    expect(screen.queryByText('Loading the page…')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(within(await screen.findByText(/still unavailable/).then(text => text.closest('[role="alert"]'))).getByRole('button', { name: 'Retry' }));
    expect(document.activeElement).toBe(screen.getByRole('region', { name: 'Amazon payment check' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(api.fetchAmazonReconciliation.mock.calls.map(([query]) => query.page)).toEqual([1, 2, 2, 2]);
  });

  it('says how many lines of a fee were checked, and why the others were not', async () => {
    api.fetchAmazonReconciliation.mockResolvedValueOnce({
      ...ledger(7),
      feeBreakdown: [{ code: 'commission', label: 'Commission', actualTotal: 300, comparedTotal: 200, expectedTotal: 180, variance: 20, eligibleLines: 1991, configuredLines: 1900, returnReviewLines: 90, sharedShipmentLines: 0, unconfiguredLines: 1 }],
    });
    render(<MemoryRouter useTransitions={false}><AmazonReconciliationPanel /></MemoryRouter>);
    const cells = within((await screen.findByText('Commission')).closest('tr')).getAllByRole('cell').map(cell => cell.textContent);
    expect(cells.at(-1)).toBe('1,900 of 1,99190 on returns1 need a rate');
  });
});
