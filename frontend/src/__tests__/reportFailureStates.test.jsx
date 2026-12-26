// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A failed report request is not "no data": every report shows ReportError with Retry
// instead of an empty state, an upload hint or zero figures. A failed refresh of the
// same filters keeps the verified report under the error; a failure for other filters
// never leaves the previous selection's figures on screen as if current.
const api = vi.hoisted(() => ({
  fetchSummary: vi.fn(), fetchReturnTrend: vi.fn(), fetchReturnReasons: vi.fn(), fetchReturnTypes: vi.fn(), fetchReturns: vi.fn(),
  fetchCashFlow: vi.fn(),
  fetchSaleStatement: vi.fn(), fetchMonthlyStatement: vi.fn(),
  fetchOutstandingSummary: vi.fn(), fetchOutstandingOrders: vi.fn(), fetchOutstandingInvoices: vi.fn(),
  fetchReturnHeatmap: vi.fn(), fetchRtoRisk: vi.fn(), fetchFulfilmentPl: vi.fn(), fetchInsightsMarketplaceSummary: vi.fn(),
  fetchExceptions: vi.fn(), fetchUnifiedLinkup: vi.fn(),
}));
const session = vi.hoisted(() => ({ filters: {} }));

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
vi.mock('../context/FilterContext', () => ({ useFilters: () => ({ filters: session.filters, refreshKey: 0 }) }));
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
const { default: CashFlowPage } = await import('../pages/CashFlowPage');
const { default: StatementPage } = await import('../pages/StatementPage');
const { default: OutstandingPaymentsPage } = await import('../pages/OutstandingPaymentsPage');
const { default: InsightsPage } = await import('../pages/InsightsPage');
const { default: OrderLifecyclePage } = await import('../pages/OrderLifecyclePage');
const { default: ExceptionInboxPage } = await import('../pages/ExceptionInboxPage');
const { currencyCompact } = await import('../utils/format');

const page = ui => <MemoryRouter useTransitions={false}>{ui}</MemoryRouter>;
const renderPage = ui => render(page(ui));
const failure = message => new Error(message);
// Returning to the tab after 30 s re-fetches every report with the same filters.
const refetchOnFocus = async (until) => {
  const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
  try {
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    return await until();
  } finally {
    later.mockRestore();
  }
};
const alertIn = async name => within(screen.getByRole('region', { name })).findByRole('alert');

const SUMMARY = { returnCount: 42, totalOrders: 500, returnRate: 8.4, customerReturns: 30, courierReturns: 12, goodReturns: 5, badReturns: 2, pendingCondition: 3 };

beforeEach(() => {
  session.filters = {};
  for (const fn of Object.values(api)) fn.mockReset().mockResolvedValue(null);
});

afterEach(() => {
  cleanup();
});

