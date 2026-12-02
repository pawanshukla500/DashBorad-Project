// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Every API helper resolves to an empty ledger; the two upload helpers are spies.
const spies = vi.hoisted(() => ({
  uploadSorFile: vi.fn(() => Promise.resolve({ ok: true, inserted: 1, updated: 0, skipped: 0, skippedRows: [] })),
  uploadMpInvoices: vi.fn(() => Promise.resolve({})),
}));
vi.mock('../api/client', () => new Proxy({}, {
  get(_target, name) {
    if (name === '__esModule') return true;
    if (name === 'then') return undefined;
    if (name in spies) return spies[name];
    return () => Promise.resolve({ rows: [], kpis: { invoiceCount: 0 }, total: 0, totals: {} });
  },
  has: () => true,
}));
const auth = vi.hoisted(() => ({ role: 'operator' }));
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { role: auth.role, email: 'u@example.test' } }) }));
vi.mock('../context/FilterContext', () => ({ useFilters: () => ({ filters: { startDate: '', endDate: '' }, refreshKey: 0 }) }));

const { default: SorRelianceAjioPage } = await import('../pages/Sor/SorRelianceAjioPage');

const renderPage = () => render(
  <MemoryRouter useTransitions={false}>
    <SorRelianceAjioPage />
  </MemoryRouter>,
);

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('SOR AJIO invoice card', () => {
  it('links operators to the AJIO uploader instead of importing the invoice file', async () => {
    auth.role = 'operator';
    const { container } = renderPage();

    const link = screen.getByRole('link', { name: /^Upload in Uploads/ });
    expect(link.getAttribute('href')).toBe('/upload?marketplace=ajio&dataset=mp-invoices');
    expect(screen.queryByRole('button', { name: 'Upload Invoice file' })).toBeNull();
    for (const label of ['Payment', 'Payment advice', 'Return', 'Deductions']) {
      expect(screen.getByRole('button', { name: `Upload ${label} file` })).toBeTruthy();
    }
    expect(screen.getByRole('button', { name: 'Download Invoice template' })).toBeTruthy();
    expect(await screen.findByText(/Upload the AJIO invoice file in Data & Setup → Uploads \(AJIO\) to start the ledger/)).toBeTruthy();

    // The other streams still upload here, through the SOR importer.
    const file = new File(['utr'], 'payments.xlsx');
    fireEvent.change(container.querySelector('#sor-upload-payment'), { target: { files: [file] } });
    await waitFor(() => expect(spies.uploadSorFile).toHaveBeenCalledWith('reliance-ajio', 'payment', expect.any(FormData)));
    expect(spies.uploadMpInvoices).not.toHaveBeenCalled();
  });

  it('shows analysts the templates but no upload actions', async () => {
    auth.role = 'analyst';
    renderPage();

    expect(screen.queryByRole('link', { name: /Upload in Uploads/ })).toBeNull();
    expect(screen.queryAllByRole('button', { name: /^Upload .* file$/ })).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Download Invoice template' })).toBeTruthy();
    expect(await screen.findByText(/appear here once an operator uploads the invoice file/)).toBeTruthy();
    expect(spies.uploadMpInvoices).not.toHaveBeenCalled();
  });
});
