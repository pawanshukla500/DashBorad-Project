// @vitest-environment jsdom
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Payment Check's order-grain fee audit: one /rate-card/reconcile request per
// scope serves Fee breakdown, By month and Order issues.
const api = vi.hoisted(() => ({
  fetchRateCardReconcile: vi.fn(),
  fetchMonthlyDetailedReport: vi.fn(),
  updateDisputeStatus: vi.fn(),
  fetchOrderDetail: vi.fn(),
  invalidateApiReadCache: vi.fn(),
}));
const session = vi.hoisted(() => ({ role: 'operator' }));

vi.mock('../api/client', () => api);
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { role: session.role, email: 'user@example.test' } }) }));
// Category and brand are global filters the fee audit must never send.
const filterState = vi.hoisted(() => ({ refreshKey: 0 }));
vi.mock('../context/FilterContext', () => ({
  useFilters: () => ({ filters: { startDate: '2026-10-01', endDate: '2026-11-30', category: 'Kurta', brand: 'Test Brand' }, refreshKey: filterState.refreshKey }),
}));

const { FeeAuditPanel } = await import('../pages/FeeAuditPanel');

// Illustrative figures only (no production data).
const REPORT = {
  rulesConfigured: true,
  summary: {
    saleValue: 10000, ordersWithSettlement: 4, totalDeducted: 2500, deductionPct: 25, netSettlement: 7400,
    returnOrders: 1, feeVariance: 100, expectedNet: 7500, checkedOrders: 3, settledOrders: 4, noRuleOrders: 1,
    issueCount: 1, issuePct: 33.3, totalOvercharged: 100, overchargedCount: 1, totalUndercharged: 0, underchargedCount: 0,
  },
  byFee: [
    { key: 'commission', label: 'Commission', group: 'mp', charged: 1500, pctOfSales: 15, compared: true, expected: 1400, chargedCompared: 1500, variance: 100, coveragePct: 75, pctOfTotal: 60 },
    { key: 'gst_on_fees', label: 'GST on fees', group: 'tax', charged: 1000, pctOfSales: 10, compared: false, pctOfTotal: 40 },
  ],
  byMonth: [
    { month: '2026-10', orders: 3, settledOrders: 2, checkedOrders: 2, issueCount: 1, returnOrders: 1, returnAmount: 500, saleValue: 6000, invoiceValue: 6200, netSettled: 4400, totalDeducted: 1500, feeVariance: 100, expectedNet: 4500, effectiveRatePct: 25 },
    { month: '2026-11', orders: 2, settledOrders: 2, checkedOrders: 1, issueCount: 0, returnOrders: 0, returnAmount: 0, saleValue: 4000, invoiceValue: 4000, netSettled: 3000, totalDeducted: 1000, feeVariance: 0, expectedNet: 3000, effectiveRatePct: 25 },
  ],
  issues: {
    rows: [{
      orderItemId: 'OI-TEST-1', orderDate: '2026-10-05', masterCategory: 'Kurta Sets', rateCategoryKey: 'kurta',
      invoiceAmount: 1200, feeBase: 1000, quantity: 1, status: 'overcharged',
      issues: [{ key: 'commission', fee: 'Commission', expected: 100, actual: 200, diff: 100, overcharged: true, disputeStatus: null }],
    }],
    total: 1,
    page: 1,
  },
};
const UNCONFIGURED = {
  ...REPORT,
  rulesConfigured: false,
  summary: { ...REPORT.summary, checkedOrders: 0, issueCount: 0, overchargedCount: 0, totalOvercharged: 0, feeVariance: 0 },
  issues: { rows: [], total: 0, page: 1 },
};

// The parent (Payment Check) owns view, month and status in the URL; a little state stands in.
function Harness({ initialView = 'breakdown', initialMonth = '' }) {
  const [view, setView] = useState(initialView);
  const [month, setMonth] = useState(initialMonth);
  const [status, setStatus] = useState('issues');
  return (
    <FeeAuditPanel
      marketplace="flipkart" account="all"
      view={view} onViewChange={setView} month={month} onMonthChange={setMonth} status={status} onStatusChange={setStatus}
    />
  );
}
const renderPanel = (initialView, initialMonth) => render(
  <MemoryRouter useTransitions={false}><Harness initialView={initialView} initialMonth={initialMonth} /></MemoryRouter>,
);
const kpiValue = title => screen.getByRole('group', { name: title }).querySelector('p.tabular-nums').textContent;