describe('Returns › Analytics', () => {
  it('a failed request shows ReportError, never "No returns found", "No data" or zero KPIs', async () => {
    api.fetchSummary.mockRejectedValue(failure('summary unavailable'));
    api.fetchReturnTrend.mockRejectedValue(failure('trend unavailable'));
    api.fetchReturnReasons.mockRejectedValue(failure('reasons unavailable'));
    api.fetchReturnTypes.mockRejectedValue(failure('types unavailable'));
    api.fetchReturns.mockRejectedValue(failure('returns unavailable'));
    renderPage(<ReturnsPage />);

    for (const [name, message] of [
      ['Return KPIs', 'summary unavailable'], ['Return trend', 'trend unavailable'], ['Return reasons', 'reasons unavailable'],
      ['Return types', 'types unavailable'], ['Returns detail', 'returns unavailable'],
    ]) {
      const alert = await alertIn(name);
      expect(within(alert).getByText(message), name).toBeTruthy();
      expect(within(alert).getByRole('button', { name: 'Retry' }), name).toBeTruthy();
    }
    expect(screen.queryByText('No returns found for selected filters')).toBeNull();
    expect(screen.queryByText('No data')).toBeNull();
    expect(screen.queryByText('No return data')).toBeNull();
    expect(screen.queryByRole('group', { name: 'Total returns' })).toBeNull();
    expect(screen.queryByText(/total returns/)).toBeNull();
  });

  it('accounts for every return: types, quality check and the record list tie to the headline', async () => {
    api.fetchSummary.mockResolvedValue({
      ...SUMMARY, returnCount: 60, customerReturns: 30, courierReturns: 12, preDispatchCancellations: 15, cancelledReturnRequests: 3,
      goodReturns: 5, badReturns: 2, pendingCondition: 30, unclassifiedCondition: 5, notApplicableCondition: 18,
    });
    api.fetchReturnTypes.mockResolvedValue([
      { type: 'customer', label: 'Customer return', count: '30' }, { type: 'pre_dispatch', label: 'Cancelled before dispatch', count: '15' },
      { type: 'courier', label: 'Courier return (RTO)', count: '12' }, { type: 'request_cancelled', label: 'Return request cancelled', count: '3' },
    ]);
    api.fetchReturns.mockResolvedValue({ total: 70, orders: 60, unmatched: 8, data: [{ orderItemId: 'OI-RET-1', returnType: 'RTO', myShare: 0 }] });
    renderPage(<ReturnsPage />);

    expect(within(await screen.findByRole('group', { name: 'Courier returns' })).getByText('15 more cancelled before dispatch')).toBeTruthy();
    const types = screen.getByRole('region', { name: 'Return types' });
    await within(types).findByText('Cancelled before dispatch');
    const parts = region => [...region.querySelectorAll('.tabular-nums')].reduce((sum, node) => sum + parseInt(node.textContent, 10), 0);
    expect(parts(types)).toBe(60);
    const quality = screen.getByRole('region', { name: 'Quality check' });
    expect(within(quality).getByText('Condition not recognised')).toBeTruthy();
    expect(parts(quality)).toBe(60);
    expect(screen.getByText('60 orders with a return + 8 not matched to an order + 2 further records of the same orders')).toBeTruthy();
  });

  it('Retry on the returns table loads the rows and keeps focus in the region', async () => {
    api.fetchReturns
      .mockRejectedValueOnce(failure('returns unavailable'))
      .mockResolvedValueOnce({ total: 1, data: [{ orderItemId: 'OI-RET-1', returnType: 'RTO', myShare: 0 }] });
    renderPage(<ReturnsPage />);
    const region = screen.getByRole('region', { name: 'Returns detail' });
    const retry = within(await within(region).findByRole('alert')).getByRole('button', { name: 'Retry' });
    retry.focus();
    fireEvent.click(retry);
    expect(document.activeElement).toBe(region);
    expect(await within(region).findByText('OI-RET-1')).toBeTruthy();
    expect(within(region).queryByRole('alert')).toBeNull();
    expect(document.activeElement).toBe(region);
  });

  it('a failed refresh of the same filters keeps the verified KPIs under the error', async () => {
    api.fetchSummary.mockResolvedValue(SUMMARY);
    renderPage(<ReturnsPage />);
    const kpis = screen.getByRole('region', { name: 'Return KPIs' });
    await within(kpis).findByRole('group', { name: 'Total returns' });

    api.fetchSummary.mockRejectedValueOnce(failure('summary unavailable'));
    const alert = await refetchOnFocus(() => within(kpis).findByRole('alert'));
    expect(within(alert).getByText('summary unavailable')).toBeTruthy();
    expect(within(within(kpis).getByRole('group', { name: 'Total returns' })).getByText('42')).toBeTruthy();
  });
});

