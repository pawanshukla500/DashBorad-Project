// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  fetchMeeshoSummary: vi.fn(),
  fetchMeeshoSuborders: vi.fn(),
  fetchMeeshoSuborder: vi.fn(),
  fetchMeeshoNonOrder: vi.fn(),
  fetchMeeshoLinkage: vi.fn(),
  downloadMeeshoExport: vi.fn(),
  fetchRateCardReconcile: vi.fn(),
  invalidateApiReadCache: vi.fn(),
}));
vi.mock('../api/client', () => api);
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { role: 'admin' } }) }));
vi.mock('../pages/FeeAuditPanel', () => ({ FeeAuditPanel: () => <p>Meesho rate card check</p> }));

const { MeeshoReconciliationPanel } = await import('../pages/MeeshoReconciliationPanel');

beforeEach(() => {
  api.fetchMeeshoSummary.mockResolvedValue({
    payments: { grossSale: '100.00', reportedSettlement: '80.00', refundSigned: '-10.00', suborders: 1, adjustments: { claims: '0.00' } },
    returns: { returnedSuborders: 0 },
    bridge: { total: '70.00' },
  });
  api.fetchMeeshoSuborders.mockResolvedValue({
    total: 1,
    data: [{ suborder_no: '316000000000000001_1', sku: 'SKU1', lifecycle_status: 'Delivered', last_payment_date: '2026-08-03', gross_credited_sale: '100.00', signed_return_sale: '0.00', final_settlement: '80.00', linkage_status: 'order_payment' }],
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('Meesho Payment Check panel', () => {
  it('shows rollup figures and never a zeroed empty state when the summary fails', async () => {
    render(
      <MemoryRouter useTransitions={false}>
        <MeeshoReconciliationPanel account="default" />
      </MemoryRouter>,
    );
    expect(await screen.findByText('316000000000000001_1')).toBeTruthy();
    expect(screen.getByText('Bank settlement')).toBeTruthy();
    expect(screen.getAllByText('₹80.00').length).toBeGreaterThan(0);

    cleanup();
    api.fetchMeeshoSummary.mockRejectedValue(Object.assign(new Error('summary down'), { response: { status: 500, data: { error: 'summary down' } } }));
    api.fetchMeeshoSuborders.mockRejectedValue(Object.assign(new Error('list down'), { response: { status: 500, data: { error: 'list down' } } }));
    render(
      <MemoryRouter useTransitions={false}>
        <MeeshoReconciliationPanel account="default" />
      </MemoryRouter>,
    );
    expect((await screen.findAllByRole('alert')).length).toBeGreaterThan(0);
    expect(screen.queryByText('Bank settlement')).toBeNull();
    expect(screen.queryByText('316000000000000001_1')).toBeNull();
  });
});
