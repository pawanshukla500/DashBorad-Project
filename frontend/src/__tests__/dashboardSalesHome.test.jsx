// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Sales Analysis (/sales) owns the sales reports; the Dashboard keeps a
// values-only snapshot of the same /api/summary plus returns health.
const api = vi.hoisted(() => ({
  fetchSummary: vi.fn(),
  fetchSalesTrend: vi.fn(),
  fetchTopProducts: vi.fn(),
  fetchReturnReasons: vi.fn(),
  fetchBrandSales: vi.fn(),
  fetchBrandTopSkus: vi.fn(),
  fetchOrders: vi.fn(),
  fetchAllOrders: vi.fn(),
  fetchOrderDetail: vi.fn(),
  searchOrder: vi.fn(),
  // useFetch's refetch clears the client read cache.
  invalidateApiReadCache: vi.fn(),
}));
const session = vi.hoisted(() => ({ filters: {} }));

vi.mock('../api/client', () => api);
// The real client (read at the end with vi.importActual) imports Firebase.
vi.mock('../api/firebase', () => ({ auth: { currentUser: null }, signOut: vi.fn() }));
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { role: 'admin', email: 'admin@example.test' } }) }));
vi.mock('../context/FilterContext', () => ({ useFilters: () => ({ filters: session.filters, refreshKey: 0 }) }));
vi.mock('recharts', async () => {
  const { createElement: h } = await import('react');
  const Wrap = ({ children }) => h('div', null, children);
  const Nothing = () => null;
  return {
    ResponsiveContainer: Wrap, ComposedChart: Wrap, BarChart: Wrap, Bar: Nothing, Line: Nothing, Area: Nothing,
    CartesianGrid: Nothing, XAxis: Nothing, YAxis: Nothing, Tooltip: Nothing, Legend: Nothing, Cell: Nothing,
  };
});

const { default: Dashboard } = await import('../pages/Dashboard');
const { default: SalesPage } = await import('../pages/SalesPage');
const { default: ReportError } = await import('../components/ReportError');

const SUMMARY = {
  totalOrders: 1234, totalRevenue: 456789, bankReceived: 321000, myShare: 321000, avgOrderValue: 370,
  returnCount: 100, returnRate: 8.1, customerReturns: 60, courierReturns: 40, totalRefunds: 12000,
  goodReturns: 3, badReturns: 1, totalFees: 5000, totalCommission: 2000, unsettledCount: 7, unsettledAmount: 21000, pendingCondition: 9,
};
const SNAPSHOT_TITLES = ['Total orders', 'Gross revenue', 'Bank received'];

const renderAt = (url, page) => render(
  <MemoryRouter useTransitions={false} initialEntries={[url]}>{page}</MemoryRouter>,
);
const kpiValue = title => screen.getByRole('group', { name: title }).querySelector('p.tabular-nums').textContent;
const snapshotValues = () => Object.fromEntries(SNAPSHOT_TITLES.map(title => [title, kpiValue(title)]));

