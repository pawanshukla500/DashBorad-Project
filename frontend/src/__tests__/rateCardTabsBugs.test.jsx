// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Commission tab has one active generic row for kurta; gown has none, and
// Ethnic Junction is sold on gown without a commission row (brand gap).
const COMMISSION_ROW = {
  id: '1', category: 'kurta', brand_name: '', price_min: 0, price_max: 999999,
  rate: 0.14, start_date: '2026-01-01', end_date: null,
};

const hoisted = vi.hoisted(() => ({ savePeriodCalls: 0, configCalls: [] }));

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
      return (type, marketplace) => { hoisted.configCalls.push(marketplace); return Promise.resolve({ rows: type === 'commission' ? [COMMISSION_ROW] : [] }); };
    }
    if (name === 'fetchRateCardCategoryList') {
      return () => Promise.resolve({
        categories: ['kurta', 'gown'],
        brands: ['Ethnic Junction'],
        brandGaps: { gown: ['Ethnic Junction'] },
      });
    }
    if (name === 'fetchAmazonPublishedRateCard') {
      return () => Promise.resolve({
        source: { url: 'https://sell.amazon.in/fees-and-pricing' },
        feeCategories: [], stepLevels: [], categories: [], loadedRules: 0, unlinked: { skus: 0, orders: 0 },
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

function renderPage(marketplace = 'flipkart') {
  return render(
    <MemoryRouter useTransitions={false} initialEntries={[`/rate-card-config?marketplace=${marketplace}&account=default`]}>
      <RateCardConfigPage />
    </MemoryRouter>,
  );
}

afterEach(() => { cleanup(); });

describe('One rate card per marketplace', () => {
  it('shows Amazon only its own editor: no generic fee tabs, gaps, versions or requests', async () => {
    hoisted.configCalls.length = 0;
    renderPage('amazon');
    expect(await screen.findByRole('group', { name: 'Amazon rate card view' })).toBeTruthy();
    expect(document.getElementById('fee-type-tabs')).toBeNull();
    expect(screen.queryByText(/missing configs by fee type/)).toBeNull();
    expect(screen.queryByText(/defaults to zero/)).toBeNull();
    expect(hoisted.configCalls).toEqual([]);
  });

  it('offers Shopsy as a Flipkart selling framework, not as a channel', async () => {
    renderPage('shopsy');
    const frameworks = await screen.findByRole('group', { name: 'Flipkart selling framework' });
    expect(within(frameworks).getByRole('button', { name: 'Shopsy rates', pressed: true })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Shopsy.*Active channel/ })).toBeNull();
    hoisted.configCalls.length = 0;
    fireEvent.click(within(frameworks).getByRole('button', { name: 'Flipkart rates' }));
    await waitFor(() => expect(hoisted.configCalls).toContain('flipkart'));
  });
});

describe('Rate Card tabs', () => {
  it('shows a 14% commission as "14%", not "14.%", and brand-gap chips for missing categories', async () => {
    renderPage();
    expect(await screen.findByText('14%')).toBeTruthy();
    expect(screen.queryByText('14.%')).toBeNull();
    expect(await screen.findByText('Ethnic Junction')).toBeTruthy();
  });

  it('lists a category as missing commission only when no row covers it', async () => {
    renderPage();
    await screen.findByText('14%');
    // gown has no row at all; kurta is covered.
    expect(await screen.findByText(/^1 category missing Commission/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Close/ })).toBeNull();
  });

  it('keeps a typed multi-brand as a chip instead of dropping it', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Add rate period' }));
    const input = await screen.findByPlaceholderText('All brands (generic rate)');
    fireEvent.change(input, { target: { value: 'Zudio' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.getByText('Zudio')).toBeTruthy());
  });

  it('does not add the partial search text after selecting a listed brand', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Add rate period' }));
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
    const automation = screen.getByText(/Flipkart live rate card automation/);
    // DOCUMENT_POSITION_FOLLOWING (4): automation panel renders after the tabs.
    expect(tabs.compareDocumentPosition(automation) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getAllByText('Account:')).toHaveLength(1);
    // Exercise the Flipkart inspection result (reverse-shipping card) too.
    fireEvent.change(await screen.findByPlaceholderText(/Check any category/), { target: { value: 'gown' } });
    fireEvent.click(await screen.findByRole('button', { name: /Inspect rates/ }));
    expect(await screen.findByText(/Reverse shipping slabs/)).toBeTruthy();
    // Open the drawer too: its header and screenshot section must stay emoji-free.
    fireEvent.click(await screen.findByRole('button', { name: 'Add rate period' }));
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
    fireEvent.click(await screen.findByRole('button', { name: /Franchise fee/ }));
    expect(await screen.findByText(/Franchise fee is optional — add rows only/)).toBeTruthy();
    expect(screen.queryByText(/Missing franchise fee defaults to zero/)).toBeNull();
  });

  it('previews before saving and only saves on confirm', async () => {
    hoisted.savePeriodCalls = 0;
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /New rate period/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Save rate period/ }));
    expect(await screen.findByText('Preview before saving')).toBeTruthy();
    expect(screen.getByText(/Auto-close on: the previous open rate ends/)).toBeTruthy();
    expect(hoisted.savePeriodCalls).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: /Confirm save/ }));
    await waitFor(() => expect(hoisted.savePeriodCalls).toBe(1));
  });

  it('accepts a one-day rate period and rejects an end date before the start', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /New rate period/ }));
    const from = await screen.findByLabelText(/Effective from/);
    const end = screen.getByLabelText(/End date/);
    fireEvent.change(from, { target: { value: '2026-03-01' } });
    fireEvent.change(end, { target: { value: '2026-02-28' } });
    fireEvent.click(screen.getByRole('button', { name: /Save rate period/ }));
    expect(await screen.findByText('End date cannot be before the effective from date')).toBeTruthy();
    expect(screen.queryByText('Preview before saving')).toBeNull();

    fireEvent.change(end, { target: { value: '2026-03-01' } });
    fireEvent.click(screen.getByRole('button', { name: /Save rate period/ }));
    expect(await screen.findByText('Preview before saving')).toBeTruthy();
    expect(screen.queryByText('End date cannot be before the effective from date')).toBeNull();
  });

  it('keeps the typed brand visible when the brand field is focused again', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Franchise fee/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Add first rate period/ }));
    const input = await screen.findByPlaceholderText('Pick or type brand…');
    fireEvent.change(input, { target: { value: 'Ethnic' } });
    fireEvent.mouseDown(document.body);
    fireEvent.focus(input);
    await waitFor(() => expect(input.value).toBe('Ethnic'));
  });

  it('names every slab field by its label and announces the ₹/% toggle state', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Collection fee/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Add first rate period/ }));
    expect((await screen.findByLabelText('Fulfilment')).tagName).toBe('SELECT');
    expect(screen.getByLabelText('Prepaid').tagName).toBe('INPUT');
    const [prepaidType] = screen.getAllByRole('group', { name: 'Type' });
    const pct = within(prepaidType).getByRole('button', { name: '%' });
    const flat = within(prepaidType).getByRole('button', { name: '₹' });
    expect([pct.getAttribute('aria-pressed'), flat.getAttribute('aria-pressed')]).toEqual(['true', 'false']);
    fireEvent.click(flat);
    expect([pct.getAttribute('aria-pressed'), flat.getAttribute('aria-pressed')]).toEqual(['false', 'true']);
  });

  it('names the brand pickers by their Brand label', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Add rate period' }));
    expect((await screen.findByLabelText('Brand')).getAttribute('placeholder')).toBe('All brands (generic rate)');
    cleanup();

    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Franchise fee/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Add first rate period/ }));
    expect((await screen.findByLabelText('Brand')).getAttribute('placeholder')).toBe('Pick or type brand…');
  });

  it('points the empty-slab hint at the add button below it', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Add rate period' }));
    fireEvent.click(await screen.findByRole('button', { name: /Remove/ }));
    const hint = await screen.findByText(/^Click ".+" (above|below) to start$/);
    const [, quoted, where] = hint.textContent.match(/"(.+)" (above|below)/);
    const button = screen.getByRole('button', { name: quoted });
    expect(where).toBe('below');
    expect(hint.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
