// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  fetchFeeMonitoringRuns: vi.fn(),
  approveFeeMonitoringRun: vi.fn(),
  rejectFeeMonitoringRun: vi.fn(),
}));
vi.mock('../api/client', () => api);

const { default: FeeMonitoringApprovalPanel } = await import('../components/FeeMonitoringApprovalPanel');

const run = (over = {}) => ({
  id: 12, marketplace: 'flipkart', seller_account: 'default', extraction_date: '2026-11-04', effective_date: '2026-11-04',
  effective_date_source: 'unknown',
  anomalies: [{ type: 'reverse_shipping_anomaly', reason: 'Reverse shipping moved by ₹29' }],
  changes: [{ type: 'reverse_shipping', table: 'rc_reverse_shipping', category: 'kurta', slab: '0-0.5kg', oldRate: 'L:₹11/Z:₹22/N:₹33', newRate: 'L:₹40/Z:₹22/N:₹33', difference: '+₹29.00 (zones)' }],
  ...over,
});

beforeEach(() => {
  api.fetchFeeMonitoringRuns.mockReset().mockResolvedValue({ runs: [run()] });
  api.approveFeeMonitoringRun.mockReset().mockResolvedValue({ result: { versionName: 'rc-flipkart-1' } });
  api.rejectFeeMonitoringRun.mockReset().mockResolvedValue({});
});
afterEach(cleanup);

