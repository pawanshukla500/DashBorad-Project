// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rateCardConfigHref } from '../utils/rateCardLinks';

const spies = vi.hoisted(() => ({
  fetchUsers: vi.fn(),
  createUser: vi.fn(),
  fetchMarketplaceCredentialAccounts: vi.fn(),
  saveMarketplaceAccount: vi.fn(),
  deactivateMarketplaceAccount: vi.fn(),
  updateMarketplaceAccount: vi.fn(),
}));
vi.mock('../api/client', () => new Proxy({}, {
  get(_target, name) {
    if (name === '__esModule') return true;
    if (name === 'then') return undefined;
    if (name in spies) return spies[name];
    return () => Promise.resolve({});
  },
  has: () => true,
}));
vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({ user: { role: 'admin', email: 'admin@example.test' }, changePassword: vi.fn() }),
}));

const { default: AdminCenterPage } = await import('../pages/AdminCenterPage');

// What GET /api/marketplace-accounts?include_inactive=1 returns.
const account = (id, marketplace, account_id, display_name, extra = {}) => ({
  id, marketplace, account_id, display_name, is_active: true, login_id: '', has_password: false,
  seller_id: null, portal_url: '', logo_url: '', ...extra,
});
const ACCOUNTS = [
  account(1, 'flipkart', 'default', 'Flipkart', { portal_url: 'https://seller.flipkart.com/', logo_url: 'https://cdn.example.test/fk.png' }),
  account(2, 'myntra', 'myntra_vb', 'Myntra (VB)', { seller_id: '10708' }),
  account(3, 'myntra', 'myntra_ej', 'Myntra (EJ)', { seller_id: '45833' }),
  account(9, 'flipkart', 'FK Outlet', 'FK Outlet'),
  account(10, 'jiomart', 'default', 'JioMart'),
  account(11, 'amazon', 'AMZ Old', 'AMZ Old', { is_active: false }),
  // Legacy Myntra default: protected, never offered for restore.
  account(12, 'myntra', 'default', 'Myntra', { is_active: false }),
];

let location;
function LocationProbe() {
  location = useLocation();
  return null;
}
const renderAt = url => render(
  <MemoryRouter useTransitions={false} initialEntries={[url]}>
    <AdminCenterPage />
    <LocationProbe />
  </MemoryRouter>,
);
const openAddForm = () => fireEvent.click(screen.getByRole('button', { name: 'Add account' }));
function submitAdd(marketplace, name) {
  fireEvent.change(screen.getByLabelText('Marketplace'), { target: { value: marketplace } });
  fireEvent.change(screen.getByLabelText('Account name'), { target: { value: name } });
  fireEvent.click(screen.getByRole('button', { name: 'Add' }));
}