beforeEach(() => {
  session.filters = {};
  api.fetchSummary.mockResolvedValue(SUMMARY);
  api.fetchSalesTrend.mockResolvedValue([]);
  api.fetchTopProducts.mockResolvedValue([]);
  api.fetchReturnReasons.mockResolvedValue([]);
  api.fetchBrandSales.mockResolvedValue({ combined: [], byMarketplace: [] });
  api.fetchBrandTopSkus.mockResolvedValue({});
  api.fetchOrders.mockResolvedValue({ data: [], total: 0 });
  api.fetchAllOrders.mockResolvedValue([]);
  api.fetchOrderDetail.mockResolvedValue(null);
  api.searchOrder.mockResolvedValue({ orders: [], settlements: [], returns: [] });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('Test 1: the Dashboard keeps a values-only sales snapshot and returns health', () => {
  it('reads only /summary and links to Sales Analysis for the sales reports', async () => {
    renderAt('/', <Dashboard />);
    const snapshot = await screen.findByRole('region', { name: 'Sales snapshot' });
    await within(snapshot).findByRole('group', { name: 'Total orders' });
    expect(screen.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeTruthy();

    expect(api.fetchSummary).toHaveBeenCalledTimes(1);
    expect(api.fetchSalesTrend).not.toHaveBeenCalled();
    expect(api.fetchTopProducts).not.toHaveBeenCalled();
    expect(api.fetchReturnReasons).not.toHaveBeenCalled();

    for (const title of SNAPSHOT_TITLES) expect(within(snapshot).getByRole('group', { name: title })).toBeTruthy();
    expect(within(snapshot).queryByRole('group', { name: 'Return rate' })).toBeNull();
    expect(within(snapshot).getByRole('link', { name: 'Open Sales Analysis' }).getAttribute('href')).toBe('/sales');

    const returns = screen.getByRole('region', { name: 'Returns health' });
    expect(within(returns).getByRole('group', { name: 'Return rate' })).toBeTruthy();
    expect(within(within(returns).getByRole('group', { name: 'Recovery rate' })).getByText('75.0%')).toBeTruthy();
    expect(within(returns).getByText('3 good of 4 checked')).toBeTruthy();

    for (const gone of ['Sales Trend', 'Top Products', 'Category Breakdown', 'Return Reasons', 'Fees Paid']) {
      expect(screen.queryByText(new RegExp(gone, 'i')), gone).toBeNull();
    }
    expect(screen.getByText('Combined view across all marketplaces')).toBeTruthy();
  });

  it('shows KPI sub-lines, Money flow and Needs attention from the same /summary', async () => {
    renderAt('/', <Dashboard />);
    const snapshot = await screen.findByRole('region', { name: 'Sales snapshot' });
    await within(snapshot).findByRole('group', { name: 'Total orders' });
    expect(within(within(snapshot).getByRole('group', { name: 'Total orders' })).getByText('100 returns')).toBeTruthy();
    expect(within(within(snapshot).getByRole('group', { name: 'Gross revenue' })).getByText('Avg ₹370 per order item')).toBeTruthy();
    // Marketplace fees include commission: /summary totalFees (₹5.0K) + totalCommission (₹2.0K).
    expect(within(within(snapshot).getByRole('group', { name: 'Bank received' })).getByText('₹7.0K in marketplace fees')).toBeTruthy();

    const flow = screen.getByRole('region', { name: 'Money flow' });
    expect(within(flow).getByText('Gross revenue')).toBeTruthy();
    expect(within(flow).getByText('₹4.57L')).toBeTruthy();
    expect(within(flow).getByText('Bank received')).toBeTruthy();
    expect(within(flow).getByText('₹3.21L')).toBeTruthy();
    expect(within(flow).getByText('Refunds')).toBeTruthy();
    expect(within(flow).getByText('₹12.0K')).toBeTruthy();
    expect(within(flow).getByText('Marketplace fees')).toBeTruthy();
    expect(within(flow).getByText('₹7.0K')).toBeTruthy();
    // Bar widths are aria-hidden; each row also carries its share as text.
    expect(within(flow).getByText('(100.0% of gross revenue)')).toBeTruthy();
    expect(within(flow).getByText('(70.3% of gross revenue)')).toBeTruthy();

    const attention = screen.getByRole('region', { name: 'Needs attention' });
    expect(within(attention).getByText('Unsettled orders')).toBeTruthy();
    expect(within(attention).getByText('7 · ₹21.0K')).toBeTruthy();
    expect(within(attention).getByText('Returns pending QC check')).toBeTruthy();
    expect(within(attention).getByText('9')).toBeTruthy();
    expect(screen.getAllByRole('link', { name: 'Outstanding Payments' })).toHaveLength(1);
  });

  it('money flow: net-negative bank received keeps its signed share as text', async () => {
    api.fetchSummary.mockResolvedValueOnce({ ...SUMMARY, bankReceived: -120000 });
    renderAt('/', <Dashboard />);
    const flow = await screen.findByRole('region', { name: 'Money flow' });
    // -120000 / 456789 gross = -26.3%; the bar clamps to 0 but the text must not.
    expect(await within(flow).findByText('(-26.3% of gross revenue)')).toBeTruthy();
    expect(within(flow).getByText('₹-1.20L')).toBeTruthy();
  });

  it('order search: typing a query opens the results dropdown', async () => {
    api.searchOrder.mockResolvedValue({
      orders: [{
        order_item_id: 'OD-88231', order_id: 'OD-88231', orders_status: 'Delivered',
        sku: 'EJ1201-16001', category: 'Kurta Sets', marketplace: 'flipkart',
        order_date: '2026-12-10', final_invoice_amount: 1299,
      }],
      settlements: [], returns: [],
    });
    renderAt('/', <Dashboard />);
    const input = await screen.findByRole('combobox', { name: 'Search order by ID or item ID' });
    fireEvent.change(input, { target: { value: 'OD-88231' } });
    // The 420 ms debounce then the stubbed searchOrder answer the query.
    expect(await screen.findByText('OD-88231')).toBeTruthy();
    expect(screen.getByText('EJ1201-16001')).toBeTruthy();
    expect(screen.getByText('Delivered')).toBeTruthy();
    expect(api.searchOrder).toHaveBeenCalledWith('OD-88231');
    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByText('EJ1201-16001')).toBeNull());
  });

  it('links unsettled orders to Outstanding Payments for the selected Myntra account', async () => {
    session.filters = { marketplace: 'myntra_ej' };
    renderAt('/', <Dashboard />);
    const link = await screen.findByRole('link', { name: 'Outstanding Payments' });
    expect(link.getAttribute('href')).toBe('/outstanding-payments?channel=myntra&account=myntra_ej');
    expect(screen.getByText('Showing data for Myntra (EJ)')).toBeTruthy();
  });

  it('shows ReportError with Retry inside the cards and keeps the header usable', async () => {
    api.fetchSummary.mockRejectedValueOnce(new Error('summary unavailable'));
    renderAt('/', <Dashboard />);

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('summary unavailable')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'Sales snapshot' })).getByRole('alert')).toBe(alert);
    expect(screen.getByRole('combobox', { name: 'Search order by ID or item ID' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open Sales Analysis' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Outstanding Payments' })).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'Total orders' })).toBeNull();

    // A keyboard user activates the focused Retry; the skeleton replaces the
    // button, so focus must land on the snapshot heading, never <body>.
    const retry = within(alert).getByRole('button', { name: 'Retry' });
    retry.focus();
    fireEvent.click(retry);
    const heading = screen.getByRole('heading', { name: 'Sales snapshot' });
    expect(document.activeElement).toBe(heading);
    await screen.findByRole('group', { name: 'Total orders' });
    expect(api.fetchSummary).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(document.activeElement).toBe(heading);
  });
});

