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
    if (name === 'fetchAmazonPublishedRateCard') return () => new Promise(() => {}); // the published-card panel has its own test
    if (name === 'fetchMarketplaceAccounts') {
      return marketplace => new Promise(resolve => pending.push({ marketplace, resolve }));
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

  it('only picks accounts and links to Admin → Marketplace Accounts to manage them', async () => {
    render(
      <MemoryRouter useTransitions={false} initialEntries={['/rate-card-config?marketplace=flipkart&account=default']}>
        <RateCardConfigPage />
        <LocationProbe />
      </MemoryRouter>,
    );
    await waitFor(() => expect(pending.some(p => p.marketplace === 'flipkart')).toBe(true));
    await act(async () => {
      pending.find(p => p.marketplace === 'flipkart').resolve({ accounts: [
        { account_id: 'default', display_name: 'Default' },
        { account_id: 'FK Outlet', display_name: 'FK Outlet' },
      ] });
    });

    expect(screen.getByRole('button', { name: /FK Outlet/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Add (Account|Myntra account)/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /^×$|Remove/ })).toBeNull();
    expect(screen.queryByTitle(/Remove/)).toBeNull();
    expect(screen.getByRole('link', { name: /Manage accounts/ }).getAttribute('href'))
      .toBe('/admin-center?tab=marketplace&marketplace=flipkart');
  });

  it('links a Myntra account to Marketplace Accounts without preselecting a marketplace', async () => {
    render(
      <MemoryRouter useTransitions={false} initialEntries={['/rate-card-config?marketplace=myntra_ej&account=myntra_ej']}>
        <RateCardConfigPage />
      </MemoryRouter>,
    );
    await waitFor(() => expect(pending.some(p => p.marketplace === 'myntra_ej')).toBe(true));
    await act(async () => {
      pending.find(p => p.marketplace === 'myntra_ej').resolve({ accounts: [{ account_id: 'myntra_ej', display_name: 'Myntra (EJ)' }] });
    });
    expect(screen.getByRole('link', { name: /Manage accounts/ }).getAttribute('href')).toBe('/admin-center?tab=marketplace');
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
