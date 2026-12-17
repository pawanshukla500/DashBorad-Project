// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const spies = vi.hoisted(() => ({
  // The invoices were saved, but the SOR ledger refresh failed for the file.
  uploadMpInvoices: vi.fn(() => Promise.resolve({ inserted: 3, updated: 0, skipped: 0, total: 3, sor: { mirrored: 0, removed: 0, errors: 2, failed: true } })),
  fetchUploadStatus: vi.fn(() => Promise.resolve({ configured: true, logs: [], counts: {}, dataCoverage: {} })),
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
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { role: 'operator', email: 'u@example.test' } }) }));

const { default: UploadPage } = await import('../pages/UploadPage');

const renderAt = url => render(
  <MemoryRouter useTransitions={false} initialEntries={[url]}>
    <UploadPage />
  </MemoryRouter>,
);

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('Uploads page: AJIO invoices', () => {
  it('imports AJIO invoices for ajio_main and announces a failed SOR refresh', async () => {
    const { container } = renderAt('/upload?marketplace=ajio');
    expect(screen.getByText(/This is the only place AJIO invoices are uploaded/)).toBeTruthy();

    const file = new File(['invoice'], 'ajio-invoices.xlsx');
    fireEvent.change(container.querySelector('input[type="file"]'), { target: { files: [file] } });
    await waitFor(() => expect(spies.uploadMpInvoices).toHaveBeenCalledWith('ajio', expect.any(FormData), 'ajio_main'));
    expect(spies.uploadMpInvoices.mock.calls[0][1].get('file')).toBe(file);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('could not be refreshed for this file');
    expect(screen.getByRole('link', { name: 'View the AJIO SOR ledger' }).getAttribute('href')).toBe('/sor/reliance-ajio');
  });

  it('preselects the dataset a link names', () => {
    renderAt('/upload?marketplace=myntra&account=myntra_ej&dataset=myntra-invoices');
    expect(screen.getByRole('button', { name: 'Invoice / payment ✓' })).toBeTruthy();
    expect(screen.getByText(/This is the only place Myntra payment files are uploaded/)).toBeTruthy();
  });

  it('ignores a dataset that belongs to another marketplace', () => {
    renderAt('/upload?marketplace=ajio&dataset=myntra-invoices');
    expect(screen.getByRole('button', { name: 'AJIO invoices ✓' })).toBeTruthy();
  });
});