describe('Test 2: Sales Analysis owns the KPIs, with loading and error states', () => {
  it('shows the same Total Orders, Gross Revenue and Bank Received strings as the Dashboard snapshot', async () => {
    renderAt('/sales', <SalesPage />);
    await screen.findByRole('group', { name: 'Total orders' });
    const sales = snapshotValues();
    cleanup();

    renderAt('/', <Dashboard />);
    await screen.findByRole('group', { name: 'Total orders' });
    expect(snapshotValues()).toEqual(sales);
    expect(sales).toEqual({ 'Total orders': '1,234', 'Gross revenue': '₹4.57L', 'Bank received': '₹3.21L' });
  });

  it('shows a 4-card skeleton while /summary is pending, never zeros', async () => {
    api.fetchSummary.mockReturnValue(new Promise(() => {}));
    const { container } = renderAt('/sales', <SalesPage />);
    await waitFor(() => expect(api.fetchOrders).toHaveBeenCalled());

    const busy = container.querySelector('[aria-busy="true"]');
    expect(busy.children).toHaveLength(4);
    expect(screen.queryByRole('group', { name: 'Total orders' })).toBeNull();
    expect(document.body.textContent).not.toMatch(/₹0(?![\d.])/);
    expect(document.body.textContent).not.toContain('0.0%');
  });

  it('shows ReportError with Retry on a /summary rejection, never ₹0', async () => {
    api.fetchSummary.mockRejectedValue(new Error('summary unavailable'));
    renderAt('/sales', <SalesPage />);

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'Total orders' })).toBeNull();
    expect(document.body.textContent).not.toMatch(/₹0(?![\d.])/);
    expect(document.body.textContent).not.toContain('0.0%');
  });

  it('keeps keyboard focus in the KPI region when Retry fails again', async () => {
    api.fetchSummary.mockRejectedValue(new Error('summary unavailable'));
    renderAt('/sales', <SalesPage />);

    const retry = within(await screen.findByRole('alert')).getByRole('button', { name: 'Retry' });
    retry.focus();
    fireEvent.click(retry);
    const region = screen.getByRole('region', { name: 'Sales KPIs' });
    expect(document.activeElement).toBe(region);
    await waitFor(() => expect(api.fetchSummary).toHaveBeenCalledTimes(2));
    expect(await within(region).findByRole('alert')).toBeTruthy();
    expect(document.activeElement).toBe(region);
  });

  it('names the filtered marketplace in the subtitle', async () => {
    session.filters = { marketplace: 'flipkart' };
    renderAt('/sales', <SalesPage />);
    expect(await screen.findByText('Showing data for Flipkart')).toBeTruthy();
    expect(screen.queryByText('Order details · all marketplaces')).toBeNull();
  });
});

