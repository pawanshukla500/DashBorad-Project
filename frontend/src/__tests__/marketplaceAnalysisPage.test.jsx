// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  fetchMpAnalysisMeta: vi.fn(),
  fetchMpAnalysisOverview: vi.fn(),
  fetchMpAnalysisReports: vi.fn(),
  fetchMpAnalysisReport: vi.fn(),
  fetchMpAnalysisRows: vi.fn(),
  importMpAnalysisReport: vi.fn(),
  deleteMpAnalysisReport: vi.fn(),
  // useFetch's refetch clears the client read cache.
  invalidateApiReadCache: vi.fn(),
}));
const auth = vi.hoisted(() => ({ role: 'operator' }));

vi.mock('../api/client', () => api);
// The real client (exercised at the end with vi.importActual) imports
// Firebase; a signed-out stub keeps those tests offline.
vi.mock('../api/firebase', () => ({ auth: { currentUser: null }, signOut: vi.fn() }));
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { role: auth.role, email: 'u@example.test' } }) }));
// jsdom has no layout, so Recharts would draw nothing. This stand-in shows
// which series the trend chart plots and what each one is called.
vi.mock('recharts', async () => {
  const { createElement: h } = await import('react');
  const Wrap = ({ children }) => h('div', null, children);
  const Series = kind => ({ dataKey, name }) => h('span', { 'data-testid': 'trend-series' }, `${kind}:${dataKey}:${name}`);
  return {
    ResponsiveContainer: Wrap, ComposedChart: Wrap, Bar: Series('bar'), Line: Series('line'),
    CartesianGrid: () => null, XAxis: () => null, YAxis: () => null, Tooltip: () => null,
  };
});

const { default: MarketplaceAnalysisPage } = await import('../pages/MarketplaceAnalysisPage');

const META = {
  reportTypes: [{ key: 'sales', label: 'Sales / orders' }, { key: 'returns', label: 'Returns' }],
  fields: [{ key: 'sku', label: 'SKU', aliases: ['sku'] }, { key: 'revenue', label: 'Revenue', aliases: ['sales'] }],
  thresholds: { returnRateWarning: 0.2, feeRateWarning: 0.3, acosWarning: 0.3, skuReturnRate: 0.35 },
  limits: { maxRows: 100000 },
};

const REPORT = {
  id: 7, marketplace: 'myntra', seller_account: 'default', report_type: 'sales', title: 'March sales',
  source_filename: 'march.csv', row_count: 3, uploaded_by: 'ops@example.test', uploaded_at: '2026-03-31T10:00:00Z',
  headers: ['SKU', 'Sales', 'Qty', 'Returned'], mapping: { sku: 'SKU', revenue: 'Sales', quantity: 'Qty', returns_qty: 'Returned' },
  summary: {
    periodStart: '2026-03-01', periodEnd: '2026-03-30', granularity: 'day',
    totals: { revenue: 150000, quantity: 300, returnsQty: 90, skus: 2 },
    ratios: { returnRate: 0.3 },
    trend: [], topSkus: [{ sku: 'KURTA-L', product: 'Kurta', revenue: 90000, quantity: 100, returns: 45, share: 0.6, returnRate: 0.45 }],
    categories: [], returnReasons: [{ reason: 'Size too small', count: 40 }], states: [],
  },
  insights: [{ id: 'return-rate', severity: 'critical', title: 'Return rate is 30.0%', detail: '90 of 300 units came back.', recommendation: 'Fix the size chart.', actions: [] }],
  action_plan: { now: [{ step: 'Review KURTA-L size chart', severity: 'critical', source: 'return-rate' }], week: [], month: [] },
};

const EMPTY_OVERVIEW = { marketplaces: [], insights: [], actionPlan: { now: [], week: [], month: [] }, reportCount: 0, availableMarketplaces: [] };

function listItem(n, extra = {}) {
  return {
    id: n, title: `Report ${n}`, marketplace: 'myntra', report_type: 'sales', row_count: 3,
    period_start: '2026-03-01', period_end: '2026-03-31', uploaded_at: '2026-03-31T10:00:00Z',
    critical_count: 0, warning_count: 0, ...extra,
  };
}

// Renders the router's current query string so tests can read the URL.
function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location-search">{location.search}</output>;
}

function currentSearch() {
  return new URLSearchParams(screen.getByTestId('location-search').textContent);
}

function renderAt(path = '/marketplace-analysis') {
  return render(
    <MemoryRouter useTransitions={false} initialEntries={[path]}>
      <MarketplaceAnalysisPage />
      <LocationProbe />
    </MemoryRouter>,
  );
}

function trendSeries() {
  return screen.queryAllByTestId('trend-series').map(node => node.textContent);
}

function sectionOf(headingName) {
  return within(screen.getByRole('heading', { name: headingName }).closest('section'));
}

