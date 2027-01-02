// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import OmsguruSyncPanel from '../components/OmsguruSyncPanel';
import { fetchOmsguruSyncStatus } from '../api/client';

vi.mock('../api/client', () => ({ fetchOmsguruSyncStatus: vi.fn(), runOmsguruSync: vi.fn(), downloadOmsguruNeedsCategory: vi.fn() }));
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
});