describe('Test 2b: Sales orders table and brand reports read what /orders and the brand reports send', () => {
  const orderCell = (id, head) => {
    const row = screen.getByText(id).closest('tr');
    const heads = within(row.closest('table')).getAllByRole('columnheader').map(th => th.textContent);
    return within(row).getAllByRole('cell')[heads.indexOf(head)].textContent;
  };

  it('Sale amt is the settled sale amount, else the invoice; Myntra has no offer amount', async () => {
    api.fetchOrders.mockResolvedValue({ total: 3, data: [
      // pg NUMERIC arrives as strings; /orders has no saleAmount field.
      { orderItemId: 'FK-SETTLED', marketplace: 'flipkart', qty: 1, finalInvoiceAmount: '1155.00', totalShareAmount: '-50.00', settledSaleAmount: '1100.00' },
      { orderItemId: 'FK-UNSETTLED', marketplace: 'flipkart', qty: 1, finalInvoiceAmount: '999.00', totalShareAmount: '0.00', settledSaleAmount: null },
      // myntraUpload.js writes the seller price into total_share_amount.
      { orderItemId: 'MY-1', marketplace: 'myntra', qty: 1, finalInvoiceAmount: '416.00', totalShareAmount: '416.00', settledSaleAmount: null },
    ] });
    renderAt('/sales', <SalesPage />);
    await screen.findByText('FK-SETTLED');

    expect(orderCell('FK-SETTLED', 'Sale amt')).toBe('₹1100');
    expect(orderCell('FK-SETTLED', 'Offer amt')).toBe('₹-50');
    expect(orderCell('FK-UNSETTLED', 'Sale amt')).toBe('₹999');
    expect(orderCell('MY-1', 'Invoice amt')).toBe('₹416');
    expect(orderCell('MY-1', 'Offer amt')).toBe('—');
  });

  it('a failed refresh of the same filters keeps the brand report under the error', async () => {
    api.fetchBrandSales
      .mockResolvedValueOnce({ combined: [{ brand: 'Youthnic', orders: 3, revenue: 900, myShare: 600, returns: 1, returnRate: 33.3 }], byMarketplace: [] })
      .mockRejectedValueOnce(new Error('brand sales unavailable'));
    renderAt('/sales', <SalesPage />);
    const brands = screen.getByRole('region', { name: 'Brand performance' });
    expect(await within(brands).findByText('Youthnic')).toBeTruthy();

    // Returning to the tab after 30 s re-fetches every report with the same filters.
    const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
    try {
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
      const alert = await within(brands).findByRole('alert');
      expect(within(alert).getByText('brand sales unavailable')).toBeTruthy();
      expect(within(brands).getByText('Youthnic')).toBeTruthy();
    } finally {
      later.mockRestore();
    }
  });

  it('a failed brand report shows ReportError with Retry, not an endless skeleton', async () => {
    api.fetchBrandSales
      .mockRejectedValueOnce(new Error('brand sales unavailable'))
      .mockResolvedValueOnce({ combined: [{ brand: 'Youthnic', orders: 3, revenue: 900, myShare: 600, returns: 1, returnRate: 33.3 }], byMarketplace: [] });
    api.fetchBrandTopSkus.mockRejectedValueOnce(Object.assign(new Error('Request failed with status code 503'), {
      response: { status: 503, data: { error: 'Report busy' } },
    }));
    renderAt('/sales', <SalesPage />);

    const skus = screen.getByRole('region', { name: 'Top 25 SKUs by brand' });
    const skusAlert = await within(skus).findByRole('alert');
    expect(within(skusAlert).getByText('Report busy')).toBeTruthy();
    expect(skusAlert.textContent).toMatch(/database is reachable/i);
    expect(skus.querySelector('.animate-pulse')).toBeNull();

    const brands = screen.getByRole('region', { name: 'Brand performance' });
    const alert = await within(brands).findByRole('alert');
    expect(within(alert).getByText('brand sales unavailable')).toBeTruthy();
    expect(brands.querySelector('.animate-pulse')).toBeNull();

    // Retry swaps the alert for the skeleton, then the report; focus stays on the region.
    const retry = within(alert).getByRole('button', { name: 'Retry' });
    retry.focus();
    fireEvent.click(retry);
    expect(document.activeElement).toBe(brands);
    expect(await within(brands).findByText('Youthnic')).toBeTruthy();
    expect(within(brands).queryByRole('alert')).toBeNull();
    expect(document.activeElement).toBe(brands);
    expect(api.fetchBrandSales).toHaveBeenCalledTimes(2);
  });
});