beforeEach(() => {
  // KPI values count up over ~560 ms unless reduced motion is preferred; jsdom
  // has no matchMedia, so ask for reduced motion and assert final values.
  window.matchMedia = query => ({
    matches: String(query).includes('prefers-reduced-motion'),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent() { return false; },
  });
  auth.role = 'operator';
  api.fetchMpAnalysisMeta.mockResolvedValue(META);
  api.fetchMpAnalysisReports.mockResolvedValue({ reports: [], total: 0 });
  api.fetchMpAnalysisOverview.mockResolvedValue(EMPTY_OVERVIEW);
  api.fetchMpAnalysisReport.mockResolvedValue(REPORT);
  api.fetchMpAnalysisRows.mockResolvedValue({ rows: [{ row_no: 1, data: { SKU: 'KURTA-L', Sales: '899', Qty: '1', Returned: '0' } }], total: 1 });
  try { window.localStorage.clear(); } catch { /* jsdom storage */ }
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('MarketplaceAnalysisPage', () => {
  it('shows the empty library with an import call to action for operators', async () => {
    renderAt();
    expect(await screen.findByText('Build your report library')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Import the first report' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Import report/ }));
    expect(await screen.findByText('Import a marketplace report')).toBeTruthy();
  });

  it('hides import for viewers', async () => {
    auth.role = 'viewer';
    renderAt();
    expect(await screen.findByText(/Ask an operator or admin/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Import report/ })).toBeNull();
  });

  it('renders a stored report with KPIs, insights, the action plan and stored rows', async () => {
    renderAt('/marketplace-analysis?report=7');
    expect(await screen.findByRole('heading', { name: 'March sales' })).toBeTruthy();
    expect(screen.getByText('Return rate is 30.0%')).toBeTruthy();
    expect(screen.getByText('Review KURTA-L size chart')).toBeTruthy();
    expect(screen.getByText('Size too small')).toBeTruthy();
    expect(api.fetchMpAnalysisReport).toHaveBeenCalledWith(7);
    await waitFor(() => expect(api.fetchMpAnalysisRows).toHaveBeenCalledWith(7, expect.objectContaining({ page: 1 })));
    expect(await screen.findAllByText('KURTA-L')).not.toHaveLength(0);
    // Only admins can delete.
    expect(screen.queryByRole('button', { name: 'Delete report' })).toBeNull();
  });

  it('remembers ticked actions per report in this browser', async () => {
    renderAt('/marketplace-analysis?report=7');
    const box = await screen.findByRole('checkbox', { name: /Review KURTA-L size chart/ });
    fireEvent.click(box);
    expect(box.checked).toBe(true);
    expect(JSON.parse(window.localStorage.getItem('mpa-actions-7'))).toEqual({ 'now:Review KURTA-L size chart': true });
  });

  it('searches the library from the URL query', async () => {
    renderAt('/marketplace-analysis?q=KURTA-L');
    await waitFor(() => expect(api.fetchMpAnalysisReports).toHaveBeenCalledWith(expect.objectContaining({ q: 'KURTA-L', page: 1 })));
    expect(await screen.findByText('No stored report matches "KURTA-L".')).toBeTruthy();
  });

  // The server only searches inside rows for 3+ letters or digits in a row.
  it('says only titles, notes and file names were searched when the server skipped row search', async () => {
    api.fetchMpAnalysisReports.mockResolvedValue({ reports: [], total: 0, rowSearch: false });
    renderAt('/marketplace-analysis?q=KR-01-M');
    expect(await screen.findByText(/Searched titles, notes and file names only/)).toBeTruthy();
    expect(screen.getByText(/enter at least 3 letters or digits in a row/)).toBeTruthy();
    expect(screen.getByText('No report title, note or file name matches "KR-01-M".')).toBeTruthy();
    expect(screen.queryByText('No stored report matches "KR-01-M".')).toBeNull();
  });

  it('keeps the titles-only note beside results found by title', async () => {
    api.fetchMpAnalysisReports.mockResolvedValue({ reports: [listItem(3, { title: 'XL kurtas' })], total: 1, rowSearch: false });
    renderAt('/marketplace-analysis?q=XL');
    expect(await screen.findByRole('button', { name: /^XL kurtas/ })).toBeTruthy();
    expect(screen.getByText(/Searched titles, notes and file names only/)).toBeTruthy();
  });

  it('shows no titles-only note when the rows were searched', async () => {
    api.fetchMpAnalysisReports.mockResolvedValue({ reports: [], total: 0, rowSearch: true });
    renderAt('/marketplace-analysis?q=KURTA-L');
    expect(await screen.findByText('No stored report matches "KURTA-L".')).toBeTruthy();
    expect(screen.queryByText(/Searched titles, notes and file names only/)).toBeNull();
  });

  it('filters the library by period from the URL', async () => {
    renderAt('/marketplace-analysis?from=2026-03-01&to=2026-03-31');
    await waitFor(() => expect(api.fetchMpAnalysisReports).toHaveBeenCalledWith(expect.objectContaining({ from: '2026-03-01', to: '2026-03-31' })));
    expect(screen.getByRole('button', { name: 'Clear period' })).toBeTruthy();
  });

  it('never labels the previous rows or total as matching a new row search while it loads or after it fails', async () => {
    let answer;
    api.fetchMpAnalysisRows
      .mockResolvedValueOnce({ rows: [{ row_no: 1, data: { SKU: 'ROW-OLD' } }], total: 12 })
      .mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }))
      .mockRejectedValueOnce(new Error('rows unavailable'));
    renderAt('/marketplace-analysis?report=7');
    expect(await screen.findByText('ROW-OLD')).toBeTruthy();
    expect(screen.getByText(/12 rows · 4 columns/)).toBeTruthy();

    const search = screen.getByLabelText('Search rows in this report');
    const find = within(search.closest('form')).getByRole('button', { name: 'Find' });
    fireEvent.change(search, { target: { value: 'KURTA' } });
    fireEvent.click(find);
    await waitFor(() => expect(api.fetchMpAnalysisRows).toHaveBeenLastCalledWith(7, expect.objectContaining({ q: 'KURTA' })));
    expect(screen.queryByText(/matching "KURTA"/)).toBeNull();
    expect(screen.queryByText('ROW-OLD')).toBeNull();

    await act(async () => { answer({ rows: [{ row_no: 3, data: { SKU: 'ROW-NEW' } }], total: 1 }); });
    expect(await screen.findByText(/1 rows matching "KURTA"/)).toBeTruthy();
    expect(screen.getByText('ROW-NEW')).toBeTruthy();

    fireEvent.change(search, { target: { value: 'SAREE' } });
    fireEvent.click(find);
    expect(await screen.findByText('rows unavailable')).toBeTruthy();
    expect(screen.queryByText('ROW-NEW')).toBeNull();
    expect(screen.queryByText(/rows matching/)).toBeNull();
    expect(screen.queryByText('No rows found.')).toBeNull();
  });

  it('shows every stored column in the row viewer', async () => {
    const headers = Array.from({ length: 55 }, (_, i) => `Col ${i + 1}`);
    api.fetchMpAnalysisReport.mockResolvedValue({ ...REPORT, headers });
    renderAt('/marketplace-analysis?report=7');
    expect(await screen.findByRole('columnheader', { name: 'Col 55' })).toBeTruthy();
    expect(screen.getByText(/55 columns/)).toBeTruthy();
  });

  it('refreshes the library after a successful import', async () => {
    api.importMpAnalysisReport.mockResolvedValue({ id: 7, rows: 3, insights: 1 });
    const { container } = renderAt();
    await waitFor(() => expect(api.fetchMpAnalysisReports).toHaveBeenCalledTimes(1));
    fireEvent.click(await screen.findByRole('button', { name: /Import report/ }));
    fireEvent.change(container.querySelector('input[type="file"]'), { target: { files: [new File(['SKU\nA'], 'a.csv', { type: 'text/csv' })] } });
    fireEvent.click(screen.getByRole('button', { name: 'Import and analyse' }));
    expect(await screen.findByText(/Imported 3 rows/)).toBeTruthy();
    await waitFor(() => expect(api.fetchMpAnalysisReports).toHaveBeenCalledTimes(2));
  });

  it('offers to open the existing report when an import is a duplicate', async () => {
    api.importMpAnalysisReport.mockRejectedValue({ response: { status: 409, data: { error: 'This file was already imported.', reportId: 7 } } });
    const { container } = renderAt();
    fireEvent.click(await screen.findByRole('button', { name: /Import report/ }));
    const input = container.querySelector('input[type="file"]');
    fireEvent.change(input, { target: { files: [new File(['SKU\nA'], 'a.csv', { type: 'text/csv' })] } });
    fireEvent.click(screen.getByRole('button', { name: 'Import and analyse' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Open the existing report' }));
    expect(await screen.findByRole('heading', { name: 'March sales' })).toBeTruthy();
  });
});

describe('report id from the URL', () => {
  // A crafted link (..%2F.. decodes to ../..) must never reach an API path:
  // the GET would hit another endpoint and offer "Delete report" for it.
  it.each([
    ['..%2F..%2Fupload%2Fsku-master%3Fmarketplace%3Dall'],
    ['7abc'],
    ['0'],
    ['-3'],
    ['1e3'],
    ['007'],
    ['99999999999999999999'],
  ])('ignores ?report=%s', async raw => {
    renderAt(`/marketplace-analysis?report=${raw}`);
    expect(await screen.findByText('Build your report library')).toBeTruthy();
    expect(api.fetchMpAnalysisReport).not.toHaveBeenCalled();
    expect(api.fetchMpAnalysisRows).not.toHaveBeenCalled();
  });

  it('deletes by the id the server returned for the report on screen', async () => {
    auth.role = 'admin';
    api.deleteMpAnalysisReport.mockResolvedValue({ deleted: true });
    renderAt('/marketplace-analysis?report=7');
    fireEvent.click(await screen.findByRole('button', { name: 'Delete report' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(api.deleteMpAnalysisReport).toHaveBeenCalledWith(7));
    expect(await screen.findByText('Report deleted.')).toBeTruthy();
    expect(currentSearch().has('report')).toBe(false);
  });

  it('shows a failed delete inside the open confirmation dialog', async () => {
    auth.role = 'admin';
    api.deleteMpAnalysisReport.mockRejectedValue({ response: { status: 404, data: { error: 'Report not found' } } });
    renderAt('/marketplace-analysis?report=7');
    fireEvent.click(await screen.findByRole('button', { name: 'Delete report' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    const dialog = screen.getByRole('dialog');
    expect((await within(dialog).findByRole('alert')).textContent).toBe('Could not delete the report: Report not found');
    // The report stays on screen and the error is not shown again on a new attempt.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Delete report' }));
    expect(within(await screen.findByRole('dialog')).queryByRole('alert')).toBeNull();
    expect(currentSearch().get('report')).toBe('7');
  });
});

describe('period filter', () => {
  it('clears both ends of the period in one step and keeps other filters', async () => {
    renderAt('/marketplace-analysis?from=2026-01-01&to=2026-03-31&q=KURTA');
    fireEvent.click(await screen.findByRole('button', { name: 'Clear period' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Clear period' })).toBeNull());
    const params = currentSearch();
    expect(params.get('from')).toBeNull();
    expect(params.get('to')).toBeNull();
    expect(params.get('q')).toBe('KURTA');
    await waitFor(() => expect(api.fetchMpAnalysisReports).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'KURTA', from: undefined, to: undefined })));
  });
});

describe('honest counts (no quantity column means no units)', () => {
  it('shows Units, the per-SKU Units column and Units-based returns when the file has a quantity column', async () => {
    renderAt('/marketplace-analysis?report=7');
    await screen.findByRole('heading', { name: 'March sales' });
    expect(screen.getByRole('group', { name: 'Units' })).toBeTruthy();
    expect(screen.getByText('90 units returned')).toBeTruthy();
    const topSkus = sectionOf('Top SKUs');
    expect(topSkus.getByRole('columnheader', { name: 'Units' })).toBeTruthy();
    expect(topSkus.getByRole('columnheader', { name: 'Return %' })).toBeTruthy();
  });

  it('hides every units figure for a sales file without a quantity column', async () => {
    api.fetchMpAnalysisReport.mockResolvedValue({
      ...REPORT,
      headers: ['SKU', 'Sales'],
      mapping: { sku: 'SKU', revenue: 'Sales' },
      summary: {
        ...REPORT.summary,
        // A summary stored before the engine stopped counting one unit per row.
        totals: { revenue: 150000, quantity: 3, returnsQty: 0, skus: 2 },
        ratios: { returnRate: null },
        topSkus: [{ sku: 'KURTA-L', product: 'Kurta', revenue: 90000, quantity: 2, returns: 0, share: 0.6, returnRate: 0 }],
        categories: [{ category: 'Kurtas', revenue: 90000, quantity: 2, returns: 0 }],
      },
    });
    renderAt('/marketplace-analysis?report=7');
    await screen.findByRole('heading', { name: 'March sales' });
    expect(screen.queryByRole('group', { name: 'Units' })).toBeNull();
    expect(screen.queryByText('Units')).toBeNull();
    const topSkus = sectionOf('Top SKUs');
    expect(topSkus.queryByRole('columnheader', { name: 'Units' })).toBeNull();
    expect(topSkus.getByRole('columnheader', { name: 'Revenue' })).toBeTruthy();
    expect(topSkus.getByRole('columnheader', { name: 'Share' })).toBeTruthy();
    expect(sectionOf('Categories').getByText('₹90.0K')).toBeTruthy();
    expect(sectionOf('Recognised columns').getByText('Revenue')).toBeTruthy();
  });

  it('charts settlement, not row counts labelled Units, for a settlement file', async () => {
    api.fetchMpAnalysisReport.mockResolvedValue({
      ...REPORT,
      id: 8, report_type: 'settlement', title: 'March settlement', row_count: 5000,
      headers: ['Settlement Date', 'Order ID', 'Settlement Amount', 'Commission'],
      mapping: { date: 'Settlement Date', order_id: 'Order ID', settlement: 'Settlement Amount', fees: 'Commission' },
      summary: {
        periodStart: '2026-03-01', periodEnd: '2026-03-03', granularity: 'day', rows: 5000,
        // Stored before the engine fix: 5,000 rows became "5,000 units".
        totals: { revenue: 0, quantity: 5000, orders: 4800, returnsQty: 0, settlement: 2500000, fees: 300000, skus: 0 },
        ratios: { returnRate: null, feeRate: null, realisation: null },
        trend: [
          { period: '2026-03-01', revenue: 0, quantity: 1700, returns: 0, settlement: 850000, adSpend: 0 },
          { period: '2026-03-02', revenue: 0, quantity: 1600, returns: 0, settlement: 800000, adSpend: 0 },
          { period: '2026-03-03', revenue: 0, quantity: 1700, returns: 0, settlement: 850000, adSpend: 0 },
        ],
        topSkus: [], categories: [], returnReasons: [], states: [],
      },
      insights: [], action_plan: { now: [], week: [], month: [] },
    });
    renderAt('/marketplace-analysis?report=8');
    await screen.findByRole('heading', { name: 'March settlement' });
    expect(screen.queryByRole('group', { name: 'Units' })).toBeNull();
    expect(trendSeries()).toEqual(['bar:settlement:Settlement']);
  });

  it('labels a returns file without a quantity column by return lines', async () => {
    api.fetchMpAnalysisReport.mockResolvedValue({
      ...REPORT,
      id: 9, report_type: 'returns', title: 'March returns', row_count: 40,
      headers: ['SKU', 'Return Reason', 'Return Date'],
      mapping: { sku: 'SKU', return_reason: 'Return Reason', date: 'Return Date' },
      summary: {
        ...REPORT.summary, rows: 40,
        totals: { revenue: 0, quantity: 0, returnsQty: 40, skus: 2 },
        ratios: { returnRate: null },
        trend: [
          { period: '2026-03-01', revenue: 0, quantity: 0, returns: 25, settlement: 0, adSpend: 0 },
          { period: '2026-03-02', revenue: 0, quantity: 0, returns: 15, settlement: 0, adSpend: 0 },
        ],
        topSkus: [{ sku: 'KURTA-L', product: 'Kurta', revenue: 0, quantity: 0, returns: 30, share: null, returnRate: null }],
      },
    });
    renderAt('/marketplace-analysis?report=9');
    await screen.findByRole('heading', { name: 'March returns' });
    expect(screen.getByRole('group', { name: 'Return lines' })).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'Returned units' })).toBeNull();
    expect(trendSeries()).toEqual(['line:returns:Return lines']);
    const topSkus = sectionOf('Top SKUs');
    expect(topSkus.getByRole('columnheader', { name: 'Return lines' })).toBeTruthy();
    expect(topSkus.queryByRole('columnheader', { name: 'Units' })).toBeNull();
  });
});

// An order export with one row per item: SKU, sales, order status, no Qty.
const STATUS_ONLY = {
  headers: ['SKU', 'Sales', 'Order Status', 'Order Date'],
  mapping: { sku: 'SKU', revenue: 'Sales', status: 'Order Status', date: 'Order Date' },
};
const STATUS_TREND = [
  { period: '2026-04-01', revenue: 80000, quantity: null, returns: 30, settlement: 0, adSpend: 0 },
  { period: '2026-04-02', revenue: 70000, quantity: null, returns: 20, settlement: 0, adSpend: 0 },
];

function reportWith({ summary, ...rest }) {
  return { ...REPORT, ...rest, summary: { ...REPORT.summary, ...summary } };
}

describe('what returns counts measure (summary.basis)', () => {
  it('shows line-based returns, the return-lines trend and per-SKU Return % for a status file without quantity', async () => {
    api.fetchMpAnalysisReport.mockResolvedValue(reportWith({
      ...STATUS_ONLY, row_count: 200,
      summary: {
        rows: 200, mappedFields: ['sku', 'revenue', 'status', 'date'],
        basis: { units: null, returns: 'status', returnUnit: 'line' },
        totals: { revenue: 150000, quantity: null, returnsQty: 50, returnBase: 190, cancelledQty: 10, skus: 2 },
        ratios: { returnRate: 0.2632 },
        trend: STATUS_TREND,
        topSkus: [{ sku: 'KURTA-L', product: 'Kurta', revenue: 90000, quantity: null, returns: 45, cancelled: 2, share: 0.6, returnRate: 0.45 }],
      },
    }));
    renderAt('/marketplace-analysis?report=7');
    await screen.findByRole('heading', { name: 'March sales' });
    const rate = screen.getByRole('group', { name: 'Return rate' });
    expect(within(rate).getByText('26.3%')).toBeTruthy();
    expect(within(rate).getByText('50 order lines returned')).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'Units' })).toBeNull();
    expect(trendSeries()).toEqual(['bar:revenue:Revenue', 'line:returns:Return lines']);
    const topSkus = sectionOf('Top SKUs');
    expect(topSkus.getByRole('columnheader', { name: 'Return lines' })).toBeTruthy();
    expect(topSkus.getByRole('columnheader', { name: 'Return %' })).toBeTruthy();
    expect(topSkus.getByText('45.0%')).toBeTruthy();
    expect(topSkus.queryByRole('columnheader', { name: 'Units' })).toBeNull();
  });

  it('takes the engine basis over the mapping: a status column with no return status has no returns count', async () => {
    api.fetchMpAnalysisReport.mockResolvedValue(reportWith({
      headers: ['SKU', 'Sales', 'Qty', 'Order Status'],
      mapping: { sku: 'SKU', revenue: 'Sales', quantity: 'Qty', status: 'Order Status' },
      summary: {
        mappedFields: ['sku', 'revenue', 'quantity', 'status'],
        basis: { units: 'quantity', returns: null, returnUnit: null },
        totals: { revenue: 150000, quantity: 300, returnsQty: null, returnBase: null, cancelledQty: 0, skus: 2 },
        ratios: { returnRate: null },
        trend: STATUS_TREND.map(p => ({ ...p, quantity: 150, returns: null })),
        topSkus: [{ sku: 'KURTA-L', product: 'Kurta', revenue: 90000, quantity: 100, returns: 0, cancelled: 0, share: 0.6, returnRate: null }],
      },
    }));
    renderAt('/marketplace-analysis?report=7');
    await screen.findByRole('heading', { name: 'March sales' });
    expect(screen.getByRole('group', { name: 'Units' })).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'Return rate' })).toBeNull();
    expect(trendSeries()).toEqual(['bar:revenue:Revenue']);
    const topSkus = sectionOf('Top SKUs');
    expect(topSkus.getByRole('columnheader', { name: 'Units' })).toBeTruthy();
    expect(topSkus.queryByRole('columnheader', { name: 'Returns' })).toBeNull();
    expect(topSkus.queryByRole('columnheader', { name: 'Return %' })).toBeNull();
  });

  it('labels a returns file by returned units when the engine counted a returned-units column', async () => {
    api.fetchMpAnalysisReport.mockResolvedValue(reportWith({
      report_type: 'returns', title: 'March returns',
      headers: ['SKU', 'Returned Units'], mapping: { sku: 'SKU', returns_qty: 'Returned Units' },
      summary: {
        basis: { units: null, returns: 'returns_qty', returnUnit: 'unit' },
        totals: { revenue: 0, quantity: null, returnsQty: 64, skus: 2 },
        ratios: { returnRate: null },
        topSkus: [{ sku: 'KURTA-L', product: 'Kurta', revenue: 0, quantity: null, returns: 40, share: 0, returnRate: null }],
      },
    }));
    renderAt('/marketplace-analysis?report=7');
    await screen.findByRole('heading', { name: 'March returns' });
    expect(within(screen.getByRole('group', { name: 'Returned units' })).getByText('64')).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'Return lines' })).toBeNull();
  });

  it('calls the money column of a returns report "Returned value", never "Revenue"', async () => {
    api.fetchMpAnalysisReport.mockResolvedValue(reportWith({
      report_type: 'returns', title: 'April returns',
      headers: ['SKU', 'Returned Units', 'Item Price'], mapping: { sku: 'SKU', returns_qty: 'Returned Units', revenue: 'Item Price' },
      summary: {
        basis: { units: null, returns: 'returns_qty', returnUnit: 'unit' },
        totals: { revenue: 25000, quantity: null, returnsQty: 30, skus: 1 },
        ratios: { returnRate: null },
        topSkus: [{ sku: 'KURTA-L', product: 'Kurta', revenue: 25000, quantity: null, returns: 30, share: 1, returnRate: null }],
        categories: [{ category: 'Kurtas', revenue: 25000, quantity: null, returns: 30, share: 1 }],
      },
    }));
    renderAt('/marketplace-analysis?report=7');
    await screen.findByRole('heading', { name: 'April returns' });
    expect(screen.getByRole('group', { name: 'Returned value' })).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'Revenue' })).toBeNull();
    const topSkus = sectionOf('Top SKUs');
    expect(topSkus.getByRole('columnheader', { name: 'Returned value' })).toBeTruthy();
    expect(topSkus.getByRole('columnheader', { name: 'Value share' })).toBeTruthy();
    expect(topSkus.queryByRole('columnheader', { name: 'Share' })).toBeNull();
    expect(sectionOf('Categories').getByText('₹25.0K returned')).toBeTruthy();
    expect(sectionOf('Recognised columns').getByText('Returned value')).toBeTruthy();
    // Nowhere on the report is the money column called revenue.
    expect(screen.queryByText('Revenue')).toBeNull();
  });

  // Summaries stored before `basis` existed are read the way that engine counted.
  describe('summaries stored before basis', () => {
    it('counts order lines for a status file without quantity (one per row)', async () => {
      api.fetchMpAnalysisReport.mockResolvedValue(reportWith({
        ...STATUS_ONLY,
        summary: {
          totals: { revenue: 150000, quantity: 200, returnsQty: 50, skus: 2 },
          ratios: { returnRate: 0.25 },
          trend: STATUS_TREND,
          topSkus: [{ sku: 'KURTA-L', product: 'Kurta', revenue: 90000, quantity: 100, returns: 45, share: 0.6, returnRate: 0.45 }],
        },
      }));
      renderAt('/marketplace-analysis?report=7');
      await screen.findByRole('heading', { name: 'March sales' });
      expect(within(screen.getByRole('group', { name: 'Return rate' })).getByText('50 order lines returned')).toBeTruthy();
      expect(screen.queryByRole('group', { name: 'Units' })).toBeNull();
      const topSkus = sectionOf('Top SKUs');
      expect(topSkus.getByRole('columnheader', { name: 'Return lines' })).toBeTruthy();
      expect(topSkus.getByRole('columnheader', { name: 'Return %' })).toBeTruthy();
    });

    it.each([
      // returnRate held refunds over revenue: a value ratio, not a return rate.
      ['a refund column only', { sku: 'SKU', revenue: 'Sales', refund: 'Refund' }, 0],
      // Returned units over the row count (no quantity column) is not a rate.
      ['a returned-units column without quantity', { sku: 'SKU', revenue: 'Sales', returns_qty: 'Returned' }, 90],
      // A status column whose rows had no return status counted nothing.
      ['a status column with no returns', { sku: 'SKU', revenue: 'Sales', status: 'Order Status' }, 0],
    ])('shows no Return rate for %s', async (_label, mapping, returnsQty) => {
      api.fetchMpAnalysisReport.mockResolvedValue(reportWith({
        headers: Object.values(mapping), mapping,
        summary: {
          totals: { revenue: 150000, quantity: 300, returnsQty, skus: 2 },
          ratios: { returnRate: 0.3 },
          topSkus: [{ sku: 'KURTA-L', product: 'Kurta', revenue: 90000, quantity: 100, returns: 45, share: 0.6, returnRate: 0.45 }],
        },
      }));
      renderAt('/marketplace-analysis?report=7');
      await screen.findByRole('heading', { name: 'March sales' });
      expect(screen.queryByRole('group', { name: 'Return rate' })).toBeNull();
      expect(sectionOf('Top SKUs').queryByRole('columnheader', { name: 'Return %' })).toBeNull();
    });

    it('labels a returns file with a returned-units column but no quantity by return lines (rows were counted)', async () => {
      api.fetchMpAnalysisReport.mockResolvedValue(reportWith({
        report_type: 'returns', title: 'March returns', row_count: 40,
        headers: ['SKU', 'Returned Units'], mapping: { sku: 'SKU', returns_qty: 'Returned Units' },
        summary: {
          rows: 40,
          totals: { revenue: 0, quantity: 0, returnsQty: 40, skus: 2 },
          ratios: { returnRate: null },
          topSkus: [{ sku: 'KURTA-L', product: 'Kurta', revenue: 0, quantity: 0, returns: 30, share: null, returnRate: null }],
        },
      }));
      renderAt('/marketplace-analysis?report=7');
      await screen.findByRole('heading', { name: 'March returns' });
      expect(screen.getByRole('group', { name: 'Return lines' })).toBeTruthy();
      expect(screen.queryByRole('group', { name: 'Returned units' })).toBeNull();
    });
  });
});

