// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ fetchRateCardReconcile: vi.fn(), invalidateApiReadCache: vi.fn() }));
vi.mock('../api/client', () => api);

const { default: ReconciliationView, lastMonth } = await import('../pages/ReconciliationView');

// Illustrative figures only (no production data).
const LINE = (expected, actual) => ({ expected, actual });
const LINES = {
  gross_sales: LINE(1000, 1000), sales_returns: LINE(-1000, -1000), net_sales: LINE(0, 0),
  reverse_shipping: LINE(-200, -220), claims: LINE(0, 0), net_settlement: LINE(-200, -220),
};
const DATA = {
  particulars: Object.entries(LINES).map(([key, line]) => ({
    key, label: key === 'reverse_shipping' ? 'Reverse Shipping Fee' : key, ...line, difference: line.actual - line.expected,
  })),
  counts: { short_paid: 1, pending: 2 },
  orders: {
    total: 1,
    rows: [{
      orderItemId: 'ITEM-TEST-1', orderId: 'OD-TEST-1', sku: 'SKU-1', orderDate: '2026-11-05', orderStatus: 'Customer return',
      status: 'short_paid', reason: 'Reverse shipping charged above the rate card', lines: LINES,
      expectedNet: -200, actualNet: -220, difference: -20,
    }],
  },
};

const view = scope => render(
  <MemoryRouter useTransitions={false}>
    <ReconciliationView scope={scope} fileLabel="Flipkart" canExport={false} onOpen={() => {}} />
  </MemoryRouter>,
);

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('ReconciliationView', () => {
  it('defaults to last month, across a year boundary too', () => {
    expect(lastMonth(new Date(2027, 0, 15))).toEqual({ startDate: '2026-12-01', endDate: '2026-12-31' });
  });

  it('shows the summary and order rows from one response, and searches an order in any status', async () => {
    api.fetchRateCardReconcile.mockResolvedValue(DATA);
    view({ marketplace: 'flipkart', sellerAccount: 'all', startDate: '2026-11-01', endDate: '2026-11-30' });

    const summary = await screen.findByRole('table', { name: 'Reconciliation summary' });
    expect(within(summary).getByRole('row', { name: /Reverse Shipping Fee/ }).textContent).toContain('−₹220.00');
    expect(screen.getByRole('button', { name: 'All settled (1)' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Fee breakdown' }));
    expect(screen.getByRole('table', { name: 'Breakdown of order item ITEM-TEST-1' })).toBeTruthy();

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: ' OD-TEST-1 ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Find' }));
    await waitFor(() => expect(api.fetchRateCardReconcile).toHaveBeenLastCalledWith(
      expect.objectContaining({ view: 'reconciliation', orderId: 'OD-TEST-1', recoStatus: 'all' }),
    ));
  });

  it('shows a failed report as an error, never as no orders', async () => {
    api.fetchRateCardReconcile.mockRejectedValue(new Error('Server unavailable'));
    view({ marketplace: 'flipkart', sellerAccount: 'all' });
    expect((await screen.findByRole('alert')).textContent).toContain('Server unavailable');
    expect(screen.queryByText(/No orders with this status/)).toBeNull();
  });

  it('keeps the verified report under the error when a refresh fails', async () => {
    api.fetchRateCardReconcile.mockResolvedValueOnce(DATA).mockRejectedValue(new Error('Server unavailable'));
    view({ marketplace: 'flipkart', sellerAccount: 'all' });
    await screen.findByRole('table', { name: 'Reconciliation summary' });

    const later = Date.now() + 60_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
    fireEvent(document, new Event('visibilitychange'));
    expect((await screen.findByRole('alert')).textContent).toContain('Server unavailable');
    expect(screen.getByRole('table', { name: 'Reconciliation summary' })).toBeTruthy();
    clock.mockRestore();
  });
});