describe('Test 2e: what became of the orders, brand share and the trend comparison', () => {
  const part = (orders, amount) => ({ orders, amount });
  // 100 ordered, 30 returned, 70 kept, 65 paid, 5 awaiting payment.
  const OUTCOMES = { cancelled: part(0, 0), courier: part(12, 1200), customer: part(18, 1800), other_return: part(0, 0), not_delivered: part(0, 0), kept: part(70, 7000) };

  it('shows one row per outcome, and splits the kept orders into settled and awaiting payment', async () => {
    api.fetchSummary.mockResolvedValue({ ...SUMMARY, totalOrders: 100, totalRevenue: 10000, unsettledCount: 5, unsettledAmount: 500, outcomes: OUTCOMES });
    const { container } = renderAt('/sales', <SalesPage />);
    const blocks = () => container.querySelector('[aria-label="Sales KPIs"]').parentElement.childElementCount;
    const whileLoading = blocks();
    const card = await screen.findByRole('region', { name: 'What became of these orders' });
    expect(blocks()).toBe(whileLoading); // the skeleton held its place
    const cells = label => within(within(card).getByRole('rowheader', { name: label }).closest('tr')).getAllByRole('cell').map(cell => cell.textContent);
    expect(cells('Ordered')).toEqual(['100', '₹10,000', '100.0%']);
    expect(cells('Courier return (RTO)')).toEqual(['12', '₹1,200', '12.0%']);
    expect(cells('Customer return')).toEqual(['18', '₹1,800', '18.0%']);
    expect(cells('Kept')).toEqual(['70', '₹7,000', '70.0%']);
    expect(cells('Settled')).toEqual(['65', '₹6,500', '65.0%']);
    expect(cells('Awaiting payment')).toEqual(['5', '₹500', '5.0%']);
  });

  it('brand share is of all revenue, Unknown included, not of the largest brand', async () => {
    const brand = (name, revenue) => ({ brand: name, orders: 1, revenue, myShare: 0, returns: 0, returnRate: 0 });
    api.fetchBrandSales.mockResolvedValue({ combined: [brand('Youthnic', '600.00'), brand('Sangria', '300.00'), brand('Unknown', '100.00')], byMarketplace: [] });
    renderAt('/sales', <SalesPage />);
    const brands = screen.getByRole('region', { name: 'Brand performance' });
    await within(brands).findByText('Youthnic');
    for (const share of ['60.0%', '30.0%', '10.0%']) expect(within(brands).getByText(share)).toBeTruthy();
  });

  it('names both periods of the trend comparison, and makes none without an earlier period', async () => {
    const row = { period: '2026-12', revenue: '900.00', myShare: 0, orders: 9, returns: 0 };
    const comparison = { from: '2026-12-01', to: '2026-12-20', previousFrom: '2026-11-01', previousTo: '2026-11-20', previousRevenue: '1000.00' };
    // The whole of November is far larger: comparing with it would read as a collapse.
    api.fetchSalesTrend.mockResolvedValue([{ ...row, period: '2026-11', revenue: '9000.00' }, { ...row, comparison }]);
    renderAt('/sales', <SalesPage />);
    const trend = screen.getByRole('region', { name: 'Sales trend' });
    expect((await within(trend).findByText(/^gross sales,/)).textContent).toMatch(/1\s?–\s?20 Dec 2026/);
    expect(within(trend).getByText('-10.0%')).toBeTruthy();
    expect(within(trend).getByText(/^vs/).textContent).toMatch(/1\s?–\s?20 Nov 2026/);
    cleanup();

    api.fetchSalesTrend.mockResolvedValue([{ ...row, comparison: { ...comparison, previousRevenue: '0' } }]);
    renderAt('/sales', <SalesPage />);
    expect(await screen.findByText(/^gross sales,/)).toBeTruthy();
    expect(screen.queryByText(/^vs/)).toBeNull();
  });

  it('the Orders table says loading or shows the error, never 0 order items', async () => {
    api.fetchOrders.mockRejectedValueOnce(new Error('orders unavailable'));
    renderAt('/sales', <SalesPage />);
    expect(screen.getByText('Loading')).toBeTruthy();
    const table = screen.getByRole('region', { name: 'Orders' });
    expect(within(await within(table).findByRole('alert')).getByText('orders unavailable')).toBeTruthy();
    expect(screen.queryByText('0 order items')).toBeNull();
    fireEvent.click(within(table).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('0 order items')).toBeTruthy();
  });
});

