// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spies = vi.hoisted(() => ({
  fetchUploadStatus: vi.fn(),
  fetchLinkageHealth: vi.fn(),
  clearUploadData: vi.fn(),
  fetchUsers: vi.fn(),
  fetchMarketplaceCredentialAccounts: vi.fn(),
}));
vi.mock('../api/client', () => new Proxy({}, {
  get(_target, name) {
    if (name === '__esModule') return true;
    if (name === 'then') return undefined;
    if (name in spies) return spies[name];
    return () => Promise.resolve({ rows: [] });
  },
  has: () => true,
}));
vi.mock('../components/DataHealthPanel', () => ({ default: () => null }));
const auth = vi.hoisted(() => ({ role: 'admin' }));
vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({ user: { role: auth.role, email: 'admin@example.test' }, changePassword: vi.fn() }),
}));

const { default: UploadPage } = await import('../pages/UploadPage');
const { default: AdminCenterPage } = await import('../pages/AdminCenterPage');

// The shape GET /api/upload/status returns for each COVERAGE_SOURCES key.
const entry = (marketplace, logTypes, rows, extra = {}) => ({
  marketplace, logTypes, rows, periodStart: null, periodEnd: null, lastUploadedAt: null, ...extra,
});
const COVERAGE = {
  orders: entry('flipkart', ['orders'], 1234, {
    periodStart: '2026-04-01', periodEnd: '2026-11-30', lastUploadedAt: '2026-12-01T09:00:00.000Z',
  }),
  returns: entry('flipkart', ['returns'], 10),
  fk_settlement_orders: entry('flipkart', ['fk_settlement_orders', 'fk_settlement'], 5, {
    lastUploadedAt: '2026-11-28T09:00:00.000Z',
  }),
  meesho_orders: entry('meesho', ['orders'], 56, { lastUploadedAt: '2026-12-02T09:00:00.000Z' }),
  meesho_returns: entry('meesho', ['returns'], 7),
  meesho_settlement: entry('meesho', ['meesho_settlements'], 8),
  ajio_invoices: entry('ajio', ['ajio_invoices'], 9),
};
const ordersLog = (id, marketplace) => ({
  id, marketplace, data_type: 'orders', status: 'ok', filename: `${marketplace}-orders.xlsx`,
  uploaded_at: '2026-12-01T09:00:00.000Z', rows_inserted: 3, rows_updated: 0, rows_skipped: 0,
});
const status = (overrides = {}) => ({ configured: true, logs: [], counts: {}, dataCoverage: COVERAGE, ...overrides });
const withOrderRows = rows => status({ dataCoverage: { ...COVERAGE, orders: { ...COVERAGE.orders, rows } } });
const deferred = () => {
  let resolve;
  const promise = new Promise(res => { resolve = res; });
  return { promise, resolve };
};

const renderAt = (url, page = <UploadPage />) => render(
  <MemoryRouter useTransitions={false} initialEntries={[url]}>{page}</MemoryRouter>,
);

