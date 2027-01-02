// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import OmsguruSyncPanel from '../components/OmsguruSyncPanel';
import { fetchOmsguruListings, fetchOmsguruSyncStatus } from '../api/client';

vi.mock('../api/client', () => ({ fetchOmsguruSyncStatus: vi.fn(), runOmsguruSync: vi.fn(), downloadOmsguruNeedsCategory: vi.fn(), fetchOmsguruListings: vi.fn() }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const ok = { id: 1, status: 'ok', finished_at: '2027-01-02T10:00:00Z', summary: { added: 12, ordersLinked: 30, needsCategory: 4, conflicts: 1 } };

describe('OMSGuru sync panel', () => {
  it('shows the last run and offers the fix-up file and a run to an operator', async () => {
    fetchOmsguruSyncStatus.mockResolvedValue({ enabled: true, credentialsConfigured: true, runs: [ok] });
    render(<OmsguruSyncPanel canRun />);
    expect(await screen.findByText(/mappings added/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Download SKUs to fix' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sync now' }).disabled).toBe(false);
  });

  it('never shows figures when the status fails', async () => {
    fetchOmsguruSyncStatus.mockRejectedValue({ response: { status: 500, data: { error: 'boom' } } });
    render(<OmsguruSyncPanel canRun={false} />);
    expect((await screen.findByRole('alert')).textContent).toContain('boom');
    expect(screen.queryByText(/No run has finished|mappings added/)).toBeNull();
  });

  it('shows counts per marketplace and each listing with its VB EXPORT SKU', async () => {
    const summary = { ...ok.summary, marketplaces: [{ marketplace: 'meesho', listings: 2, linked: 1 }] };
    fetchOmsguruSyncStatus.mockResolvedValue({ enabled: true, credentialsConfigured: true, runs: [{ ...ok, summary }] });
    fetchOmsguruListings.mockResolvedValue({ total: 2, page: 1, pageSize: 50, data: [
      { row_id: 1, marketplace: 'meesho', account_name: 'Acc', listing_id: '55_S', seller_sku: 'AB-1_S', vb_export_sku: 'EJ-1_S' },
      { row_id: 2, marketplace: 'meesho', account_name: 'Acc', listing_id: '56_S', seller_sku: 'AB-2_S', vb_export_sku: null },
    ] });
    render(<OmsguruSyncPanel canRun={false} />);
    expect(await screen.findByText('1 of 2 mapped')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show listings' }));
    expect(await screen.findByText('EJ-1_S')).toBeTruthy();
    expect(screen.getByText('55_S')).toBeTruthy();
    expect(screen.getByText('Not mapped')).toBeTruthy();
  });
});