describe('Fee changes awaiting approval', () => {
  it('shows the fee, slab, old and new values and the anomaly', async () => {
    render(<FeeMonitoringApprovalPanel />);
    expect(await screen.findByText('Run #12')).toBeTruthy();
    expect(screen.getByText('L:₹11/Z:₹22/N:₹33')).toBeTruthy();
    expect(screen.getByText('L:₹40/Z:₹22/N:₹33')).toBeTruthy();
    expect(screen.getByText('Reverse shipping moved by ₹29')).toBeTruthy();
    expect(screen.getByText(/not documented by the marketplace/)).toBeTruthy();
  });

  it('cannot approve an undocumented effective date until the admin enters one, then sends it', async () => {
    const onApproved = vi.fn();
    render(<FeeMonitoringApprovalPanel onApproved={onApproved} />);
    const approve = await screen.findByRole('button', { name: 'Approve and apply' });
    expect(approve.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Verified effective date'), { target: { value: '2026-11-01' } });
    expect(approve.disabled).toBe(false);
    fireEvent.click(approve);
    await waitFor(() => expect(api.approveFeeMonitoringRun).toHaveBeenCalledWith(12, '2026-11-01'));
    expect(onApproved).toHaveBeenCalledTimes(1); // the page reloads the fee tables and version history
    expect(await screen.findByText(/Approved run #12 as rc-flipkart-1/)).toBeTruthy();
  });

  it('approves a documented date without asking for one, and rejects without changing rates', async () => {
    api.fetchFeeMonitoringRuns.mockResolvedValue({ runs: [run({ effective_date_source: 'documented' })] });
    const onApproved = vi.fn();
    render(<FeeMonitoringApprovalPanel onApproved={onApproved} />);
    const approve = await screen.findByRole('button', { name: 'Approve and apply' });
    expect(screen.queryByLabelText('Verified effective date')).toBeNull();
    expect(approve.disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
    await waitFor(() => expect(api.rejectFeeMonitoringRun).toHaveBeenCalledWith(12, expect.any(String)));
    expect(api.approveFeeMonitoringRun).not.toHaveBeenCalled();
    expect(onApproved).not.toHaveBeenCalled();
  });

  it('shows the server message when the decision is refused', async () => {
    api.fetchFeeMonitoringRuns.mockResolvedValue({ runs: [run({ effective_date_source: 'documented' })] });
    api.approveFeeMonitoringRun.mockRejectedValue({ response: { data: { error: 'A newer extraction exists for this marketplace account; review that run instead.' } } });
    render(<FeeMonitoringApprovalPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve and apply' }));
    expect(await screen.findByText(/newer extraction exists/)).toBeTruthy();
  });

  it('asks for the largest page and warns when the queue is truncated', async () => {
    api.fetchFeeMonitoringRuns.mockResolvedValue({ runs: Array.from({ length: 200 }, (_, i) => run({ id: i + 1 })) });
    render(<FeeMonitoringApprovalPanel />);
    expect(await screen.findByText(/Showing the newest 200 runs/)).toBeTruthy();
    expect(api.fetchFeeMonitoringRuns).toHaveBeenCalledWith('anomalies_detected', 200);
  });

  it('locks the whole queue while one decision is in flight, so a second click cannot race it', async () => {
    let finish;
    api.approveFeeMonitoringRun.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    api.fetchFeeMonitoringRuns.mockResolvedValue({ runs: [run({ id: 1, effective_date_source: 'documented' }), run({ id: 2, effective_date_source: 'documented' })] });
    render(<FeeMonitoringApprovalPanel />);
    const approves = await screen.findAllByRole('button', { name: 'Approve and apply' });
    fireEvent.click(approves[0]);
    await waitFor(() => expect(api.approveFeeMonitoringRun).toHaveBeenCalledTimes(1));
    for (const button of [...screen.getAllByRole('button', { name: 'Approve and apply' }), ...screen.getAllByRole('button', { name: 'Reject' })]) expect(button.disabled).toBe(true);
    fireEvent.click(screen.getAllByRole('button', { name: 'Reject' })[0]);
    expect(api.rejectFeeMonitoringRun).not.toHaveBeenCalled();
    finish({ result: {} });
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Reject' })[0].disabled).toBe(false));
  });

  it('cannot approve a run recorded without a reviewable comparison, only reject it', async () => {
    api.fetchFeeMonitoringRuns.mockResolvedValue({ runs: [run({ effective_date_source: 'documented', approvable: false })] });
    render(<FeeMonitoringApprovalPanel />);
    expect((await screen.findByRole('button', { name: 'Approve and apply' })).disabled).toBe(true);
    expect(screen.getByText(/without a reviewable comparison/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reject' }).disabled).toBe(false);
  });

  it('shows the estimated 30-day impact per change and in total, with orders or returns as the basis', async () => {
    const commission = { type: 'commission', table: 'rc_commission', category: 'kurta', slab: '₹0 - ₹500', oldRate: 0.12, newRate: 0.14, difference: '+2.00 pp' };
    api.fetchFeeMonitoringRuns.mockResolvedValue({ runs: [run({
      changes: [run().changes[0], commission],
      analysis: { available: true, windowDays: 30, totalEstimatedMonthlyImpact: 1316, items: [
        { type: 'reverse_shipping', basis: 'returns', ordersLast30Days: 4, estimatedMonthlyImpact: 116 },
        { type: 'commission', basis: 'orders', ordersLast30Days: 120, estimatedMonthlyImpact: 1200 },
      ] },
    })] });
    render(<FeeMonitoringApprovalPanel />);
    expect(await screen.findByRole('columnheader', { name: 'Estimated impact (30 days)' })).toBeTruthy();
    expect(screen.getByText('+₹116.00')).toBeTruthy();
    expect(screen.getByText('4 returns, estimate')).toBeTruthy();
    expect(screen.getByText('+₹1,200.00')).toBeTruthy();
    expect(screen.getByText('120 orders')).toBeTruthy();
    expect(screen.getByRole('rowheader', { name: /Total estimated impact/ })).toBeTruthy();
    expect(screen.getByText('+₹1,316.00')).toBeTruthy();
  });

  it('shows a fee decrease as a negative impact and says when no estimate could be computed', async () => {
    api.fetchFeeMonitoringRuns.mockResolvedValue({ runs: [
      run({ id: 1, analysis: { available: true, windowDays: 30, totalEstimatedMonthlyImpact: -50.5, items: [{ type: 'reverse_shipping', basis: 'returns', ordersLast30Days: 2, estimatedMonthlyImpact: -50.5 }] } }),
      run({ id: 2, analysis: { available: false } }),
    ] });
    render(<FeeMonitoringApprovalPanel />);
    expect((await screen.findAllByText('−₹50.50')).length).toBe(2); // the row and the total
    expect(screen.getAllByRole('columnheader', { name: 'Estimated impact (30 days)' })).toHaveLength(1);
    expect(screen.getByText(/impact estimate could not be computed/)).toBeTruthy();
  });

  it('lists the format checks recorded for the run, a few at a time', async () => {
    const warnings = Array.from({ length: 6 }, (_, i) => `Card #1 (kurta) commissions: no slab covers prices between ₹${i * 100 + 50} and ₹${i * 100 + 99}.`);
    api.fetchFeeMonitoringRuns.mockResolvedValue({ runs: [run({ parameters_summary: { validation: { errors: [], warnings, errorCount: 0, warningCount: 6 } } })] });
    render(<FeeMonitoringApprovalPanel />);
    expect(await screen.findByText('Format checks (6)')).toBeTruthy();
    expect(screen.getByText(warnings[0], { exact: false })).toBeTruthy();
    expect(screen.queryByText(warnings[5], { exact: false })).toBeNull();
    expect(screen.getByText('…and 1 more.')).toBeTruthy();
  });

  it('notifies the page after a reject and after a manual refresh, so the header badge can recount', async () => {
    const onQueueChanged = vi.fn();
    render(<FeeMonitoringApprovalPanel onQueueChanged={onQueueChanged} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reject' }));
    await waitFor(() => expect(api.rejectFeeMonitoringRun).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onQueueChanged.mock.calls.length).toBeGreaterThanOrEqual(2)); // mount load + post-reject refresh
    const afterReject = onQueueChanged.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(onQueueChanged.mock.calls.length).toBeGreaterThan(afterReject));
  });

  it('says so when nothing is waiting', async () => {
    api.fetchFeeMonitoringRuns.mockResolvedValue({ runs: [] });
    render(<FeeMonitoringApprovalPanel />);
    expect(await screen.findByText('No fee changes are waiting for a decision.')).toBeTruthy();
  });
});
