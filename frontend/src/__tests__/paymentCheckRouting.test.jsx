// @vitest-environment jsdom
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigationType } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Payment Check URL contract: /payments?mp=&account=&sub=&view=&month=&status=
const api = vi.hoisted(() => ({
  backfillMyntraOrders: vi.fn(),
  fetchAllMpInvoices: vi.fn(),
  fetchMarketplaceAccounts: vi.fn(),
  fetchMonthlyDetailedReport: vi.fn(),
  fetchMpConfig: vi.fn(),
  fetchMpInvoices: vi.fn(),
  fetchMpLedger: vi.fn(),
  fetchMpLedgerSummary: vi.fn(),
  fetchMyntraMonthlySummary: vi.fn(),
  fetchNonOrderDeductions: vi.fn(),
  fetchOrderDetail: vi.fn(),
  fetchRateCardReconcile: vi.fn(),
  fetchReconciliationItems: vi.fn(),
  fetchReconciliationSummary: vi.fn(),
  fetchSkuSettlementBenchmark: vi.fn(),
  fetchMeeshoSummary: vi.fn(),
  fetchMeeshoSuborders: vi.fn(),
  fetchMeeshoSuborder: vi.fn(),
  fetchMeeshoNonOrder: vi.fn(),
  fetchMeeshoLinkage: vi.fn(),
  downloadMeeshoExport: vi.fn(),
  invalidateApiReadCache: vi.fn(),
  sendSkuSettlementBenchmarkNotification: vi.fn(),
  updateDisputeStatus: vi.fn(),
}));

vi.mock('../api/client', () => api);
const auth = vi.hoisted(() => ({ role: 'admin' }));
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { role: auth.role, email: 'admin@example.test' } }) }));
vi.mock('../context/FilterContext', () => ({ useFilters: () => ({ filters: { startDate: '', endDate: '' }, refreshKey: 0 }) }));
vi.mock('../pages/AmazonReconciliationPanel', () => ({ AmazonReconciliationPanel: () => <p>Amazon fee check</p> }));
const xlsx = vi.hoisted(() => ({ exportXlsx: vi.fn(), buildDetailedReportExport: vi.fn() }));
vi.mock('../utils/exportXlsx', () => xlsx);

const { default: PaymentReconciliationPage } = await import('../pages/PaymentReconciliationPage');

// Illustrative figures only.
const REPORT = {
  rulesConfigured: true,
  summary: { saleValue: 1000, totalDeducted: 200, checkedOrders: 1, settledOrders: 1, issueCount: 0 },
  byFee: [],
  byMonth: [
    { month: '2026-09', orders: 1, settledOrders: 1, checkedOrders: 1, saleValue: 400, totalDeducted: 80 },
    { month: '2026-10', orders: 1, settledOrders: 1, checkedOrders: 1, saleValue: 600, totalDeducted: 120 },
  ],
  issues: { rows: [], total: 0, page: 1 },
};

function LocationProbe() {
  const location = useLocation();
  const type = useNavigationType();
  return <output data-testid="location" data-type={type}>{location.search}</output>;
}
const renderAt = url => render(
  <MemoryRouter useTransitions={false} initialEntries={[url]}>
    <PaymentReconciliationPage />
    <LocationProbe />
  </MemoryRouter>,
);
const search = () => new URLSearchParams(screen.getByTestId('location').textContent);

beforeEach(() => {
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
  api.fetchMpConfig.mockResolvedValue([]);
  api.fetchMarketplaceAccounts.mockResolvedValue({ accounts: [{ account_id: 'default', display_name: 'Default Account' }] });
  api.fetchRateCardReconcile.mockResolvedValue(REPORT);
  api.fetchReconciliationSummary.mockResolvedValue({});
  api.fetchMyntraMonthlySummary.mockResolvedValue({ data: [] });
  api.fetchReconciliationItems.mockResolvedValue({ data: [], total: 0 });
  api.fetchNonOrderDeductions.mockResolvedValue({ myntraNod: [], myntraNodSummary: {}, meeshoClaims: [] });
  api.fetchMeeshoSummary.mockResolvedValue({ payments: {}, returns: {}, bridge: {} });
  api.fetchMeeshoSuborders.mockResolvedValue({ data: [], total: 0 });
  api.fetchMeeshoNonOrder.mockResolvedValue({ ads: [], referral: [], platform: [], totals: {}, bridge: {} });
  api.fetchMeeshoLinkage.mockResolvedValue({ sets: {}, pending: {}, intersections: {} });
  api.fetchMpInvoices.mockResolvedValue({ data: [], total: 0, summary: [], rate_audit: { configured: false, rulesCount: 0 } });
  api.fetchOrderDetail.mockResolvedValue(null);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  auth.role = 'admin';
});

