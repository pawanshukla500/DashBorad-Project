// @vitest-environment jsdom
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rateCardConfigHref, rateCardSelectionFromParams, withRateCardSelection } from '../utils/rateCardLinks';

const MARKETPLACES = [
  { id: 'flipkart' },
  { id: 'amazon' },
  { id: 'myntra_vb', defaultAccount: 'myntra_vb' },
  { id: 'myntra_ej', defaultAccount: 'myntra_ej' },
];
const at = query => rateCardSelectionFromParams(new URLSearchParams(query), MARKETPLACES);

// Account ids are free text (Admin → Marketplace Accounts stores what was typed).
const FREE_TEXT_ACCOUNTS = [
  'VB Exports',
  'Indo Era',
  'A&B (North) / West #2',
  'a=b+c?d%20e',
  'इंडो एरा',
  'x'.repeat(128), // the longest id the account API accepts
];

describe('rateCardSelectionFromParams', () => {
  it('opens the linked marketplace and account', () => {
    expect(at('marketplace=amazon&account=amz_main')).toEqual({ marketplace: 'amazon', sellerAccount: 'amz_main' });
    expect(at('marketplace=Amazon')).toEqual({ marketplace: 'amazon', sellerAccount: 'default' });
  });

  it('maps a Myntra channel link to the right Myntra account', () => {
    expect(at('marketplace=myntra&account=myntra_ej')).toEqual({ marketplace: 'myntra_ej', sellerAccount: 'myntra_ej' });
    expect(at('marketplace=myntra&account=default')).toEqual({ marketplace: 'myntra_vb', sellerAccount: 'myntra_vb' });
    expect(at('marketplace=myntra_ej')).toEqual({ marketplace: 'myntra_ej', sellerAccount: 'myntra_ej' });
    // An account picked on the page for a Myntra marketplace is kept.
    expect(at('marketplace=myntra_vb&account=vb_outlet')).toEqual({ marketplace: 'myntra_vb', sellerAccount: 'vb_outlet' });
  });

  it('falls back to the first marketplace for unknown input', () => {
    expect(at('')).toEqual({ marketplace: 'flipkart', sellerAccount: 'default' });
    expect(at('marketplace=nope&account=x')).toEqual({ marketplace: 'flipkart', sellerAccount: 'default' });
  });

  // Regression: a [A-Za-z0-9_.-]{1,64} whitelist dropped real account ids, so
  // clicking such an account on Rate Cards left the page on "default".
  it('reads back every free-text account id the page writes', () => {
    for (const account of FREE_TEXT_ACCOUNTS) {
      const written = withRateCardSelection(new URLSearchParams('tab=x'), 'amazon', account);
      const reloaded = new URLSearchParams(written.toString());
      expect(rateCardSelectionFromParams(reloaded, MARKETPLACES)).toEqual({ marketplace: 'amazon', sellerAccount: account });
      expect(reloaded.get('tab')).toBe('x');
    }
    expect(at('marketplace=amazon&account=bad%20account!')).toEqual({ marketplace: 'amazon', sellerAccount: 'bad account!' });
  });

  it('rejects control characters and absurd lengths', () => {
    for (const account of ['a\u0000b', 'line\nbreak', 'tab\there', 'del\u007f', 'c1\u0085', 'x'.repeat(257)]) {
      const params = withRateCardSelection(new URLSearchParams(), 'amazon', account);
      expect(rateCardSelectionFromParams(params, MARKETPLACES)).toEqual({ marketplace: 'amazon', sellerAccount: 'default' });
    }
    expect(at(`marketplace=amazon&account=${'x'.repeat(256)}`).sellerAccount).toBe('x'.repeat(256));
  });
});

describe('rateCardConfigHref', () => {
  it('builds a link that survives spaces, & and # in the account id', () => {
    for (const account of FREE_TEXT_ACCOUNTS) {
      const href = rateCardConfigHref('amazon', account);
      const url = new URL(href, 'https://app.example.test');
      expect(url.pathname).toBe('/rate-card-config');
      expect(url.hash).toBe('');
      expect(rateCardSelectionFromParams(url.searchParams, MARKETPLACES)).toEqual({ marketplace: 'amazon', sellerAccount: account });
    }
  });

  it('leaves the account out when none is chosen', () => {
    expect(rateCardConfigHref('myntra')).toBe('/rate-card-config?marketplace=myntra');
    expect(rateCardConfigHref('myntra', 'myntra_ej')).toBe('/rate-card-config?marketplace=myntra&account=myntra_ej');
    // No marketplace: the Rate Cards page itself.
    expect(rateCardConfigHref('')).toBe('/rate-card-config');
    expect(rateCardConfigHref()).toBe('/rate-card-config');
  });

  it('gives no link for a marketplace without a Rate Cards page', () => {
    expect(rateCardConfigHref('zepto')).toBeNull();
    expect(rateCardConfigHref('cocoblu', 'main')).toBeNull();
    expect(rateCardConfigHref('Amazon')).toBe('/rate-card-config?marketplace=amazon');
    expect(rateCardConfigHref('shopsy')).toBe('/rate-card-config?marketplace=shopsy');
  });
});

