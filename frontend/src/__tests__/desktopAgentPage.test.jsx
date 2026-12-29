// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  fetchAgentStatus: vi.fn(), fetchAgentAlerts: vi.fn(), createWorkerJob: vi.fn(), cancelWorkerJob: vi.fn(),
  downloadAgentDocument: vi.fn(), fetchWorkers: vi.fn(), invalidateApiReadCache: vi.fn()
}));
vi.mock('../api/client', () => api);
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { role: 'operator' } }) }));

const { default: DesktopAgentPage } = await import('../pages/DesktopAgentPage');
const { default: AgentSignInBanner } = await import('../components/AgentSignInBanner');

const status = {
  agents: [{ id: 'pc-1', name: 'Office PC', online: false, version: '1.8.31', last_heartbeat: '2026-12-20T08:00:00.000Z', backfill: null,
    report: { nextRunAt: null, outbox: { pending: 2, oldestAt: '2026-12-20T07:00:00.000Z', lastError: 'offline' },
      accounts: [{ account: 'myntra_ej', state: 'needs_login', since: '2026-12-20T06:00:00.000Z' }] } }],
  streams: [{ marketplace: 'flipkart', seller_account: 'default', report_type: 'rate_card', last_success_at: '2026-12-18T08:00:00.000Z',
    last_attempt_at: '2026-12-20T08:00:00.000Z', last_status: 'failed', last_error: 'Seller Hub timed out',
    missing: [{ from: '2026-12-19', to: '2026-12-20', days: 2 }] },
    { marketplace: 'myntra_ej', seller_account: 'myntra_ej', report_type: 'myntra_logistics', last_status: 'success', missing: null }],
  jobs: { pending: [{ id: 5, marketplace: 'shopsy', seller_account: 'default', status: 'queued', created_at: '2026-12-20T08:00:00.000Z' },
    { id: 6, marketplace: 'myntra', seller_account: 'myntra_vb', status: 'queued', created_at: '2026-12-20T08:00:00.000Z' }], failed: [] },
  runs: [], failedRuns: [], versions: [], documents: []
};

beforeEach(() => {
  api.fetchAgentStatus.mockResolvedValue(status);
  api.createWorkerJob.mockResolvedValue({ success: true });
  api.fetchWorkers.mockResolvedValue({ workers: [] });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const renderPage = () => render(<MemoryRouter useTransitions={false}><DesktopAgentPage /></MemoryRouter>);

describe('Desktop Agent page', () => {
  it('shows offline state, the sign-in needed, unsent results, missed dates and the last error', async () => {
    renderPage();
    expect(await screen.findByText('Office PC')).toBeTruthy();
    expect(screen.getByText('Offline')).toBeTruthy();
    expect(screen.getByText(/sign-in needed since/)).toBeTruthy();
    expect(screen.getByText(/2 results are waiting/)).toBeTruthy();
    expect(screen.getByText('2026-12-19 to 2026-12-20 (2 days)')).toBeTruthy();
    expect(screen.getByText('Not tracked')).toBeTruthy();
    expect(screen.getByText('Seller Hub timed out')).toBeTruthy();
  });

  it('asks the agent to sync one account, and not one that already has a job waiting', async () => {
    renderPage();
    const buttons = await screen.findAllByRole('button', { name: /^Sync now \S/ });
    // Flipkart and Myntra EJ can be asked. Shopsy is queued, and so is VB, by a job filed under 'myntra'.
    expect(buttons).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: /^Queued \S/ }).map(button => button.disabled)).toEqual([true, true]);
    fireEvent.click(buttons[1]);
    await waitFor(() => expect(api.createWorkerJob).toHaveBeenCalledOnce());
    expect(api.createWorkerJob.mock.calls[0][0]).toMatchObject({ marketplace: 'myntra_ej', seller_account: 'myntra_ej', job_type: 'RATE_CARD_SCRAPE' });
  });

  it('queues a new job when this minute\'s job has already failed', async () => {
    api.createWorkerJob.mockResolvedValueOnce({ success: true, existing: true, job: { id: 9, status: 'failed' } });
    renderPage();
    fireEvent.click((await screen.findAllByRole('button', { name: /^Sync now \S/ }))[0]);
    await waitFor(() => expect(api.createWorkerJob).toHaveBeenCalledTimes(2));
    expect(api.createWorkerJob.mock.calls[1][0].idempotency_key).toBe(`${api.createWorkerJob.mock.calls[0][0].idempotency_key}:after-9`);
  });

  it('tucks away failures a later sync recovered from, and keeps newer ones in view', async () => {
    const failed = (id, completed_at, error_message) => ({ id, marketplace: 'flipkart', seller_account: 'default', completed_at, error_message });
    api.fetchAgentStatus.mockResolvedValue({ ...status, jobs: { pending: [], failed: [
      failed(1, '2026-12-17T08:00:00.000Z', 'old sign-in error'), failed(2, '2026-12-19T08:00:00.000Z', 'new timeout')] } });
    renderPage();
    expect(await screen.findByText('new timeout')).toBeTruthy();
    expect(screen.queryByText('old sign-in error')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show 1 earlier failure already recovered' }));
    expect(screen.getByText('old sign-in error')).toBeTruthy();
  });

  it('shows a failed load as an error, never as an empty agent', async () => {
    api.fetchAgentStatus.mockRejectedValue(Object.assign(new Error('boom'), { response: { status: 500, data: { error: 'Agent status failed' } } }));
    renderPage();
    expect(await screen.findByText('Agent status failed')).toBeTruthy();
    expect(screen.queryByText(/No desktop agent has reported/)).toBeNull();
  });
});

describe('sign-in banner', () => {
  it('names the account that needs a sign-in, and stays hidden otherwise', async () => {
    api.fetchAgentAlerts.mockResolvedValue({ signInRequired: [{ account: 'myntra_vb', worker: 'Office PC' }] });
    render(<MemoryRouter useTransitions={false}><AgentSignInBanner canOpen /></MemoryRouter>);
    expect((await screen.findByRole('alert')).textContent).toContain('Myntra VB Export (on Office PC)');
    cleanup();
    api.fetchAgentAlerts.mockResolvedValue({ signInRequired: [] });
    render(<MemoryRouter useTransitions={false}><AgentSignInBanner /></MemoryRouter>);
    await waitFor(() => expect(api.fetchAgentAlerts).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