describe('Test 2c: a failed chart report is an error with Retry, not an empty chart', () => {
  it('Sales trend and Top products show ReportError when their request fails', async () => {
    api.fetchSalesTrend.mockRejectedValueOnce(new Error('trend unavailable'));
    api.fetchTopProducts.mockRejectedValueOnce(new Error('products unavailable'));
    renderAt('/sales', <SalesPage />);

    for (const [name, message] of [['Sales trend', 'trend unavailable'], ['Top products', 'products unavailable']]) {
      const alert = await within(screen.getByRole('region', { name })).findByRole('alert');
      expect(within(alert).getByText(message)).toBeTruthy();
      expect(within(alert).getByRole('button', { name: 'Retry' })).toBeTruthy();
    }
    expect(screen.queryByText('No product data')).toBeNull();
  });
});

describe('Test 2d: a failed refresh of the same filters keeps the verified KPIs under the error', () => {
  // Returning to the tab after 30 s re-fetches /summary with the same filters.
  const refetchOnFocus = async () => {
    const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
    try {
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
      return await screen.findByRole('alert');
    } finally {
      later.mockRestore();
    }
  };

  it('Sales Analysis keeps the KPI cards under the error', async () => {
    renderAt('/sales', <SalesPage />);
    await screen.findByRole('group', { name: 'Total orders' });
    api.fetchSummary.mockRejectedValueOnce(new Error('summary unavailable'));

    const alert = await refetchOnFocus();
    expect(within(alert).getByText('summary unavailable')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'Sales KPIs' })).getByRole('alert')).toBe(alert);
    expect(kpiValue('Total orders')).toBe('1,234');
    expect(kpiValue('Return rate')).toBe('8.1%');
  });

  it('the Dashboard keeps the snapshot, Returns health, Money flow and Needs attention', async () => {
    renderAt('/', <Dashboard />);
    await screen.findByRole('group', { name: 'Total orders' });
    api.fetchSummary.mockRejectedValueOnce(new Error('summary unavailable'));

    const alert = await refetchOnFocus();
    expect(within(alert).getByText('summary unavailable')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'Sales snapshot' })).getByRole('alert')).toBe(alert);
    expect(snapshotValues()).toEqual({ 'Total orders': '1,234', 'Gross revenue': '₹4.57L', 'Bank received': '₹3.21L' });
    expect(within(screen.getByRole('region', { name: 'Returns health' })).getByRole('group', { name: 'Return rate' })).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'Money flow' })).getByText('₹4.57L')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'Needs attention' })).getByText('7 · ₹21.0K')).toBeTruthy();
    expect(screen.queryByText('Not available until the summary loads.')).toBeNull();
  });
});

