// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Commission tab has one active generic row for kurta; gown has none, and
// Ethnic Junction is sold on gown without a commission row (brand gap).
const COMMISSION_ROW = {
  id: '1', category: 'kurta', brand_name: '', price_min: 0, price_max: 999999,
  rate: 0.14, start_date: '2026-01-01', end_date: null,
};

const hoisted = vi.hoisted(() => ({ savePeriodCalls: 0 }));

vi.mock('../api/client', () => new Proxy({}, {
  get(_target, name) {
    if (name === 'saveRateCardPeriod') {
      return () => { hoisted.savePeriodCalls += 1; return Promise.resolve({ success: true }); };
    }
    if (name === '__esModule') return true;
    if (name === 'then') return undefined;
    if (name === 'fetchMarketplaceAccounts') {
      return () => Promise.resolve({ accounts: [{ account_id: 'default', display_name: 'Default' }] });
    }
    if (name === 'fetchRateCardConfig') {
      return type => Promise.resolve({ rows: type === 'commission' ? [COMMISSION_ROW] : [] });
    }
    if (name === 'fetchRateCardCategoryList') {
      return () => Promise.resolve({
        categories: ['kurta', 'gown'],
        brands: ['Ethnic Junction'],
        brandGaps: { gown: ['Ethnic Junction'] },
      });
    }
    if (name === 'fetchFilters') {
      return () => Promise.resolve({ brands: ['Ethnic Junction'] });
    }
    if (name === 'fetchFeeMonitoringRuns') {
      return () => Promise.resolve({
        runs: [
          { id: 'r1', status: 'anomalies_detected' },
          { id: 'r2', status: 'anomalies_detected' },
          { id: 'r3', status: 'applied' },
        ],
      });
    }
    if (name === 'checkCategoryRateCard') {
      return () => Promise.resolve({
        success: true, category: 'gown', isConfiguredInDb: false, synced: false, changesCount: 0,
        rates: {
          commissionsCount: 0, fixedFeesCount: 0, reverseShippingCount: 1,
          data: { commissions: [], fixedFees: [], reverseShipping: [{ local_fee: 102 }] },
        },
      });
    }
    return () => Promise.resolve({ rows: [], accounts: [], versions: [], categories: [], jobs: [], events: [], workers: [] });
  },
  has: () => true,
}));
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { role: 'admin', email: 'a@example.test' } }) }));

const { default: RateCardConfigPage } = await import('../pages/RateCardConfigPage');

function renderPage() {
  return render(
    <MemoryRouter useTransitions={false} initialEntries={['/rate-card-config?marketplace=flipkart&account=default']}>
      <RateCardConfigPage />
    </MemoryRouter>,
  );
}

afterEach(() => { cleanup(); });

describe('Rate Card tabs', () => {
  it('shows a 14% commission as "14%", not "14.%", and brand-gap chips for missing categories', async () => {
    renderPage();
    expect(await screen.findByText('14%')).toBeTruthy();
    expect(screen.queryByText('14.%')).toBeNull();
    expect(await screen.findByText('Ethnic Junction')).toBeTruthy();
  });

  it('keeps a typed multi-brand as a chip instead of dropping it', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Add Rate Period' }));
    const input = await screen.findByPlaceholderText('All brands (generic rate)');
    fireEvent.change(input, { target: { value: 'Zudio' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.getByText('Zudio')).toBeTruthy());
  });

  it('does not add the partial search text after selecting a listed brand', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Add Rate Period' }));
    const input = await screen.findByPlaceholderText('All brands (generic rate)');
    fireEvent.change(input, { target: { value: 'Eth' } });
    fireEvent.focus(input);
    fireEvent.click(await screen.findByRole('button', { name: /Ethnic Junction/ }));
    fireEvent.mouseDown(document.body);
    await waitFor(() => expect(screen.queryByText('Eth', { exact: true })).toBeNull());
    // Two "Ethnic Junction" texts: the coverage brand-gap chip behind the
    // drawer, and the one selected chip — no third chip for the partial text.
    expect(screen.getAllByText('Ethnic Junction')).toHaveLength(2);
  });

  it('puts fee tabs before ops panels, one Account label, and no emoji icons', async () => {
    const { container } = renderPage();
    await screen.findByText('14%');
    const tabs = container.querySelector('#fee-type-tabs');
    const automation = screen.getByText(/Flipkart Live Rate Card Automation/);
    // DOCUMENT_POSITION_FOLLOWING (4): automation panel renders after the tabs.
    expect(tabs.compareDocumentPosition(automation) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getAllByText('Account:')).toHaveLength(1);
    // Exercise the Flipkart inspection result (reverse-shipping card) too.
    fireEvent.change(await screen.findByPlaceholderText(/Check ANY category/), { target: { value: 'gown' } });
    fireEvent.click(await screen.findByRole('button', { name: /Inspect Rates/ }));
    expect(await screen.findByText(/Reverse Shipping Slabs/)).toBeTruthy();
    // Open the drawer too: its header and screenshot section must stay emoji-free.
    fireEvent.click(await screen.findByRole('button', { name: 'Add Rate Period' }));
    expect(container.textContent).not.toMatch(/🛒|🛍️|👗|💰|🏷️|💳|📦|🏢|💡|✨|💾|🔍|⚡|🚚/);
  });

  it('filters category cards by the search box, case-insensitively', async () => {
    renderPage();
    expect(await screen.findByRole('heading', { name: 'kurta' })).toBeTruthy();
    const search = screen.getByLabelText('Search categories');
    fireEvent.change(search, { target: { value: 'gown' } });
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'kurta' })).toBeNull());
    expect(screen.getByText(/No categories match/)).toBeTruthy();
    fireEvent.change(search, { target: { value: 'KUR' } });
    await waitFor(() => expect(screen.getByRole('heading', { name: 'kurta' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Clear category search' }));
    await waitFor(() => expect(search.value).toBe(''));
  });

  it('shows a header badge counting only pending fee approvals', async () => {
    renderPage();
    expect(await screen.findByRole('button', { name: /2 fee changes awaiting approval/ })).toBeTruthy();
  });

  it('describes franchise fee as optional in the coverage panel', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Franchise Fee/ }));
    expect(await screen.findByText(/Franchise Fee is optional — add rows only/)).toBeTruthy();
    expect(screen.queryByText(/Missing franchise fee defaults to zero/)).toBeNull();
  });

  it('previews before saving and only saves on confirm', async () => {
    hoisted.savePeriodCalls = 0;
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /New Rate Period/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Save Rate Period/ }));
    expect(await screen.findByText('Preview before saving')).toBeTruthy();
    expect(screen.getByText(/Auto-close on: the previous open rate ends/)).toBeTruthy();
    expect(hoisted.savePeriodCalls).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: /Confirm save/ }));
    await waitFor(() => expect(hoisted.savePeriodCalls).toBe(1));
  });

  it('keeps the typed brand visible when the brand field is focused again', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Franchise Fee/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Add First Rate Period/ }));
    const input = await screen.findByPlaceholderText('Pick or type brand…');
    fireEvent.change(input, { target: { value: 'Ethnic' } });
    fireEvent.mouseDown(document.body);
    fireEvent.focus(input);
    await waitFor(() => expect(input.value).toBe('Ethnic'));
  });
});
