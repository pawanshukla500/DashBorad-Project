// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { role: auth.role, email: 'u@example.test' } }) }));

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
  headers: ['SKU', 'Sales', 'Units'], mapping: { sku: 'SKU', revenue: 'Sales' },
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

function renderAt(path = '/marketplace-analysis') {
  return render(<MemoryRouter initialEntries={[path]}><MarketplaceAnalysisPage /></MemoryRouter>);
}

beforeEach(() => {
  auth.role = 'operator';
  api.fetchMpAnalysisMeta.mockResolvedValue(META);
  api.fetchMpAnalysisReports.mockResolvedValue({ reports: [], total: 0 });
  api.fetchMpAnalysisOverview.mockResolvedValue({ marketplaces: [], insights: [], actionPlan: { now: [], week: [], month: [] }, reportCount: 0, availableMarketplaces: [] });
  api.fetchMpAnalysisReport.mockResolvedValue(REPORT);
  api.fetchMpAnalysisRows.mockResolvedValue({ rows: [{ row_no: 1, data: { SKU: 'KURTA-L', Sales: '899', Units: '1' } }], total: 1 });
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

  it('filters the library by period from the URL', async () => {
    renderAt('/marketplace-analysis?from=2026-03-01&to=2026-03-31');
    await waitFor(() => expect(api.fetchMpAnalysisReports).toHaveBeenCalledWith(expect.objectContaining({ from: '2026-03-01', to: '2026-03-31' })));
    expect(screen.getByRole('button', { name: 'Clear period' })).toBeTruthy();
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