describe('Test 3: a filter change never shows the previous selection\'s totals', () => {
  it.each([
    ['Dashboard snapshot', '/', () => <Dashboard />],
    ['Sales Analysis KPIs', '/sales', () => <SalesPage />],
  ])('%s: skeleton while the new selection loads, then its values', async (_name, url, page) => {
    const view = renderAt(url, page());
    await screen.findByRole('group', { name: 'Total orders' });
    expect(kpiValue('Total orders')).toBe('1,234');

    let resolveNext;
    api.fetchSummary.mockReturnValueOnce(new Promise(resolve => { resolveNext = resolve; }));
    session.filters = { marketplace: 'flipkart' };
    view.rerender(<MemoryRouter useTransitions={false} initialEntries={[url]}>{page()}</MemoryRouter>);

    expect(await screen.findByText('Showing data for Flipkart')).toBeTruthy();
    expect(api.fetchSummary).toHaveBeenLastCalledWith(expect.objectContaining({ marketplace: 'flipkart' }));
    expect(screen.queryByRole('group', { name: 'Total orders' })).toBeNull();
    expect(screen.queryByRole('group', { name: 'Return rate' })).toBeNull();
    expect(screen.queryByText('1,234')).toBeNull();
    expect(document.querySelector('[aria-busy="true"]')).toBeTruthy();

    await act(async () => { resolveNext({ ...SUMMARY, totalOrders: 42 }); });
    await waitFor(() => expect(kpiValue('Total orders')).toBe('42'));
  });
});