beforeEach(() => {
  spies.fetchUsers.mockResolvedValue([]);
  spies.fetchMarketplaceCredentialAccounts.mockResolvedValue({ accounts: ACCOUNTS });
  spies.saveMarketplaceAccount.mockResolvedValue({ success: true });
  spies.deactivateMarketplaceAccount.mockResolvedValue({ success: true });
  spies.updateMarketplaceAccount.mockResolvedValue({ success: true });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('Admin → Marketplace Accounts cards', () => {
  it('adds a card for every active account no default card covers', async () => {
    renderAt('/admin-center');
    expect(await screen.findByRole('heading', { name: 'FK Outlet' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'JioMart' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'AMZ Old' })).toBeNull();
    expect(spies.fetchMarketplaceCredentialAccounts).toHaveBeenCalledWith({ includeInactive: true });
    // No logo stored: a storefront icon, never an <img> with an empty src.
    expect([...document.querySelectorAll('img')].every(img => img.getAttribute('src'))).toBe(true);
  });

  it('links each card with a Rate Cards page to its own rate card', async () => {
    renderAt('/admin-center');
    await screen.findByRole('heading', { name: 'FK Outlet' });
    expect(screen.getByRole('link', { name: 'Rate card for FK Outlet' }).getAttribute('href'))
      .toBe(rateCardConfigHref('flipkart', 'FK Outlet'));
    expect(screen.getByRole('link', { name: 'Rate card for JioMart' }).getAttribute('href'))
      .toBe(rateCardConfigHref('jiomart', 'default'));
    expect(screen.getByRole('link', { name: 'Rate card for Myntra (EJ)' }).getAttribute('href'))
      .toBe(rateCardConfigHref('myntra', 'myntra_ej'));
    expect(screen.queryByRole('link', { name: 'Rate card for Reliance Retail (AJIO)' })).toBeNull();
  });
});

describe('Add account', () => {
  it('saves the trimmed name as both account key and display name, then reloads', async () => {
    renderAt('/admin-center');
    await screen.findByRole('heading', { name: 'FK Outlet' });
    openAddForm();
    submitAdd('jiomart', '  Indo Era  ');
    await waitFor(() => expect(spies.saveMarketplaceAccount)
      .toHaveBeenCalledWith({ marketplace: 'jiomart', account_id: 'Indo Era', display_name: 'Indo Era' }));
    await waitFor(() => expect(spies.fetchMarketplaceCredentialAccounts).toHaveBeenCalledTimes(2));
  });

  it('offers no Myntra marketplace, and no Shopsy: it sells from the Flipkart accounts', async () => {
    renderAt('/admin-center');
    await screen.findByRole('heading', { name: 'FK Outlet' });
    openAddForm();
    const values = [...screen.getByLabelText('Marketplace').options].map(option => option.value);
    expect(values).toEqual(expect.arrayContaining(['flipkart', 'amazon', 'meesho', 'jiomart', 'ajio', 'cocoblu', 'shopify']));
    expect(values.filter(value => value.startsWith('myntra') || value === 'shopsy')).toEqual([]);
  });

  it('refuses blank, duplicate, reserved and malformed names without saving', async () => {
    renderAt('/admin-center');
    await screen.findByRole('heading', { name: 'FK Outlet' });
    openAddForm();
    for (const [marketplace, name, message] of [
      ['jiomart', '   ', /Enter an account name/],
      ['flipkart', 'FK Outlet', /already has an active account/],
      ['amazon', 'Default', /reserved/],
      ['jiomart', 'MYNTRA_VB', /reserved/],
      ['amazon', 'x'.repeat(129), /128 characters/],
      ['amazon', 'a\u0007b', /control characters/],
    ]) {
      submitAdd(marketplace, name);
      expect(screen.getByRole('alert').textContent).toMatch(message);
    }
    expect(spies.saveMarketplaceAccount).not.toHaveBeenCalled();
  });

  it('preselects the marketplace a Rate Cards link names', async () => {
    renderAt('/admin-center?tab=marketplace&marketplace=meesho');
    await screen.findByRole('heading', { name: 'FK Outlet' });
    openAddForm();
    expect(screen.getByLabelText('Marketplace').value).toBe('meesho');
  });
});

describe('Deactivate and restore', () => {
  it('offers Deactivate only on accounts that are not protected, and confirms first', async () => {
    renderAt('/admin-center');
    await screen.findByRole('heading', { name: 'FK Outlet' });
    // Default accounts, Myntra VB / EJ and cards without a stored row keep no button.
    expect(screen.getAllByRole('button', { name: /^Deactivate / }).map(b => b.getAttribute('aria-label')))
      .toEqual(['Deactivate FK Outlet']);

    fireEvent.click(screen.getByRole('button', { name: 'Deactivate FK Outlet' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/stored credentials are kept/)).toBeTruthy();
    expect(spies.deactivateMarketplaceAccount).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Deactivate' }));
    await waitFor(() => expect(spies.deactivateMarketplaceAccount).toHaveBeenCalledWith(9));
    await waitFor(() => expect(spies.fetchMarketplaceCredentialAccounts).toHaveBeenCalledTimes(2));
  });

  it('lists deactivated accounts with Restore', async () => {
    renderAt('/admin-center');
    const toggle = await screen.findByRole('button', { name: 'Deactivated accounts (1)' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Restore AMZ Old' }));
    await waitFor(() => expect(spies.saveMarketplaceAccount)
      .toHaveBeenCalledWith({ marketplace: 'amazon', account_id: 'AMZ Old', display_name: 'AMZ Old' }));
    await waitFor(() => expect(spies.fetchMarketplaceCredentialAccounts).toHaveBeenCalledTimes(2));
  });

  // Regression: protection is per marketplace, like the API; myntra_vb under Flipkart is an ordinary account.
  it('treats a non-Myntra account named myntra_vb or myntra_ej as an ordinary account', async () => {
    spies.fetchMarketplaceCredentialAccounts.mockResolvedValue({ accounts: [
      ...ACCOUNTS,
      account(13, 'flipkart', 'myntra_vb', 'FK VB brand'),
      account(14, 'amazon', 'myntra_ej', 'AMZ EJ brand', { is_active: false }),
    ] });
    renderAt('/admin-center');
    expect(await screen.findByRole('button', { name: 'Deactivate FK VB brand' })).toBeTruthy();
    const toggle = screen.getByRole('button', { name: 'Deactivated accounts (2)' });
    // aria-controls names the list only while it is rendered.
    expect(toggle.getAttribute('aria-controls')).toBeNull();
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-controls')).toBe('deactivated-accounts');
    fireEvent.click(screen.getByRole('button', { name: 'Restore AMZ EJ brand' }));
    await waitFor(() => expect(spies.saveMarketplaceAccount)
      .toHaveBeenCalledWith({ marketplace: 'amazon', account_id: 'myntra_ej', display_name: 'AMZ EJ brand' }));
  });
});

// Regression: closing the form or removing the clicked button dropped focus to
// <body>, and the result showed only in a banner nothing announced.
describe('focus and announcements', () => {
  const heading = () => screen.getByRole('heading', { name: 'Marketplace accounts & credentials' });

  it('Add account moves focus into the form and back to its button on close', async () => {
    renderAt('/admin-center');
    await screen.findByRole('heading', { name: 'FK Outlet' });
    const toggle = screen.getByRole('button', { name: 'Add account' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    openAddForm();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(screen.getByLabelText('Account name'));

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('form', { name: 'Add marketplace account' })).toBeNull();
    expect(document.activeElement).toBe(toggle);

    openAddForm();
    submitAdd('jiomart', 'Indo Era');
    expect((await screen.findByRole('status')).textContent).toMatch(/Account "Indo Era" added to/);
    expect(screen.queryByRole('form', { name: 'Add marketplace account' })).toBeNull();
    expect(document.activeElement).toBe(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
  });

  it('Deactivate announces the result and leaves focus on the section heading', async () => {
    renderAt('/admin-center');
    await screen.findByRole('heading', { name: 'FK Outlet' });
    spies.fetchMarketplaceCredentialAccounts.mockResolvedValue({
      accounts: ACCOUNTS.map(a => (a.id === 9 ? { ...a, is_active: false } : a)),
    });
    fireEvent.click(screen.getByRole('button', { name: 'Deactivate FK Outlet' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Deactivate' }));
    expect((await screen.findByRole('status')).textContent).toMatch('FK Outlet deactivated.');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(heading()));
  });

  it('Restore focuses the heading on success and announces a failure as an alert', async () => {
    spies.saveMarketplaceAccount.mockRejectedValueOnce({ response: { data: { error: 'Failed to save marketplace credentials' } } });
    renderAt('/admin-center');
    fireEvent.click(await screen.findByRole('button', { name: 'Deactivated accounts (1)' }));
    const restore = screen.getByRole('button', { name: 'Restore AMZ Old' });
    fireEvent.click(restore);
    expect((await screen.findByRole('alert')).textContent).toMatch('Failed to save marketplace credentials');
    expect(screen.getByRole('button', { name: 'Restore AMZ Old' }).textContent).toBe('Restore');

    spies.fetchMarketplaceCredentialAccounts.mockResolvedValue({
      accounts: ACCOUNTS.map(a => (a.id === 11 ? { ...a, is_active: true } : a)),
    });
    fireEvent.click(screen.getByRole('button', { name: 'Restore AMZ Old' }));
    expect((await screen.findByRole('status')).textContent).toMatch('AMZ Old restored.');
    expect(screen.queryByRole('alert')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(heading()));
  });
});

describe('Admin tabs follow ?tab=', () => {
  it('opens the tab the URL names', async () => {
    renderAt('/admin-center?tab=user');
    expect(await screen.findByRole('heading', { name: 'Team members' })).toBeTruthy();
  });

  it('falls back to Marketplace Accounts for an unknown tab', async () => {
    renderAt('/admin-center?tab=bogus');
    expect(await screen.findByRole('heading', { name: 'Marketplace accounts & credentials' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Marketplace accounts' })).toBeTruthy();
  });

  it('writes the clicked tab into the URL', async () => {
    renderAt('/admin-center');
    await screen.findByRole('heading', { name: 'Marketplace accounts & credentials' });
    fireEvent.click(screen.getByRole('button', { name: 'User management' }));
    expect(new URLSearchParams(location.search).get('tab')).toBe('user');
    expect(await screen.findByRole('heading', { name: 'Team members' })).toBeTruthy();
  });
});

describe('Invite user form', () => {
  it('names every field by its visible label and submits what was typed there', async () => {
    spies.createUser.mockResolvedValue({ success: true });
    renderAt('/admin-center?tab=user');
    fireEvent.click(await screen.findByRole('button', { name: /Invite user$/ }));
    fireEvent.change(screen.getByLabelText('Full name'), { target: { value: 'Test User' } });
    fireEvent.change(screen.getByLabelText('Email address'), { target: { value: 'test@example.test' } });
    fireEvent.change(screen.getByLabelText('Initial password'), { target: { value: 'Secret123' } });
    fireEvent.change(screen.getByLabelText('Permission role'), { target: { value: 'analyst' } });
    fireEvent.click(screen.getByRole('button', { name: 'Invite member' }));
    await waitFor(() => expect(spies.createUser).toHaveBeenCalledWith({
      username: 'Test User', email: 'test@example.test', password: 'Secret123', role: 'analyst',
    }));
  });
});

// Regression: these labels had no htmlFor and their inputs no id, so screen
// readers announced unnamed edit fields and a label click focused nothing.
describe('Credentials and password forms', () => {
  it('names every credentials field by its visible label and saves what was typed there', async () => {
    renderAt('/admin-center');
    let card = await screen.findByRole('heading', { name: 'FK Outlet' });
    while (!within(card).queryByRole('button', { name: /Configure credentials$/ })) card = card.parentElement;
    fireEvent.click(within(card).getByRole('button', { name: /Configure credentials$/ }));
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'FK Outlet Store' } });
    fireEvent.change(screen.getByLabelText('Seller / merchant ID'), { target: { value: 'SELLER-1' } });
    fireEvent.change(screen.getByLabelText('Login ID / username / email'), { target: { value: 'ops@example.test' } });
    fireEvent.change(screen.getByLabelText('Portal password / token'), { target: { value: 'Secret123' } });
    fireEvent.change(screen.getByLabelText('Seller portal URL'), { target: { value: 'https://seller.example.test/' } });
    fireEvent.click(screen.getByRole('button', { name: /Save credentials/ }));
    await waitFor(() => expect(spies.updateMarketplaceAccount).toHaveBeenCalledWith(9, {
      marketplace: 'flipkart', account_id: 'FK Outlet', display_name: 'FK Outlet Store', seller_id: 'SELLER-1',
      login_id: 'ops@example.test', portal_url: 'https://seller.example.test/', password: 'Secret123',
    }));
  });

  it('names the new password field on Security & audit', async () => {
    renderAt('/admin-center?tab=security');
    expect((await screen.findByLabelText('New secure password')).getAttribute('type')).toBe('password');
  });
});