beforeEach(() => {
  filterState.refreshKey = 0;
  // KPI values count up unless reduced motion is preferred; jsdom has no matchMedia.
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
  session.role = 'operator';
  api.fetchRateCardReconcile.mockResolvedValue(REPORT);
  api.updateDisputeStatus.mockResolvedValue({});
  api.fetchOrderDetail.mockResolvedValue(null);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('FeeAuditPanel', () => {
  it('serves all three views from one request with explicit params only', async () => {
    renderPanel('breakdown');
    await screen.findByRole('group', { name: 'Total deducted' });
    fireEvent.click(screen.getByRole('button', { name: 'By month' }));
    await screen.findByTestId('monthly-total-deducted');
    fireEvent.click(screen.getByRole('button', { name: 'Order issues' }));
    await screen.findByText('OI-TEST-1');

    expect(api.fetchRateCardReconcile).toHaveBeenCalledTimes(1);
    const params = api.fetchRateCardReconcile.mock.calls[0][0];
    expect(params).toEqual({
      marketplace: 'flipkart', sellerAccount: 'all', startDate: '2026-10-01', endDate: '2026-11-30',
      refreshToken: undefined, status: 'issues', issuesPage: 1, issuesPageSize: 50,
    });
    expect(params).not.toHaveProperty('category');
    expect(params).not.toHaveProperty('brand');
  });

  it('shows the same total deducted in Fee breakdown and in the By month total', async () => {
    renderPanel('breakdown');
    await screen.findByRole('group', { name: 'Total deducted' });
    const breakdownTotal = kpiValue('Total deducted');
    fireEvent.click(screen.getByRole('button', { name: 'By month' }));
    expect((await screen.findByTestId('monthly-total-deducted')).textContent).toBe(breakdownTotal);
  });

  it('says the rate card is not configured instead of claiming no discrepancies', async () => {
    api.fetchRateCardReconcile.mockResolvedValue(UNCONFIGURED);
    renderPanel('issues');
    expect(await screen.findByText('Rate card not configured.')).toBeTruthy();
    expect(screen.getByText('No rate card rules, so no order can be checked yet.')).toBeTruthy();
    expect(screen.queryByText(/No discrepancies/)).toBeNull();
  });

  it('lets an operator set a dispute status with the canonical fee type', async () => {
    renderPanel('issues');
    const select = await screen.findByRole('combobox', { name: 'Dispute status for Commission on OI-TEST-1' });
    fireEvent.change(select, { target: { value: 'raised' } });
    await waitFor(() => expect(api.updateDisputeStatus).toHaveBeenCalledWith({
      order_item_id: 'OI-TEST-1', fee_type: 'commission', expected_amount: 100, actual_amount: 200, dispute_status: 'raised',
    }));
    expect(select.value).toBe('raised');
  });

  it('puts the dispute status back when saving it fails', async () => {
    api.updateDisputeStatus.mockRejectedValue(new Error('Network down'));
    renderPanel('issues');
    const select = await screen.findByRole('combobox', { name: 'Dispute status for Commission on OI-TEST-1' });
    fireEvent.change(select, { target: { value: 'raised' } });
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(select.value).toBe('');
  });

  it('keeps the newer dispute status when an earlier save fails (saves are serialized)', async () => {
    let rejectFirst;
    let resolveSecond;
    api.updateDisputeStatus
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve; }));
    renderPanel('issues');
    const select = await screen.findByRole('combobox', { name: 'Dispute status for Commission on OI-TEST-1' });
    fireEvent.change(select, { target: { value: 'raised' } });
    fireEvent.change(select, { target: { value: 'open' } });
    // Serialized per row: the second save is not sent until the first settles.
    await waitFor(() => expect(api.updateDisputeStatus).toHaveBeenCalledTimes(1));
    rejectFirst(new Error('Network down'));
    await waitFor(() => expect(api.updateDisputeStatus).toHaveBeenCalledTimes(2));
    resolveSecond({});
    await waitFor(() => expect(select.value).toBe('open'));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('rolls back to the confirmed status, not an unsaved optimistic one, when overlapping saves both fail', async () => {
    let rejectFirst;
    let rejectSecond;
    api.updateDisputeStatus
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject; }))
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectSecond = reject; }));
    renderPanel('issues');
    const select = await screen.findByRole('combobox', { name: 'Dispute status for Commission on OI-TEST-1' });
    fireEvent.change(select, { target: { value: 'raised' } });
    fireEvent.change(select, { target: { value: 'open' } });
    await waitFor(() => expect(api.updateDisputeStatus).toHaveBeenCalledTimes(1));
    rejectFirst(new Error('Network down'));
    await waitFor(() => expect(api.updateDisputeStatus).toHaveBeenCalledTimes(2));
    rejectSecond(new Error('Network down'));
    expect(await screen.findByRole('alert')).toBeTruthy();
    await new Promise(resolve => setTimeout(resolve, 60));
    // Neither save landed, so the server-confirmed empty status stands.
    expect(select.value).toBe('');
  });

  it('rollback lands on the newest confirmed save after serialized successes', async () => {
    let resolveFirst;
    let resolveSecond;
    let rejectThird;
    api.updateDisputeStatus
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve; }))
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectThird = reject; }));
    renderPanel('issues');
    const select = await screen.findByRole('combobox', { name: 'Dispute status for Commission on OI-TEST-1' });
    fireEvent.change(select, { target: { value: 'raised' } });
    fireEvent.change(select, { target: { value: 'open' } });
    await waitFor(() => expect(api.updateDisputeStatus).toHaveBeenCalledTimes(1));
    resolveFirst({});
    await waitFor(() => expect(api.updateDisputeStatus).toHaveBeenCalledTimes(2));
    resolveSecond({});
    fireEvent.change(select, { target: { value: 'closed' } });
    await waitFor(() => expect(api.updateDisputeStatus).toHaveBeenCalledTimes(3));
    rejectThird(new Error('Network down'));
    expect(await screen.findByRole('alert')).toBeTruthy();
    // Rollback lands on 'open' (the newest confirmed save, sent and confirmed in order).
    expect(select.value).toBe('open');
  });

  it('lets fresh server data override a saved dispute choice after refresh', async () => {
    api.updateDisputeStatus.mockResolvedValue({});
    const view = renderPanel('issues');
    const select = await screen.findByRole('combobox', { name: 'Dispute status for Commission on OI-TEST-1' });
    fireEvent.change(select, { target: { value: 'raised' } });
    await waitFor(() => expect(select.value).toBe('raised'));
    await waitFor(() => expect(api.updateDisputeStatus).toHaveBeenCalledTimes(1));
    // Another operator saved 'closed' meanwhile; a refresh must show it,
    // not the stale local override.
    api.fetchRateCardReconcile.mockResolvedValue({
      ...REPORT,
      issues: { ...REPORT.issues, rows: [{ ...REPORT.issues.rows[0], issues: [{ ...REPORT.issues.rows[0].issues[0], disputeStatus: 'closed' }] }] },
    });
    filterState.refreshKey = 1;
    view.rerender(<MemoryRouter useTransitions={false}><Harness initialView="issues" /></MemoryRouter>);
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Dispute status for Commission on OI-TEST-1' }).value).toBe('closed'));
  });

  it.each(['viewer', 'analyst'])('shows a %s a read-only dispute chip', async role => {
    session.role = role;
    renderPanel('issues');
    await screen.findByText('OI-TEST-1');
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByText('Not disputed')).toBeTruthy();
  });

  it('enables the Detailed Monthly Report once a month chip is selected', async () => {
    session.role = 'analyst';
    renderPanel('monthly');
    const report = await screen.findByRole('button', { name: 'Detailed Monthly Report' });
    expect(report.disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Oct 2026' }));
    expect(screen.getByRole('button', { name: 'Oct 2026', pressed: true })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Detailed Monthly Report' }).disabled).toBe(false);
  });

  it('says a deep-linked month outside the selected dates has no orders instead of showing every month', async () => {
    session.role = 'analyst';
    renderPanel('monthly', '2026-05');
    expect(await screen.findByText(/No Flipkart orders in May 2026 within the selected dates/)).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'Net settled' })).toBeNull();
    expect(screen.getByRole('button', { name: 'All months', pressed: false })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Export month' }).disabled).toBe(true);
    expect(screen.getByRole('button', { name: 'Detailed Monthly Report' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Oct 2026' }));
    expect(screen.getByRole('button', { name: 'Detailed Monthly Report' }).disabled).toBe(false);
  });

  it('sends SPF to Cash Flow and storage and ads to Statements', async () => {
    renderPanel('monthly');
    await screen.findByTestId('monthly-total-deducted');
    expect(screen.getByRole('link', { name: 'Cash Flow' }).getAttribute('href')).toBe('/cash-flow');
    expect(screen.getByRole('link', { name: 'Statements' }).getAttribute('href')).toBe('/statement');
  });

  it('refetches the issue list for the chosen status filter', async () => {
    renderPanel('issues');
    await screen.findByText('OI-TEST-1');
    fireEvent.click(screen.getByRole('button', { name: /^No rule/ }));
    await waitFor(() => expect(api.fetchRateCardReconcile).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'no_rule', issuesPage: 1 })));
    expect(screen.getByRole('button', { name: /^No rule/, pressed: true })).toBeTruthy();
  });

  it('hides the Detailed Monthly Report from viewers', async () => {
    session.role = 'viewer';
    renderPanel('monthly');
    await screen.findByTestId('monthly-total-deducted');
    expect(screen.queryByRole('button', { name: 'Detailed Monthly Report' })).toBeNull();
  });

  it('keeps the old indigo out of the chart palette', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const source = fs.readFileSync(path.join(here, '..', 'pages', 'FeeAuditPanel.jsx'), 'utf8');
    expect(source).not.toMatch(/#818cf8/i);
    expect(source).toContain("'#902A4A'");
  });
});
