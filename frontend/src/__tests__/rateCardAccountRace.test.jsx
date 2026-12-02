// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Every API helper resolves to an empty payload, except the account list,
// which the test resolves by hand to reproduce a slow response.
const pending = vi.hoisted(() => []);
vi.mock('../api/client', () => new Proxy({}, {
  get(_target, name) {
    if (name === '__esModule') return true;
    if (name === 'then') return undefined;
    if (name === 'fetchMarketplaceAccounts') {
      return marketplace => new Promise(resolve => pending.push({ marketplace, resolve }));
    }
    if (name === 'createMarketplaceAccount') {
      return body => new Promise(resolve => pending.push({ create: body, resolve }));
    }
    return () => Promise.resolve({ rows: [], accounts: [], versions: [], categories: [], coverage: {} });
  },
  has: () => true,
}));
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { role: 'admin', email: 'a@example.test' } }) }));

const { default: RateCardConfigPage } = await import('../pages/RateCardConfigPage');

let location;
function LocationProbe() {
  location = useLocation();
  return null;
}

afterEach(() => { cleanup(); pending.length = 0; });

describe('Rate Cards account strip', () => {
  it('ignores a slow account list for the marketplace the user already left', async () => {
    render(
      <MemoryRouter useTransitions={false} initialEntries={['/rate-card-config?marketplace=flipkart&account=default']}>
        <RateCardConfigPage />
        <LocationProbe />
      </MemoryRouter>,
    );
    await waitFor(() => expect(pending.some(p => p.marketplace === 'flipkart')).toBe(true));
    const slowFlipkart = pending.find(p => p.marketplace === 'flipkart');

    fireEvent.click(screen.getByRole('button', { name: /Amazon/ }));
    await waitFor(() => expect(new URLSearchParams(location.search).get('marketplace')).toBe('amazon'));
    await waitFor(() => expect(pending.some(p => p.marketplace === 'amazon')).toBe(true));
    const amazon = pending.find(p => p.marketplace === 'amazon');

    // Amazon answers first, then the stale Flipkart request finishes.
    await act(async () => { amazon.resolve({ accounts: [{ account_id: 'default', display_name: 'Default' }] }); });
    await act(async () => { slowFlipkart.resolve({ accounts: [{ account_id: 'fk_second', display_name: 'FK Second' }] }); });

    const params = new URLSearchParams(location.search);
    expect(params.get('marketplace')).toBe('amazon');
    expect(params.get('account')).toBe('default');
  });

  it('ignores the reload of an account added on the marketplace the user already left', async () => {
    render(
      <MemoryRouter useTransitions={false} initialEntries={['/rate-card-config?marketplace=flipkart&account=default']}>
        <RateCardConfigPage />
        <LocationProbe />
      </MemoryRouter>,
    );
    await waitFor(() => expect(pending.some(p => p.marketplace === 'flipkart')).toBe(true));
    await act(async () => { pending.find(p => p.marketplace === 'flipkart').resolve({ accounts: [{ account_id: 'default', display_name: 'Default' }] }); });

    // Start adding an account on Flipkart; the create call stays in flight.
    fireEvent.click(screen.getByRole('button', { name: /Add Account/ }));
    fireEvent.change(screen.getByPlaceholderText(/Account name/), { target: { value: 'FK Outlet' } });
    fireEvent.keyDown(screen.getByPlaceholderText(/Account name/), { key: 'Enter' });
    await waitFor(() => expect(pending.some(p => p.create)).toBe(true));
    const create = pending.find(p => p.create);

    fireEvent.click(screen.getByRole('button', { name: /Amazon/ }));
    await waitFor(() => expect(pending.some(p => p.marketplace === 'amazon')).toBe(true));
    await act(async () => { pending.find(p => p.marketplace === 'amazon').resolve({ accounts: [{ account_id: 'default', display_name: 'Default' }] }); });
    const flipkartLoadsBefore = pending.filter(p => p.marketplace === 'flipkart').length;

    // The Flipkart create finishes after the switch: its reload must not run.
    await act(async () => { create.resolve({ ok: true }); });
    expect(pending.filter(p => p.marketplace === 'flipkart')).toHaveLength(flipkartLoadsBefore);
    expect(new URLSearchParams(location.search).get('marketplace')).toBe('amazon');
  });

  it('ignores an old response that lands after the switch renders but before the new request starts', async () => {
    render(
      <MemoryRouter useTransitions={false} initialEntries={['/rate-card-config?marketplace=flipkart&account=default']}>
        <RateCardConfigPage />
        <LocationProbe />
      </MemoryRouter>,
    );
    await waitFor(() => expect(pending.some(p => p.marketplace === 'flipkart')).toBe(true));
    const slowFlipkart = pending.find(p => p.marketplace === 'flipkart');

    // The click and the stale response settle in the same tick, so the
    // response can arrive between the new render and its effect.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Amazon/ }));
      slowFlipkart.resolve({ accounts: [{ account_id: 'fk_second', display_name: 'FK Second' }] });
    });
    const params = new URLSearchParams(location.search);
    expect(params.get('marketplace')).toBe('amazon');
    expect(params.get('account')).not.toBe('fk_second');
  });
});
