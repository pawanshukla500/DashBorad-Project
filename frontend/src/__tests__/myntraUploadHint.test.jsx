// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Every Myntra fetcher answers with no rows, so the panel shows its empty state.
vi.mock('../api/client', () => new Proxy({}, {
  get(_target, name) {
    if (name === '__esModule') return true;
    if (name === 'then') return undefined;
    return () => Promise.resolve({ data: [], myntraNod: [], myntraNodSummary: {} });
  },
  has: () => true,
}));
const auth = vi.hoisted(() => ({ role: 'operator' }));
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { role: auth.role, email: 'u@example.test' } }) }));

const { MyntraReconciliationPanel } = await import('../pages/MyntraReconciliationPanel');

afterEach(cleanup);

const renderPanel = account => render(
  <MemoryRouter useTransitions={false}>
    <MyntraReconciliationPanel market={{ marketplace: 'myntra', display_name: 'Myntra' }} account={account} onAccountChange={() => {}} />
  </MemoryRouter>,
);

describe('Myntra empty state upload hint', () => {
  it.each(['viewer', 'analyst'])('tells %s who can upload, with no link to a page they cannot open', async role => {
    auth.role = role;
    renderPanel('all');
    expect(await screen.findByText(/Ask an operator or admin to upload the Myntra Invoice \/ Payment file/)).toBeTruthy();
    expect(screen.queryByRole('link', { name: /Myntra \((VB|EJ)\)|Open Uploads/ })).toBeNull();
  });

  it('gives operators one Uploads link per account for "All Accounts"', async () => {
    auth.role = 'operator';
    renderPanel('all');
    const vb = await screen.findByRole('link', { name: 'Myntra (VB)' });
    expect(vb.getAttribute('href')).toBe('/upload?marketplace=myntra&account=myntra_vb&dataset=myntra-invoices');
    expect(screen.getByRole('link', { name: 'Myntra (EJ)' }).getAttribute('href'))
      .toBe('/upload?marketplace=myntra&account=myntra_ej&dataset=myntra-invoices');
    expect(screen.queryByText(/Ask an operator/)).toBeNull();
  });
});
