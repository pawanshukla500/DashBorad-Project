// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ fetchApiKeys: vi.fn(), createApiKey: vi.fn(), revokeApiKey: vi.fn(), invalidateApiReadCache: vi.fn() }));
vi.mock('../api/client', () => api);

const { default: ApiKeysPanel } = await import('../pages/ApiKeysPanel');

const key = (over = {}) => ({
  id: 7, name: 'Accounting', key_prefix: 'rck_abcdef', role: 'viewer', created_by: 'owner@example.com', created_at: '2026-12-01T00:00:00Z',
  expires_at: '2099-01-01T00:00:00Z', last_used_at: null, request_count: 1234, revoked_at: null, revoked_by: null, ...over,
});
const show = () => render(<MemoryRouter useTransitions={false}><ApiKeysPanel /></MemoryRouter>);

beforeEach(() => Object.values(api).forEach(mock => mock.mockReset()));
afterEach(cleanup);

describe('ApiKeysPanel', () => {
  it('creates a key and shows it once, with the lowest role and an expiry by default', async () => {
    api.fetchApiKeys.mockResolvedValue({ keys: [] });
    api.createApiKey.mockResolvedValue({ ...key(), key: 'rck_the-whole-key' });
    show();
    expect(await screen.findByText('No keys yet. Create one above.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('What will use it'), { target: { value: 'Accounting' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create key' }));
    expect((await screen.findByLabelText('New API key')).value).toBe('rck_the-whole-key');
    expect(api.createApiKey).toHaveBeenCalledWith({ name: 'Accounting', role: 'viewer', expiresInDays: 90 });
    fireEvent.click(screen.getByRole('button', { name: 'I have saved it' }));
    expect(screen.queryByLabelText('New API key')).toBeNull();
  });

  it('shows whether each key still works, and revokes only after a confirmation', async () => {
    api.fetchApiKeys.mockResolvedValue({ keys: [key(), key({ id: 8, name: 'Old', expires_at: '2026-01-01T00:00:00Z' }), key({ id: 9, name: 'Gone', revoked_at: '2026-12-02T00:00:00Z' })] });
    api.revokeApiKey.mockResolvedValue({});
    show();
    const row = name => screen.getByText(name).closest('tr');
    await screen.findByText('Accounting');
    expect(within(row('Accounting')).getByText('Active')).toBeTruthy();
    expect(within(row('Old')).getByText('Expired')).toBeTruthy();
    expect(within(row('Gone')).getByText('Revoked')).toBeTruthy();
    expect(within(row('Gone')).queryByRole('button')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Revoke Accounting' }));
    expect(api.revokeApiKey).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Revoke key' }));
    await waitFor(() => expect(api.revokeApiKey).toHaveBeenCalledWith(7));
  });

  it('says a failed list failed, never that there are no keys', async () => {
    api.fetchApiKeys.mockRejectedValue(Object.assign(new Error('x'), { response: { status: 503, data: { error: 'API keys are being set up.' } } }));
    show();
    expect((await screen.findByRole('alert')).textContent).toContain('API keys are being set up.');
    expect(screen.queryByText(/No keys yet/)).toBeNull();
  });
});