describe('library paging and empty states', () => {
  it('moves back to the last page when a delete empties the current one', async () => {
    auth.role = 'admin';
    const library = { reports: Array.from({ length: 16 }, (_, i) => listItem(i + 1)) };
    api.fetchMpAnalysisReports.mockImplementation(async ({ page = 1 }) => ({
      reports: library.reports.slice((page - 1) * 15, page * 15), total: library.reports.length,
    }));
    api.fetchMpAnalysisReport.mockImplementation(async id => ({ ...REPORT, id, title: `Report ${id}` }));
    api.deleteMpAnalysisReport.mockImplementation(async id => {
      library.reports = library.reports.filter(r => r.id !== id);
      return { deleted: true };
    });
    renderAt();
    fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
    fireEvent.click(await screen.findByRole('button', { name: /^Report 16/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete report' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(api.deleteMpAnalysisReport).toHaveBeenCalledWith(16));
    await waitFor(() => expect(api.fetchMpAnalysisReports).toHaveBeenLastCalledWith(expect.objectContaining({ page: 1 })));
    expect(await screen.findByRole('button', { name: /^Report 15/ })).toBeTruthy();
    expect(screen.queryByText('No reports imported yet.')).toBeNull();
  });

  it('says no reports match when filters are active, shows the active filters, and clears them', async () => {
    const FULL_OVERVIEW = {
      ...EMPTY_OVERVIEW,
      reportCount: 1,
      availableMarketplaces: [{ marketplace: 'myntra', reports: 1 }],
      marketplaces: [{ marketplace: 'myntra', reports: 1, revenue: 150000, returnRate: 0.3, feeRate: null, acos: null, criticalInsights: 1, latestUpload: '2026-03-31T10:00:00Z' }],
    };
    api.fetchMpAnalysisOverview.mockImplementation(async mp => (mp ? EMPTY_OVERVIEW : FULL_OVERVIEW));
    api.fetchMpAnalysisReports.mockImplementation(async params => (
      params.marketplace || params.type ? { reports: [], total: 0 } : { reports: [listItem(7, { title: 'March sales' })], total: 1 }
    ));
    renderAt('/marketplace-analysis?mp=nykaa&type=ads');
    // Both the library and the overview say the filters, not the library, are empty.
    expect(await screen.findAllByText('No reports match these filters.')).toHaveLength(2);
    expect(screen.queryByText('Build your report library')).toBeNull();
    expect(screen.queryByText('No reports imported yet.')).toBeNull();
    // Filters that have no option in the loaded lists still show as selected.
    expect(screen.getByRole('combobox', { name: 'Filter by marketplace' }).value).toBe('nykaa');
    expect(screen.getByRole('combobox', { name: 'Filter by report type' }).value).toBe('ads');

    fireEvent.click(screen.getAllByRole('button', { name: 'Clear filters' })[0]);
    expect(await screen.findByRole('heading', { name: 'Marketplace comparison' })).toBeTruthy();
    expect(await screen.findByRole('button', { name: /^March sales/ })).toBeTruthy();
    expect(currentSearch().toString()).toBe('');
    expect(screen.getByRole('combobox', { name: 'Filter by marketplace' }).value).toBe('');
  });
});

describe('import completion', () => {
  it('keeps search and filter changes the user made while the import was running', async () => {
    let finishImport;
    api.importMpAnalysisReport.mockReturnValue(new Promise(resolve => { finishImport = resolve; }));
    api.fetchMpAnalysisOverview.mockResolvedValue({ ...EMPTY_OVERVIEW, availableMarketplaces: [{ marketplace: 'amazon', reports: 2 }] });
    const { container } = renderAt();
    fireEvent.click(await screen.findByRole('button', { name: /Import report/ }));
    fireEvent.change(container.querySelector('input[type="file"]'), { target: { files: [new File(['SKU\nA'], 'a.csv', { type: 'text/csv' })] } });
    fireEvent.click(screen.getByRole('button', { name: 'Import and analyse' }));
    expect(await screen.findByText('Importing and analysing…')).toBeTruthy();

    // While the import runs, search the library and filter it.
    fireEvent.change(screen.getByLabelText('Search stored reports'), { target: { value: 'KURTA' } });
    fireEvent.submit(screen.getByRole('search'));
    await waitFor(() => expect(currentSearch().get('q')).toBe('KURTA'));
    fireEvent.change(await screen.findByRole('combobox', { name: 'Filter by marketplace' }), { target: { value: 'amazon' } });
    await waitFor(() => expect(currentSearch().get('mp')).toBe('amazon'));

    await act(async () => { finishImport({ id: 7, rows: 3, insights: 1 }); });
    expect(await screen.findByRole('heading', { name: 'March sales' })).toBeTruthy();
    const params = currentSearch();
    expect(params.get('report')).toBe('7');
    expect(params.get('q')).toBe('KURTA');
    expect(params.get('mp')).toBe('amazon');
  });

  it('ignores an import that finishes after its form was closed, and says it may still finish', async () => {
    let finishImport;
    api.importMpAnalysisReport.mockReturnValue(new Promise(resolve => { finishImport = resolve; }));
    const { container } = renderAt();
    await waitFor(() => expect(api.fetchMpAnalysisReports).toHaveBeenCalledTimes(1));
    fireEvent.click(await screen.findByRole('button', { name: /Import report/ }));
    fireEvent.change(container.querySelector('input[type="file"]'), { target: { files: [new File(['SKU\nA'], 'a.csv', { type: 'text/csv' })] } });
    fireEvent.click(screen.getByRole('button', { name: 'Import and analyse' }));
    expect(await screen.findByText('Importing and analysing…')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText('Import a marketplace report')).toBeNull();
    expect(screen.getByText(/The import may still finish on the server/)).toBeTruthy();

    // A fresh form, half filled in, when the first upload completes.
    fireEvent.click(screen.getByRole('button', { name: /Import report/ }));
    fireEvent.change(screen.getByRole('textbox', { name: /Title/ }), { target: { value: 'April sales' } });
    await act(async () => { finishImport({ id: 7, rows: 3, insights: 1 }); });

    expect(screen.getByText('Import a marketplace report')).toBeTruthy();
    expect(screen.getByRole('textbox', { name: /Title/ }).value).toBe('April sales');
    expect(currentSearch().has('report')).toBe(false);
    expect(screen.queryByText(/Imported 3 rows/)).toBeNull();
    expect(api.fetchMpAnalysisReport).not.toHaveBeenCalled();
    // The stored report still shows up in the library.
    await waitFor(() => expect(api.fetchMpAnalysisReports).toHaveBeenCalledTimes(2));
  });
});

describe('Marketplace Analysis API helpers', () => {
  const requests = [];
  let client;

  beforeAll(async () => {
    const { default: axios } = await import('axios');
    // Capture requests instead of sending them. Set before the real client
    // module is first loaded so its axios instance inherits this adapter.
    axios.defaults.adapter = async config => {
      requests.push({ method: config.method, url: config.url });
      return { data: { ok: true }, status: 200, statusText: 'OK', headers: {}, config };
    };
    client = await vi.importActual('../api/client');
  });

  beforeEach(() => { requests.length = 0; });

  it('refuses report ids that are not positive integers, before any request', async () => {
    const bad = ['../../upload/sku-master?marketplace=all', '..', '7abc', '0', '007', '', -1, 0, 1.5, Number.NaN, null, undefined, { id: 7 }];
    for (const id of bad) {
      await expect(client.fetchMpAnalysisReport(id)).rejects.toThrow('Invalid report id.');
      await expect(client.fetchMpAnalysisRows(id, { page: 1 })).rejects.toThrow('Invalid report id.');
      await expect(client.deleteMpAnalysisReport(id)).rejects.toThrow('Invalid report id.');
    }
    expect(requests).toEqual([]);
  });

  it('builds each report path from the canonical id', async () => {
    await client.fetchMpAnalysisReport(7);
    await client.fetchMpAnalysisRows('7', { page: 2 });
    await client.deleteMpAnalysisReport(7);
    expect(requests).toEqual([
      { method: 'get', url: '/mp-analysis/reports/7' },
      { method: 'get', url: '/mp-analysis/reports/7/rows' },
      { method: 'delete', url: '/mp-analysis/reports/7' },
    ]);
  });
});