describe('Cash Flow & SPF', () => {
  const today = new Date().toISOString().slice(0, 10);
  const CASH = {
    settlementHistory: [{ date: today, marketplace: 'flipkart', inflow: 5000, outflow: 0, net: 5000 }],
    unsettled: [], spfTotals: [], spfReasons: [], orderSpfSummary: [], orderSpfDetail: [], recentNefts: [],
  };

  it('a failed request shows ReportError, never ₹0 KPIs or the upload hint', async () => {
    api.fetchCashFlow.mockRejectedValue(Object.assign(failure('Request failed with status code 503'), {
      response: { status: 503, data: { error: 'Report busy' } },
    }));
    renderPage(<CashFlowPage />);
    const alert = await alertIn('Cash flow report');
    expect(within(alert).getByText('Report busy')).toBeTruthy();
    expect(within(alert).getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(screen.queryByText('No settlement data')).toBeNull();
    expect(screen.queryByText(/Upload FK settlement reports/)).toBeNull();
    expect(screen.queryByText('Settled (30 days)')).toBeNull();
    expect(document.body.textContent).not.toMatch(/₹0(?![\d.])/);
  });

  it('a failed refresh of the same marketplace keeps the verified figures under the error', async () => {
    api.fetchCashFlow.mockResolvedValue(CASH);
    renderPage(<CashFlowPage />);
    expect(await screen.findByText('Settled (30 days)')).toBeTruthy();

    api.fetchCashFlow.mockRejectedValueOnce(failure('cash flow unavailable'));
    const alert = await refetchOnFocus(() => alertIn('Cash flow report'));
    expect(within(alert).getByText('cash flow unavailable')).toBeTruthy();
    expect(screen.getByText('Settled (30 days)')).toBeTruthy();
    expect(screen.getAllByText(currencyCompact(5000)).length).toBeGreaterThan(0);
  });

  it('a failed marketplace change shows only the error, not the previous marketplace', async () => {
    api.fetchCashFlow.mockResolvedValueOnce(CASH).mockRejectedValueOnce(failure('cash flow unavailable'));
    const view = renderPage(<CashFlowPage />);
    expect(await screen.findByText('Settled (30 days)')).toBeTruthy();

    session.filters = { marketplace: 'amazon' };
    view.rerender(page(<CashFlowPage />));
    expect(await alertIn('Cash flow report')).toBeTruthy();
    expect(screen.queryByText('Settled (30 days)')).toBeNull();
  });
});

describe('Statements', () => {
  const SALE = {
    saleData: [{
      saleMonth: 'Nov 2026', monthKey: '2026-11', orderCount: 10, grossSale: 10000, returnAmount: 0, returnCount: 0,
      totalMpFees: 1000, bankReceived: 8000, settledCount: 9, pendingCount: 1, pendingExpectedNet: 900, pendingInvoice: 1000, settlementPct: 80,
    }],
    cashFlow: [],
  };

  it('a failed first load shows ReportError, not the "last verified report" banner or the upload hint', async () => {
    api.fetchSaleStatement.mockRejectedValue(failure('statement unavailable'));
    renderPage(<StatementPage />);
    const alert = await alertIn('Statement report');
    expect(within(alert).getByText('statement unavailable')).toBeTruthy();
    expect(within(alert).getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(screen.queryByText(/Showing the last verified report/)).toBeNull();
    expect(screen.queryByText('No settlement data found')).toBeNull();
  });

  it('a failed filter change hides the previous selection\'s statement', async () => {
    api.fetchSaleStatement.mockResolvedValueOnce(SALE).mockRejectedValueOnce(failure('statement unavailable'));
    const view = renderPage(<StatementPage />);
    expect(await screen.findByText('Nov 2026')).toBeTruthy();

    session.filters = { marketplace: 'flipkart' };
    view.rerender(page(<StatementPage />));
    expect(await alertIn('Statement report')).toBeTruthy();
    expect(screen.queryByText('Nov 2026')).toBeNull();
    expect(screen.queryByRole('group', { name: 'Total gross sale' })).toBeNull();
  });

  it('a failed refresh of the same filters keeps the statement under the error', async () => {
    api.fetchSaleStatement.mockResolvedValue(SALE);
    renderPage(<StatementPage />);
    expect(await screen.findByText('Nov 2026')).toBeTruthy();

    api.fetchSaleStatement.mockRejectedValueOnce(failure('statement unavailable'));
    const alert = await refetchOnFocus(() => alertIn('Statement report'));
    expect(within(alert).getByText('statement unavailable')).toBeTruthy();
    expect(screen.getByText('Nov 2026')).toBeTruthy();
  });
});

describe('Outstanding Payments drilldown', () => {
  const ORDER = { order_item_id: 'OI-OUT-1', order_id: 'OD-1', order_date: '2026-11-01', days_outstanding: 40, marketplace: 'flipkart', seller_account: 'default', sku: 'SKU-1', category: 'Kurtas', orders_status: 'Delivered', final_invoice_amount: 999, aging_bucket: '31-60' };
  const renderOutstanding = () => render(
    <MemoryRouter useTransitions={false} initialEntries={['/outstanding-payments']}><OutstandingPaymentsPage /></MemoryRouter>,
  );
  const tab = name => screen.getByRole('button', { name: new RegExp(name) });
  // The page logs each failed request; keep the expected failures out of the test output.
  beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('shows lines that add up to the total, true ages, and orders settled without a payment', async () => {
    const total = {
      total_orders_count: 9, not_payable_count: 1, orders_count: 3, no_payment_count: 2, no_payment_amount: 80,
      aging_0_15: 100, aging_16_30: 0, aging_31_60: 250, aging_60_plus: 0, total: 350,
    };
    api.fetchOutstandingSummary.mockResolvedValue({
      kpis: { total_orders: 1000, returns: 200, marketplace_fees: 100, payment_received: 450, not_payable: 50, settlement_difference: -120, unsettled: 320, settled_not_paid: 30, total_outstanding: 350 },
      b2c: { channels: [{ channel_key: 'flipkart', channel_name: 'Flipkart', total_orders_amount: 1000, ...total, accounts: [] }], total },
      d2c: { vendors: [], total: {} },
    });
    renderOutstanding();
    const section = await screen.findByRole('region', { name: 'How the outstanding total is reached' });
    const amounts = [...section.querySelectorAll('dl')].map(dl => [...dl.querySelectorAll('dd')].map(dd => Number(dd.textContent.replace(/[₹,]/g, ''))));
    expect(amounts[0]).toEqual([1000, -200, -100, -450, -50, 120, 320, 30, 350]);
    expect(amounts[1]).toEqual([100, 0, 250, 0]);
    expect(within(section).getByText(/2 more orders \(₹80\) have a settlement that paid nothing/)).toBeTruthy();
    // Nothing is over 60 days old, so no figure falls back to the 31–60 day amount.
    expect(screen.queryByText(/over 60 days old$/)).toBeNull();
    expect(screen.getByText('Within 60 days')).toBeTruthy();
  });

  it('a failed orders request shows ReportError, never "No order … is awaiting payment"', async () => {
    api.fetchOutstandingOrders.mockRejectedValue(failure('orders unavailable'));
    renderOutstanding();
    // The filter effect and the debounced search both load page 1 on mount.
    await waitFor(() => expect(api.fetchOutstandingOrders).toHaveBeenCalledTimes(2));
    const alert = await alertIn('Unsettled orders');
    expect(within(alert).getByText('orders unavailable')).toBeTruthy();
    expect(screen.queryByText('No order in this selection is awaiting payment.')).toBeNull();
    expect(screen.queryByText('No outstanding orders')).toBeNull();
    expect(tab('Orders awaiting payment').textContent).not.toMatch(/\(0\)/);

    api.fetchOutstandingOrders.mockResolvedValueOnce({ data: [ORDER], total: 1, page: 1, pageSize: 50 });
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    const region = screen.getByRole('region', { name: 'Unsettled orders' });
    expect(await within(region).findByText('OI-OUT-1')).toBeTruthy();
    expect(within(region).queryByRole('alert')).toBeNull();
  });

  it('a failed page change keeps the rows; a failed filter change drops them', async () => {
    api.fetchOutstandingOrders.mockResolvedValue({ data: [ORDER], total: 120, page: 1, pageSize: 50 });
    renderOutstanding();
    const region = screen.getByRole('region', { name: 'Unsettled orders' });
    await waitFor(() => expect(api.fetchOutstandingOrders).toHaveBeenCalledTimes(2));
    expect(await within(region).findByText('OI-OUT-1')).toBeTruthy();

    api.fetchOutstandingOrders.mockRejectedValueOnce(failure('page unavailable'));
    fireEvent.click(within(region).getByRole('button', { name: 'Next' }));
    expect(within(await within(region).findByRole('alert')).getByText('page unavailable')).toBeTruthy();
    expect(within(region).getByText('OI-OUT-1')).toBeTruthy();

    api.fetchOutstandingOrders.mockRejectedValueOnce(failure('filter unavailable'));
    fireEvent.change(screen.getByDisplayValue('All active statuses'), { target: { value: 'Delivered' } });
    expect(await within(region).findByText('filter unavailable')).toBeTruthy();
    expect(within(region).queryByText('OI-OUT-1')).toBeNull();
    expect(screen.queryByText('No orders match your filter criteria.')).toBeNull();
  });

  it('a failed invoices request shows ReportError, never "All uploaded marketplace invoices are settled"', async () => {
    api.fetchOutstandingInvoices.mockRejectedValue(failure('invoices unavailable'));
    renderOutstanding();
    fireEvent.click(tab('Pending invoices'));
    const alert = await alertIn('Pending invoices');
    expect(within(alert).getByText('invoices unavailable')).toBeTruthy();
    expect(screen.queryByText('All uploaded marketplace invoices are settled and paid.')).toBeNull();
    expect(tab('Pending invoices').textContent).not.toMatch(/\(0\)/);
  });
});

describe('Return Insights', () => {
  it.each([
    ['Return intelligence', 'fetchReturnHeatmap', null, 'Total returns'],
    ['RTO risk', 'fetchRtoRisk', 'RTO risk', 'Critical SKUs'],
    ['Fulfilment P&L', 'fetchFulfilmentPl', 'Fulfilment P&L', 'Revenue vs fees by fulfilment type'],
  ])('%s: a failed request shows ReportError, never zero KPIs or "No data yet"', async (name, fetcher, tabLabel, gone) => {
    api[fetcher].mockRejectedValue(failure(`${name} unavailable`));
    renderPage(<InsightsPage />);
    if (tabLabel) fireEvent.click(screen.getByRole('button', { name: tabLabel }));
    const alert = await alertIn(name);
    expect(within(alert).getByText(`${name} unavailable`)).toBeTruthy();
    expect(within(alert).getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(screen.queryByText('No data yet')).toBeNull();
    expect(screen.queryByText(gone)).toBeNull();
  });

  it('a failed refresh of the same filters keeps the RTO risk table under the error', async () => {
    api.fetchRtoRisk.mockResolvedValue({
      bySku: [{ sku: 'SKU-RTO-1', category: 'Kurtas', marketplace: 'flipkart', orders: 10, returns: 3, return_rate: 30, return_value: 3000 }],
      byStateCategory: [],
    });
    renderPage(<InsightsPage />);
    fireEvent.click(screen.getByRole('button', { name: 'RTO risk' }));
    expect(await screen.findByText('SKU-RTO-1')).toBeTruthy();

    api.fetchRtoRisk.mockRejectedValueOnce(failure('RTO risk unavailable'));
    const alert = await refetchOnFocus(() => alertIn('RTO risk'));
    expect(within(alert).getByText('RTO risk unavailable')).toBeTruthy();
    expect(screen.getByText('SKU-RTO-1')).toBeTruthy();
  });
});

describe('Order Linkup', () => {
  const linkup = (id, over = {}) => ({
    total: 120, data: [{ id, order_id: `ORDER-${id}`, order_item_id: `ITEM-${id}`, marketplace: 'flipkart', final_invoice_amount: '500.00', settlement_count: '2', total_bank_settlement: '410.00', ...over }],
  });

  it('asks for the marketplace chosen in the header, and starts again at page 1', async () => {
    api.fetchUnifiedLinkup.mockImplementation(async ({ marketplace, page }) => linkup(`${marketplace}-${page}`));
    session.filters = { marketplace: 'flipkart', startDate: '2026-01-01' };
    const view = renderPage(<OrderLifecyclePage />);
    expect(await screen.findByRole('button', { name: 'ORDER-flipkart-1' })).toBeTruthy(); // the order opens from the keyboard
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('ORDER-flipkart-2');

    session.filters = { marketplace: 'meesho' };
    view.rerender(page(<OrderLifecyclePage />));
    expect(screen.queryByText('ORDER-flipkart-2')).toBeNull();
    await screen.findByText('ORDER-meesho-1');
    expect(api.fetchUnifiedLinkup.mock.calls.map(([f]) => [f.marketplace, f.page, f.startDate])).toEqual([
      ['flipkart', 1, undefined], ['flipkart', 2, undefined], ['meesho', 1, undefined],
    ]);
  });

  it('says "Not settled" for an order without a settlement, and shows a failure as a failure', async () => {
    api.fetchUnifiedLinkup.mockResolvedValueOnce(linkup('1', { settlement_count: 0, total_bank_settlement: 0 }));
    const view = renderPage(<OrderLifecyclePage />);
    expect(await screen.findByText('Not settled')).toBeTruthy();
    view.unmount();

    api.fetchUnifiedLinkup.mockRejectedValueOnce(failure('database is starting'));
    renderPage(<OrderLifecyclePage />);
    expect((await alertIn('Orders')).textContent).toContain('database is starting');
    expect(screen.queryByText('No orders found.')).toBeNull();
  });
});

describe('Exception Inbox', () => {
  const ITEM = { key: 'failed_upload:1', type: 'failed_upload', severity: 'critical', title: 'Flipkart settlement upload failed', detail: 'Row 4: bad date', route: '/upload', marketplace: 'flipkart' };
  const RESOLVED = { ...ITEM, key: 'failed_upload:2', title: 'Myntra returns upload failed', resolution: { status: 'resolved' } };

  it('a failed request shows ReportError with Retry, never "Inbox is clear" or zero counts', async () => {
    api.fetchExceptions
      .mockRejectedValueOnce(failure('exceptions unavailable'))
      .mockResolvedValueOnce({ summary: { total: 1, critical: 1 }, items: [ITEM] });
    renderPage(<ExceptionInboxPage />);
    const alert = await alertIn('Exceptions');
    expect(within(alert).getByText('exceptions unavailable')).toBeTruthy();
    expect(screen.queryByText('Inbox is clear')).toBeNull();
    expect(screen.queryByText('0')).toBeNull();

    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(ITEM.title)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('"Show resolved" hides the previous list and counts until the new view answers', async () => {
    let answer;
    api.fetchExceptions
      .mockResolvedValueOnce({ summary: { total: 1, critical: 1 }, items: [ITEM] })
      .mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
    renderPage(<ExceptionInboxPage />);
    expect(await screen.findByText(ITEM.title)).toBeTruthy();

    fireEvent.click(screen.getByRole('checkbox', { name: 'Show resolved' }));
    await waitFor(() => expect(api.fetchExceptions).toHaveBeenLastCalledWith(expect.objectContaining({ includeResolved: true })));
    expect(screen.queryByText(ITEM.title)).toBeNull();
    expect(screen.getByText('Loading exceptions…')).toBeTruthy();

    await act(async () => { answer({ summary: { total: 2, critical: 2 }, items: [ITEM, RESOLVED] }); });
    expect(await screen.findByText(RESOLVED.title)).toBeTruthy();
  });

  it('asks for the marketplace chosen in the header, and says what is open again or not listed', async () => {
    session.filters = { marketplace: 'myntra_vb', startDate: '2026-01-01' };
    api.fetchExceptions.mockResolvedValueOnce({
      summary: { total: 31, warning: 31 }, hidden: { unmapped_sku: 6 },
      items: [{ ...ITEM, resolution: { status: 'open', reopened: true, resolved_at: '2026-12-01T06:00:00Z' } }],
    });
    renderPage(<ExceptionInboxPage />);
    expect(await screen.findByText(/Open again: new cases since it was resolved on/)).toBeTruthy();
    expect(screen.getByText(/^6 more not shown/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Failed uploads' }));
    expect(screen.queryByText(/more not shown/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Resolve' })).toBeTruthy();
    expect(api.fetchExceptions).toHaveBeenCalledWith({ includeResolved: false, marketplace: 'myntra_vb' });
  });
});