beforeEach(() => {
  auth.role = 'admin';
  spies.fetchUploadStatus.mockResolvedValue(status());
  spies.fetchLinkageHealth.mockResolvedValue({ configured: false });
  spies.clearUploadData.mockResolvedValue({ retainedUploadLogs: [] });
  spies.fetchUsers.mockResolvedValue([]);
  spies.fetchMarketplaceCredentialAccounts.mockResolvedValue({ accounts: [] });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe('Uploads: current data coverage', () => {
  it('shows rows, business dates and the last successful upload for Flipkart', async () => {
    renderAt('/upload');
    expect(await screen.findByText('1,234 rows in database')).toBeTruthy();
    expect(screen.getByText('Updated through 30 Nov 2026')).toBeTruthy();
    expect(screen.getAllByText(/^Last successful upload \d{2} Dec 2026/).length).toBeGreaterThan(0);
    expect(screen.getAllByText('No active successful upload (cleared uploads excluded)')).toHaveLength(1);
  });

  it('shows only a loading line until the first answer arrives', () => {
    spies.fetchUploadStatus.mockReturnValue(new Promise(() => {}));
    renderAt('/upload');
    expect(screen.getByText('Loading coverage…')).toBeTruthy();
    expect(screen.queryByText(/0 rows/)).toBeNull();
  });

  it('reports a failed load instead of showing empty tiles', async () => {
    spies.fetchUploadStatus.mockRejectedValue(new Error('Network Error'));
    renderAt('/upload');
    const alert = await screen.findByText('Could not load data coverage: Network Error');
    expect(alert.getAttribute('role')).toBe('alert');
    expect(screen.queryByText(/No business date/)).toBeNull();
    expect(screen.queryByText('Loading coverage…')).toBeNull();
  });

  it('keeps the last good tiles when a refresh fails', async () => {
    renderAt('/upload');
    await screen.findByText('1,234 rows in database');
    spies.fetchUploadStatus.mockRejectedValue(new Error('Request failed with status code 500'));
    fireEvent.click(screen.getByRole('button', { name: '↻ Refresh dates' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByText('1,234 rows in database')).toBeTruthy();
  });

  it('ignores an older status answer that arrives after a newer one', async () => {
    renderAt('/upload');
    await screen.findByText('1,234 rows in database');
    const older = deferred();
    const newer = deferred();
    spies.fetchUploadStatus.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    const refresh = screen.getByRole('button', { name: '↻ Refresh dates' });
    fireEvent.click(refresh);
    fireEvent.click(refresh);
    await act(async () => newer.resolve(withOrderRows(2000)));
    expect(await screen.findByText('2,000 rows in database')).toBeTruthy();
    await act(async () => older.resolve(withOrderRows(1500)));
    expect(screen.getByText('2,000 rows in database')).toBeTruthy();
    expect(screen.queryByText('1,500 rows in database')).toBeNull();
  });

  it('says when the database is not configured', async () => {
    spies.fetchUploadStatus.mockResolvedValue({ configured: false, logs: [], counts: {} });
    renderAt('/upload');
    expect(await screen.findByText('Database not configured: coverage is unavailable')).toBeTruthy();
  });

  it('shows Meesho coverage on the Meesho source, never the Flipkart tiles', async () => {
    renderAt('/upload?marketplace=meesho');
    expect(await screen.findByText('56 rows in database')).toBeTruthy();
    expect(screen.getByText('7 rows in database')).toBeTruthy();
    expect(screen.getByText('8 rows in database')).toBeTruthy();
    expect(screen.queryByText('1,234 rows in database')).toBeNull();
    // The All upload history filter lists every type; the coverage panel must not.
    const panel = screen.getByRole('heading', { name: 'Current data coverage' }).closest('section');
    expect(within(panel).queryByText('FK settlement report')).toBeNull();
  });

  it('shows AJIO invoice coverage on the AJIO source', async () => {
    renderAt('/upload?marketplace=ajio');
    expect(await screen.findByText('9 rows in database')).toBeTruthy();
    expect(screen.queryByText('1,234 rows in database')).toBeNull();
  });
});

describe('Uploads: status board and checklist', () => {
  it('shows each card the row count of its own marketplace', async () => {
    spies.fetchUploadStatus.mockResolvedValue(status({ logs: [ordersLog(1, 'flipkart'), ordersLog(2, 'meesho')] }));
    renderAt('/upload');
    expect(await screen.findByText('DB: 1,234 rows')).toBeTruthy();
    expect(screen.getByText('1,234 rows in database')).toBeTruthy();
    expect(screen.getByText('DB: 56 rows')).toBeTruthy();
  });

  it('marks checklist steps done from coverage, not from the latest 50 logs', async () => {
    spies.fetchLinkageHealth.mockResolvedValue({
      configured: true, orders: 0, settledPct: 0, returnsMatchedPct: 0,
      checklist: [
        { key: 'orders', label: 'Sales / orders', required: true },
        { key: 'returns', label: 'Returns', required: true },
        { key: 'fk-settlement', label: 'FK settlement report', required: true },
      ],
    });
    renderAt('/upload');
    const card = (await screen.findByRole('heading', { name: 'Flipkart recon health' })).parentElement.parentElement;
    const steps = within(card).getAllByRole('listitem');
    await waitFor(() => expect(steps[0].textContent).toContain('✓'));
    expect(steps[1].textContent).toContain('Req');
    expect(steps[2].textContent).toContain('✓');
  });

  it('keeps the new source linkage when the previous source answers late', async () => {
    const linkage = orders => ({ configured: true, orders, settledPct: 0, returnsMatchedPct: 0, checklist: [] });
    const flipkart = deferred();
    spies.fetchLinkageHealth.mockImplementation(mp => (mp === 'flipkart' ? flipkart.promise : Promise.resolve(linkage(222))));
    renderAt('/upload');
    fireEvent.click(screen.getByRole('button', { name: 'Amazon' }));
    expect(await screen.findByRole('heading', { name: 'Amazon recon health' })).toBeTruthy();
    expect(screen.getByText('222')).toBeTruthy();
    await act(async () => flipkart.resolve(linkage(111)));
    expect(screen.getByText('222')).toBeTruthy();
    expect(screen.queryByText('111')).toBeNull();
  });

  it('shows the FK Google Ads card its stored row count', async () => {
    spies.fetchUploadStatus.mockResolvedValue(status({
      counts: { fk_google_ads: '12' },
      logs: [{ ...ordersLog(3, 'flipkart'), data_type: 'fk_google_ads' }],
    }));
    renderAt('/upload?dataset=fk-settlement');
    expect(await screen.findByText('DB: 12 rows')).toBeTruthy();
  });

  it.each([
    ['/upload?marketplace=meesho&dataset=meesho-settlement', 'meesho', 'meesho_settlements', 'Meesho settlement (payment)', 'DB: 8 rows'],
    ['/upload?marketplace=ajio', 'ajio', 'ajio_invoices', 'AJIO invoices', 'DB: 9 rows'],
  ])('shows %s its Status Board card and clears that marketplace', async (url, marketplace, dataType, label, chip) => {
    spies.fetchUploadStatus.mockResolvedValue(status({ logs: [{ ...ordersLog(4, marketplace), data_type: dataType }] }));
    vi.spyOn(window, 'prompt').mockReturnValue('Corrected file');
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.spyOn(window, 'alert').mockImplementation(() => {});
    renderAt(url);
    expect(await screen.findByText(chip)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: `Clear ${label} data for ${marketplace}` }));
    await waitFor(() => expect(spies.clearUploadData).toHaveBeenCalledWith(dataType, marketplace, 'Corrected file'));
  });

  it('clears the card marketplace, not the selected source', async () => {
    spies.fetchUploadStatus.mockResolvedValue(status({ logs: [ordersLog(1, 'flipkart'), ordersLog(2, 'meesho')] }));
    vi.spyOn(window, 'prompt').mockReturnValue('Wrong Meesho file');
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.spyOn(window, 'alert').mockImplementation(() => {});
    renderAt('/upload');
    fireEvent.click(await screen.findByRole('button', { name: 'Clear Sales / orders data for meesho' }));
    await waitFor(() => expect(spies.clearUploadData).toHaveBeenCalledWith('orders', 'meesho', 'Wrong Meesho file'));
    expect(confirm.mock.calls[0][0]).toContain('for meesho');
    expect(spies.clearUploadData).toHaveBeenCalledTimes(1);
  });

  // DELETE /api/upload/clear/:type is admin only (mutationAccessGuard).
  it('offers the clear button and its hint only to admins', async () => {
    spies.fetchUploadStatus.mockResolvedValue(status({ logs: [ordersLog(1, 'flipkart')] }));
    renderAt('/upload');
    expect(await screen.findByRole('button', { name: 'Clear Sales / orders data for flipkart' })).toBeTruthy();
    expect(screen.getByText(/^Latest upload per data type/).textContent).toContain('click the trash icon');
    cleanup();
    auth.role = 'operator';
    renderAt('/upload');
    expect(await screen.findByText('DB: 1,234 rows')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Clear .* data for / })).toBeNull();
    expect(screen.getByText(/^Latest upload per data type/).textContent).toBe('Latest upload per data type');
  });
});