describe('Payment Check routing', () => {
  it('selects Amazon from ?mp=amazon', async () => {
    renderAt('/payments?mp=amazon');
    expect(await screen.findByText('Amazon fee check')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Amazon', pressed: true })).toBeTruthy();
  });

  it('opens Flipkart By month with the month chip pressed', async () => {
    renderAt('/payments?mp=flipkart&view=monthly&month=2026-10');
    expect(await screen.findByRole('button', { name: 'Oct 2026', pressed: true })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'By month', pressed: true })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'All months', pressed: false })).toBeTruthy();
    // A month chip click writes ?month= back (replace).
    fireEvent.click(screen.getByRole('button', { name: 'Sep 2026' }));
    expect(search().get('month')).toBe('2026-09');
    expect(screen.getByTestId('location').dataset.type).toBe('REPLACE');
  });

  it('ignores an unknown view and a malformed month', async () => {
    renderAt('/payments?mp=flipkart&view=leaks&month=2026-13');
    expect(await screen.findByRole('button', { name: 'Fee breakdown', pressed: true })).toBeTruthy();
  });

  it('keeps ?mp=<configured marketplace> while mp_config is still loading', async () => {
    let resolveConfig;
    api.fetchMpConfig.mockReturnValue(new Promise(resolve => { resolveConfig = resolve; }));
    renderAt('/payments?mp=cocoblue');
    await screen.findByText('Loading marketplace configuration payment data…');
    expect(search().get('mp')).toBe('cocoblue');

    await act(async () => {
      resolveConfig([{ marketplace: 'cocoblue', display_name: 'Cocoblue', reco_type: 'invoice', is_active: true }]);
    });
    expect(await screen.findByRole('button', { name: 'Cocoblue', pressed: true })).toBeTruthy();
    expect(search().get('mp')).toBe('cocoblue');
  });

  it('counts and exports every invoice from the server rate check, not one 500-row page', async () => {
    api.fetchMpConfig.mockResolvedValue([{ marketplace: 'cocoblue', display_name: 'Cocoblue', reco_type: 'invoice', is_active: true }]);
    api.fetchMpInvoices.mockResolvedValue({
      data: [{ id: 1, status: 'Pending', invoice_number: 'INV-T-1', rate_card_status: 'overcharged', commission_variance: 70 }],
      total: 650,
      summary: [{ invoice_count: 650, pending_count: 5, partial_count: 2, paid_count: 642, disputed_count: 1 }],
      rate_audit: { total: 650, matched: 600, overcharged: 20, undercharged: 10, discrepancy: 30, totalOvercharge: 2100, configured: true, rulesCount: 2 },
    });
    api.fetchAllMpInvoices.mockResolvedValue([]);
    renderAt('/payments?mp=cocoblue');

    expect(await screen.findByRole('button', { name: 'Payment exceptions (8)', pressed: true })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Rate discrepancies (30)' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'All invoices (650)' })).toBeTruthy();
    expect(screen.getByText(/20 invoices have commission overcharges/)).toBeTruthy();
    // Overview (the only request that asks for the rate check) and the unpaid list, 50 rows a page.
    expect(api.fetchMpInvoices).toHaveBeenCalledWith('cocoblue', '', 1, 1, '', undefined, { includeRateAudit: true });
    expect(api.fetchMpInvoices).toHaveBeenCalledWith('cocoblue', 'Pending,Partial,Disputed', 1, 50, '', undefined, { rateStatus: '' });

    fireEvent.click(screen.getByRole('button', { name: 'Rate discrepancies (30)' }));
    await waitFor(() => expect(api.fetchMpInvoices).toHaveBeenCalledWith('cocoblue', '', 1, 50, '', undefined, { rateStatus: 'discrepancy' }));
    fireEvent.click(screen.getByRole('button', { name: 'Download exception file' }));
    await waitFor(() => expect(api.fetchAllMpInvoices).toHaveBeenCalledWith('cocoblue', { status: '', rateStatus: 'discrepancy' }));
    expect(xlsx.exportXlsx).toHaveBeenCalled();
  });

  it('shows one Flipkart tab, names Myntra plainly and leaves SOR portals to the SOR workspace', async () => {
    api.fetchMpConfig.mockResolvedValue([
      { marketplace: 'shopsy', display_name: 'Shopsy', reco_type: 'order', is_active: true },
      { marketplace: 'myntra', display_name: 'Myntra SOR', reco_type: 'invoice', is_active: true },
      { marketplace: 'cocoblue', display_name: 'Cocoblue', reco_type: 'invoice', is_active: true },
      { marketplace: 'zepto', display_name: 'Zepto', reco_type: 'ledger', is_active: true },
      { marketplace: 'ajio', display_name: 'AJIO', reco_type: 'invoice', is_active: true },
    ]);
    renderAt('/payments');
    await screen.findByRole('button', { name: 'AJIO' });
    const tabs = within(screen.getByRole('group', { name: 'Marketplace payment checks' })).getAllByRole('button').map(tab => tab.textContent);
    expect(tabs).toEqual(['SKU benchmark', 'Flipkart', 'Amazon', 'Myntra', 'Meesho', 'AJIO']);
  });

  it('opens an old Shopsy link as Flipkart with the Shopsy framework, and back to all orders', async () => {
    renderAt('/payments?mp=shopsy&view=breakdown');
    expect(await screen.findByRole('button', { name: 'Flipkart', pressed: true })).toBeTruthy();
    const framework = screen.getByLabelText('Selling framework');
    expect(framework.value).toBe('shopsy');
    // The Shopsy account list is the Flipkart accounts plus any saved earlier under shopsy.
    expect(api.fetchMarketplaceAccounts).toHaveBeenLastCalledWith('shopsy');
    expect(api.fetchRateCardReconcile).toHaveBeenLastCalledWith(expect.objectContaining({ marketplace: 'shopsy' }));

    fireEvent.change(framework, { target: { value: 'all' } });
    await waitFor(() => expect(api.fetchRateCardReconcile).toHaveBeenLastCalledWith(expect.objectContaining({ marketplace: 'flipkart' })));
    expect(search().get('mp')).toBe('flipkart');
    expect(search().get('framework')).toBeNull();

    fireEvent.change(screen.getByLabelText('Selling framework'), { target: { value: 'shopsy' } });
    expect(search().get('framework')).toBe('shopsy');
    // The framework belongs to Flipkart: another marketplace drops it.
    fireEvent.click(screen.getByRole('button', { name: 'Amazon' }));
    expect(screen.getByTestId('location').textContent).toBe('?mp=amazon');
  });

  it('falls back to the first marketplace once config has loaded without it', async () => {
    renderAt('/payments?mp=nowhere&view=issues');
    await waitFor(() => expect(search().get('mp')).toBe('flipkart'));
    expect(search().get('view')).toBeNull();
  });

  it('opens the Exception Inbox link on the No rule list and keeps the filter in the URL', async () => {
    renderAt('/payments?mp=flipkart&view=issues&status=no_rule');
    expect(await screen.findByRole('button', { name: /^No rule/, pressed: true })).toBeTruthy();
    expect(api.fetchRateCardReconcile).toHaveBeenCalledWith(expect.objectContaining({ status: 'no_rule' }));
    fireEvent.click(screen.getByRole('button', { name: /^Overcharged/ }));
    expect(search().get('status')).toBe('overcharged');
    // All issues is the default and is not written.
    fireEvent.click(await screen.findByRole('button', { name: /^All issues/ }));
    expect(search().get('status')).toBeNull();
  });

  it('ignores an unknown issue status', async () => {
    renderAt('/payments?mp=flipkart&view=issues&status=everything');
    expect(await screen.findByRole('button', { name: /^All issues/, pressed: true })).toBeTruthy();
    expect(api.fetchRateCardReconcile).toHaveBeenCalledWith(expect.objectContaining({ status: 'issues' }));
  });

  it('opens the Myntra EJ rate card check from ?sub=rate', async () => {
    renderAt('/payments?mp=myntra&account=myntra_ej&sub=rate');
    expect(await screen.findByRole('heading', { name: 'Myntra (EJ) rate card check' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Myntra (EJ)', pressed: true })).toBeTruthy();
    // The open sub-tab is announced, not shown by colour alone.
    expect(screen.getByRole('button', { name: 'Rate card check', pressed: true })).toBeTruthy();
    expect(api.fetchRateCardReconcile).toHaveBeenCalledWith(expect.objectContaining({ marketplace: 'myntra', sellerAccount: 'myntra_ej' }));
  });

  it('asks for a Myntra account before the rate card check on All Accounts', async () => {
    renderAt('/payments?mp=myntra&sub=rate');
    expect(await screen.findByText(/each account has its own rate card/)).toBeTruthy();
    expect(api.fetchRateCardReconcile).not.toHaveBeenCalled();
  });

  it('sends a Meesho fee-audit view to its rate card check sub-tab', async () => {
    renderAt('/payments?mp=meesho&view=issues');
    expect(await screen.findByRole('heading', { name: 'Meesho rate card check' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Order issues', pressed: true })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Rate card check', pressed: true })).toBeTruthy();
  });

  it('rewrites ?mp with replace on a tab click and drops the fee-audit params', async () => {
    renderAt('/payments?mp=flipkart&view=monthly&month=2026-10');
    await screen.findByRole('button', { name: 'Oct 2026', pressed: true });
    fireEvent.click(screen.getByRole('button', { name: 'Amazon' }));
    expect(await screen.findByText('Amazon fee check')).toBeTruthy();
    expect(screen.getByTestId('location').textContent).toBe('?mp=amazon');
    expect(screen.getByTestId('location').dataset.type).toBe('REPLACE');
  });
});

describe('Payment Check is the only fee-audit home (source)', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = file => fs.readFileSync(path.join(here, '..', file), 'utf8');

  it('offers the benchmark alert email only to roles the notify endpoint accepts', async () => {
    const benchmark = { sourceReady: true, month: '2026-11', previousMonth: '2026-10', availableMonths: ['2026-11'], rows: [{ sku: 'SKU-1', seller_account: 'default', delivered_orders: 1, units: 1, representative_settlement: 430, previous_representative_settlement: 400, change_from_previous: 30, has_change_alert: true }], summary: { skuCount: 1, deliveredOrders: 1, units: 1, alerts: 2 } };
    api.fetchSkuSettlementBenchmark.mockResolvedValue(benchmark);
    auth.role = 'analyst';
    renderAt('/payments?mp=sku-benchmark');
    expect(await screen.findByText(/Alerts compare 2026-11 with 2026-10/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Email 2 alerts' })).toBeNull();
    expect(screen.queryByText(/use this button/)).toBeNull();
    cleanup();

    auth.role = 'operator';
    renderAt('/payments?mp=sku-benchmark');
    expect(await screen.findByRole('button', { name: 'Email 2 alerts' })).toBeTruthy();
  });

  it('App.jsx redirects the old routes and imports none of the deleted pages', () => {
    const app = src('App.jsx');
    expect(app).toMatch(/path="\/rate-audit" element={<LegacyFeeAuditRedirect \/>}/);
    expect(app).toMatch(/path="\/amazon-reconciliation" element={<Navigate to="\/payments\?mp=amazon" replace \/>}/);
    for (const removed of ['RateAuditPage', 'AmazonReconciliationPage', 'FeeAlertBanner']) expect(app).not.toContain(removed);
  });

  it('navigation.js has no alias for the removed routes', () => {
    const nav = src('navigation.js');
    expect(nav).not.toContain("'/rate-audit'");
    expect(nav).not.toContain("'/amazon-reconciliation'");
  });
});