// ── Payment Check header link vs the Myntra panel ─────────────────────────
const api = vi.hoisted(() => ({
  backfillMyntraOrders: vi.fn(),
  downloadMpInvoiceTemplate: vi.fn(),
  fetchAllMpInvoices: vi.fn(),
  fetchMarketplaceAccounts: vi.fn(),
  fetchMpConfig: vi.fn(),
  fetchMpInvoices: vi.fn(),
  fetchMpLedger: vi.fn(),
  fetchMpLedgerSummary: vi.fn(),
  fetchMyntraMonthlySummary: vi.fn(),
  fetchNonOrderDeductions: vi.fn(),
  fetchRateCardConfigStatus: vi.fn(),
  fetchReconciliationItems: vi.fn(),
  fetchReconciliationSummary: vi.fn(),
  fetchSkuSettlementBenchmark: vi.fn(),
  invalidateApiReadCache: vi.fn(),
  sendSkuSettlementBenchmarkNotification: vi.fn(),
  uploadMpInvoices: vi.fn(),
}));

vi.mock('../api/client', () => api);
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { role: 'admin', email: 'admin@example.test' } }) }));
// Only the Myntra panel matters here; the other channel panels are stubbed.
vi.mock('../pages/AmazonReconciliationPanel', () => ({ AmazonReconciliationPanel: () => null }));
vi.mock('../pages/FeeAuditPanel', () => ({ FeeAuditPanel: () => null }));
vi.mock('../pages/MeeshoReconciliationPanel', () => ({ MeeshoReconciliationPanel: () => null }));

const { default: PaymentReconciliationPage } = await import('../pages/PaymentReconciliationPage');

const headerLinkHref = () => screen.getByRole('link', { name: /Configure Rate Cards/ }).getAttribute('href');

describe('Payment Check rate-card link', () => {
  beforeEach(() => {
    api.fetchMpConfig.mockResolvedValue([]);
    api.fetchMarketplaceAccounts.mockResolvedValue({ accounts: [] });
    api.fetchReconciliationSummary.mockResolvedValue({});
    api.fetchMyntraMonthlySummary.mockResolvedValue({ data: [] });
    api.fetchReconciliationItems.mockResolvedValue({ data: [], total: 0 });
    api.fetchNonOrderDeductions.mockResolvedValue({ myntraNod: [], myntraNodSummary: {} });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  // Regression: the panel kept its own account and came back as 'All
  // Accounts' after a tab switch, while the header still linked the EJ card.
  it('keeps the Myntra panel and the header link on the same account across a tab switch', async () => {
    render(createElement(MemoryRouter, { useTransitions: false }, createElement(PaymentReconciliationPage)));

    fireEvent.click(await screen.findByRole('button', { name: 'Myntra' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Myntra (EJ)' }));
    expect(screen.getByRole('button', { name: 'Myntra (EJ)', pressed: true })).toBeTruthy();
    expect(headerLinkHref()).toBe('/rate-card-config?marketplace=myntra&account=myntra_ej');

    fireEvent.click(screen.getByRole('button', { name: 'Amazon' }));
    expect(screen.queryByRole('button', { name: 'Myntra (EJ)' })).toBeNull();
    expect(headerLinkHref()).toBe('/rate-card-config?marketplace=amazon');

    api.fetchReconciliationSummary.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Myntra' }));
    // The remounted panel shows, and loads, the account the link opens.
    expect(await screen.findByRole('button', { name: 'Myntra (EJ)', pressed: true })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'All accounts', pressed: false })).toBeTruthy();
    expect(headerLinkHref()).toBe('/rate-card-config?marketplace=myntra&account=myntra_ej');
    await waitFor(() => expect(api.fetchReconciliationSummary).toHaveBeenCalledWith({ marketplace: 'myntra', sellerAccount: 'myntra_ej' }));

    // Back to all accounts: the link drops the account (default VB card).
    fireEvent.click(screen.getByRole('button', { name: 'All accounts' }));
    expect(screen.getByRole('button', { name: 'All accounts', pressed: true })).toBeTruthy();
    expect(headerLinkHref()).toBe('/rate-card-config?marketplace=myntra');
  });
});