describe('Admin Center leaves data health to Uploads', () => {
  it('reads no upload status and links each card to its own uploader', async () => {
    renderAt('/admin-center', <AdminCenterPage />);
    await waitFor(() => expect(spies.fetchMarketplaceCredentialAccounts).toHaveBeenCalled());
    expect(spies.fetchUploadStatus).not.toHaveBeenCalled();
    expect(screen.queryByText('Database Health')).toBeNull();
    expect(screen.getByRole('link', { name: 'Uploads for Myntra (EJ)' }).getAttribute('href'))
      .toBe('/upload?marketplace=myntra&account=myntra_ej');
    expect(screen.getByRole('link', { name: 'SOR uploads for Cocoblu Retails' }).getAttribute('href')).toBe('/sor/cocoblu');
    expect(screen.queryByRole('link', { name: /for Shopify/ })).toBeNull();
  });

  it('points Security & Audit at Uploads for data health', async () => {
    renderAt('/admin-center', <AdminCenterPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Security & audit' }));
    const link = screen.getByRole('link', { name: 'Data & Setup → Uploads' });
    expect(link.getAttribute('href')).toBe('/upload');
    // An inline link needs a cue besides colour (WCAG 1.4.1): it sits in gray text.
    expect(link.classList.contains('underline')).toBe(true);
    expect(screen.queryByText('Database Health')).toBeNull();
  });
});
