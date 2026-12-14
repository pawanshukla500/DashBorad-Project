// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ fetchWorkers: vi.fn() }));
vi.mock('../api/client', () => api);

const { default: SellerHubSessionPanel } = await import('../components/SellerHubSessionPanel');

const worker = (over = {}) => ({
  id: 'w1',
  name: 'desk-pc',
  status: 'online',
  last_heartbeat: '2026-12-10T08:00:00.000Z',
  metadata: {
    arch: 'x64',
    sellerHub: {
      profileState: 'authenticated',
      checkedAt: '2026-12-10T08:00:00.000Z',
      cookieCount: 2,
      cookies: [
        { name: 'connect.sid', domain: 'seller.flipkart.com', expires: '2026-12-12T07:26:58.000Z', session: false },
        { name: 'T', domain: '.flipkart.com', expires: null, session: true }
      ],
      backfill: { total: 7, done: 2, pending: 3, running: 1, waitingSignIn: 1, failed: 0 }
    }
  },
  ...over
});

beforeEach(() => { api.fetchWorkers.mockReset(); });
afterEach(() => cleanup());

describe('SellerHubSessionPanel', () => {
  it('shows the session state, cookie names, expiries and backfill progress', async () => {
    api.fetchWorkers.mockResolvedValue({ workers: [worker()] });
    render(<SellerHubSessionPanel />);
    expect(await screen.findByText('desk-pc')).toBeTruthy();
    expect(screen.getByText('Signed in')).toBeTruthy();
    expect(screen.getByText('connect.sid')).toBeTruthy();
    expect(screen.getByText('Session cookie')).toBeTruthy();
    expect(screen.getByText(/2 of 7 dates done/)).toBeTruthy();
    expect(screen.getByText(/1 running/)).toBeTruthy();
    expect(screen.getByText(/1 waiting for sign-in/)).toBeTruthy();
  });

  it('renders no cookie value, even if one were sent', async () => {
    api.fetchWorkers.mockResolvedValue({ workers: [worker({ metadata: { sellerHub: { profileState: 'authenticated', cookieCount: 1, cookies: [{ name: 'T', domain: '.flipkart.com', value: 'SECRET-VALUE', session: true }] } } })] });
    const { container } = render(<SellerHubSessionPanel />);
    await screen.findByText('T');
    expect(container.textContent).not.toContain('SECRET-VALUE');
  });

  it('ignores workers that never reported a session and shows the empty state', async () => {
    api.fetchWorkers.mockResolvedValue({ workers: [{ id: 'w2', name: 'old', metadata: { arch: 'x64' } }] });
    render(<SellerHubSessionPanel />);
    expect(await screen.findByText(/No worker has reported a Seller Hub session yet/)).toBeTruthy();
  });

  it('shows the server error when the list cannot be loaded', async () => {
    api.fetchWorkers.mockRejectedValue(Object.assign(new Error('Request failed'), { response: { data: { error: 'Failed to list workers' } } }));
    render(<SellerHubSessionPanel />);
    expect((await screen.findByRole('alert')).textContent).toContain('Failed to list workers');
  });
});
