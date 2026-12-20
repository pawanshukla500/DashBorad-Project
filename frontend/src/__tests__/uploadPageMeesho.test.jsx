// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const spies = vi.hoisted(() => ({
  uploadMeeshoFile: vi.fn(() => Promise.resolve({ jobId: 'job-1' })),
  pollMeeshoJob: vi.fn(() => Promise.resolve({ status: 'done', result: { rowTotals: { inserted: 2, updated: 0, rejected: 0, conflict: 0, duplicate: 0, unchanged: 0 } } })),
  fetchMeeshoJobs: vi.fn(() => Promise.resolve({ jobs: [] })),
  fetchUploadStatus: vi.fn(() => Promise.resolve({ configured: true, logs: [], counts: {}, dataCoverage: {} })),
  uploadDataFile: vi.fn(() => Promise.resolve({ inserted: 0 })),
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

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('Uploads page: Meesho orders', () => {
  it('sends a Meesho order file to the native importer, not the Flipkart mapper', async () => {
    const { container } = render(
      <MemoryRouter useTransitions={false} initialEntries={['/upload?marketplace=meesho']}>
        <UploadPage />
      </MemoryRouter>,
    );
    expect(screen.getByText(/Sub Order No is the order-item key/)).toBeTruthy();
    expect(screen.queryByText(/Download template/)).toBeNull();

    const file = new File(['order'], 'Meesho Order.xlsx');
    fireEvent.change(container.querySelector('input[type="file"]'), { target: { files: [file] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Process order file' }));
    await waitFor(() => expect(spies.uploadMeeshoFile).toHaveBeenCalledWith('orders', expect.any(FormData)));
    expect(spies.uploadDataFile).not.toHaveBeenCalled();
    expect(spies.uploadMeeshoFile.mock.calls[0][1].get('file')).toBe(file);
  });
});