describe('Test 3a: a filter change never shows the previous selection\'s brand reports', () => {
  it('Brand performance shows its skeleton while the new selection loads, then its rows', async () => {
    api.fetchBrandSales.mockResolvedValueOnce({ combined: [{ brand: 'Youthnic', orders: 3, revenue: 900, myShare: 600, returns: 1, returnRate: 33.3 }], byMarketplace: [] });
    const view = renderAt('/sales', <SalesPage />);
    const brands = screen.getByRole('region', { name: 'Brand performance' });
    expect(await within(brands).findByText('Youthnic')).toBeTruthy();

    let resolveNext;
    api.fetchBrandSales.mockReturnValueOnce(new Promise(resolve => { resolveNext = resolve; }));
    session.filters = { marketplace: 'flipkart' };
    view.rerender(<MemoryRouter useTransitions={false} initialEntries={['/sales']}><SalesPage /></MemoryRouter>);

    await waitFor(() => expect(api.fetchBrandSales).toHaveBeenLastCalledWith(expect.objectContaining({ marketplace: 'flipkart' })));
    expect(within(brands).queryByText('Youthnic')).toBeNull();
    expect(brands.querySelector('.animate-pulse')).toBeTruthy();

    await act(async () => { resolveNext({ combined: [{ brand: 'Ethnic Junction', orders: 5, revenue: 1500, myShare: 900, returns: 0, returnRate: 0 }], byMarketplace: [] }); });
    expect(await within(brands).findByText('Ethnic Junction')).toBeTruthy();
  });

  it('Top products shows its skeleton, not the previous answer or "No product data", while the new selection loads', async () => {
    const view = renderAt('/sales', <SalesPage />);
    const products = screen.getByRole('region', { name: 'Top products' });
    expect(products.querySelector('.animate-pulse')).toBeTruthy();
    expect(within(products).queryByText('No product data')).toBeNull();
    expect(await within(products).findByText('No product data')).toBeTruthy();

    let resolveNext;
    api.fetchTopProducts.mockReturnValueOnce(new Promise(resolve => { resolveNext = resolve; }));
    session.filters = { marketplace: 'flipkart' };
    view.rerender(<MemoryRouter useTransitions={false} initialEntries={['/sales']}><SalesPage /></MemoryRouter>);

    await waitFor(() => expect(api.fetchTopProducts).toHaveBeenLastCalledWith(expect.objectContaining({ marketplace: 'flipkart' }), 10));
    expect(within(products).queryByText('No product data')).toBeNull();
    expect(products.querySelector('.animate-pulse')).toBeTruthy();

    await act(async () => { resolveNext([]); });
    expect(await within(products).findByText('No product data')).toBeTruthy();
  });
});

describe('Test 3b: ReportError blames connectivity only for network and server failures', () => {
  it.each([
    [403, false], [401, false], [404, false], [undefined, false], [0, true], [500, true], [503, true],
  ])('status %s: connectivity hint %s', (status, hint) => {
    render(<ReportError msg="Request failed" status={status} />);
    const alert = screen.getByRole('alert');
    expect(within(alert).getByText('Could not load this report.')).toBeTruthy();
    expect(within(alert).getByText('Request failed')).toBeTruthy();
    expect(/database is reachable/i.test(alert.textContent)).toBe(hint);
  });

  it('shows the server message for a 403 and the hint for a network error on the Dashboard', async () => {
    api.fetchSummary.mockRejectedValueOnce(Object.assign(new Error('Request failed with status code 403'), {
      response: { status: 403, data: { error: 'Insufficient role' } },
    }));
    renderAt('/', <Dashboard />);
    const denied = await screen.findByRole('alert');
    expect(within(denied).getByText('Insufficient role')).toBeTruthy();
    expect(denied.textContent).not.toMatch(/database|connection/i);
    cleanup();

    api.fetchSummary.mockRejectedValueOnce(Object.assign(new Error('Network Error'), { request: {} }));
    renderAt('/', <Dashboard />);
    const offline = await screen.findByRole('alert');
    expect(within(offline).getByText('Network Error')).toBeTruthy();
    expect(offline.textContent).toMatch(/database is reachable/i);
  });
});

describe('Test 4: the removed dashboard-only client calls stay removed', () => {
  it('has no fetchCategoryBreakdown, fetchMarketplaceSummary or fetchPlatformSummary', async () => {
    const client = await vi.importActual('../api/client');
    expect(client).not.toHaveProperty('fetchCategoryBreakdown');
    expect(client).not.toHaveProperty('fetchMarketplaceSummary');
    expect(client).not.toHaveProperty('fetchPlatformSummary');
    expect(typeof client.fetchInsightsMarketplaceSummary).toBe('function');
  });
});
