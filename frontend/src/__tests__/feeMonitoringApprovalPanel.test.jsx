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

  it('says so when nothing is waiting', async () => {
    api.fetchFeeMonitoringRuns.mockResolvedValue({ runs: [] });
    render(<FeeMonitoringApprovalPanel />);
    expect(await screen.findByText('No fee changes are waiting for a decision.')).toBeTruthy();
  });
});
