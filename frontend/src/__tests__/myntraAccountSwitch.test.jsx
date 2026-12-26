// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Payment Check › Myntra: VB and EJ are two sellers, so one account's figures never stand under the other's name,
// not while the new account loads, not after a late answer, and not when its request fails.
const api = vi.hoisted(() => ({
  fetchReconciliationSummary: vi.fn(), fetchMyntraMonthlySummary: vi.fn(), fetchNonOrderDeductions: vi.fn(), fetchReconciliationItems: vi.fn(),
}));
vi.mock('../api/client', () => new Proxy({}, {
  get(_target, name) {
    if (name === '__esModule') return true;
    if (name === 'then') return undefined;
    return name in api ? api[name] : () => Promise.resolve(null);
  },
  has: () => true,
}));
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { role: 'operator', email: 'u@example.test' } }) }));

const { MyntraReconciliationPanel } = await import('../pages/MyntraReconciliationPanel');

// Illustrative figures only.
const SALES = { all: 3000, myntra_vb: 1000, myntra_ej: 2000 };
const key = ({ sellerAccount } = {}) => sellerAccount || 'all';
let gates;
const gated = (account, value) => (gates[account] ? gates[account].then(() => value) : Promise.resolve(value));

beforeEach(() => {
  gates = {};
  api.fetchReconciliationSummary.mockImplementation(f => gated(key(f), { total_sale: SALES[key(f)], settled_items: 1 }));
  api.fetchMyntraMonthlySummary.mockImplementation(f => gated(key(f), { data: [] }));
  api.fetchNonOrderDeductions.mockImplementation(f => gated(key(f), { myntraNod: [], myntraNodSummary: {} }));
  api.fetchReconciliationItems.mockImplementation(f => gated(key(f), { data: [], total: 0 }));
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const pick = name => fireEvent.click(screen.getByRole('button', { name }));
const totals = () => screen.getByRole('region', { name: 'Myntra settlement totals' });
const open = () => render(<MemoryRouter useTransitions={false}><MyntraReconciliationPanel market={{ marketplace: 'myntra' }} /></MemoryRouter>);

describe('Myntra account switch', () => {
  it('shows neither the previous account nor zeros while the new one loads, and ignores a late answer', async () => {
    let release;
    open();
    expect(await screen.findByText('₹3,000.00')).toBeTruthy();

    gates.myntra_vb = new Promise(resolve => { release = resolve; });
    pick('Myntra (VB)');
    expect(within(totals()).queryByText(/₹/)).toBeNull();
    expect(screen.getByText(/Loading Myntra month-wise settlement summary/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Export report' }).disabled).toBe(true);

    pick('Myntra (EJ)');
    expect(await screen.findByText('₹2,000.00')).toBeTruthy();
    await act(async () => { release(); });
    expect(within(totals()).queryByText('₹1,000.00')).toBeNull();
    expect(within(totals()).getByText('₹2,000.00')).toBeTruthy();
  });

  it('shows no settlement count until the selected account has answered', async () => {
    let release;
    open();
    pick(/^Reconciled orders/);
    expect(await screen.findByText('0 total settlements')).toBeTruthy();
    gates.myntra_vb = new Promise(resolve => { release = resolve; });
    pick('Myntra (VB)');
    expect(screen.queryByText(/total settlements/)).toBeNull();
    await act(async () => { release(); });
    expect(await screen.findByText('0 total settlements')).toBeTruthy();
  });

  it('exports only when both the monthly report and the orders have answered', async () => {
    let release;
    const exportButton = () => screen.getByRole('button', { name: 'Export report' });
    api.fetchMyntraMonthlySummary.mockResolvedValue({ data: [{ month: '2026-06', seller_account: 'myntra_vb' }] });
    open();
    await waitFor(() => expect(exportButton().disabled).toBe(false));

    api.fetchReconciliationItems.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ data: [], total: 0 }); }));
    pick('Myntra (VB)');
    expect(await screen.findByText('₹1,000.00')).toBeTruthy();
    expect(exportButton().disabled).toBe(true);
    await act(async () => { release(); });
    expect(exportButton().disabled).toBe(false);

    // The other way round: orders are there, the monthly report is not.
    gates.myntra_ej = new Promise(resolve => { release = resolve; });
    api.fetchReconciliationItems.mockResolvedValueOnce({ data: [{ order_id: 'O1', order_item_id: 'I1' }], total: 1 });
    pick('Myntra (EJ)');
    expect(await screen.findByText('Reconciled orders (1)')).toBeTruthy();
    expect(exportButton().disabled).toBe(true);
    await act(async () => { release(); });
    expect(exportButton().disabled).toBe(false);
  });

  it('a failed account shows the error with Retry, never the other account or "no records"', async () => {
    open();
    expect(await screen.findByText('₹3,000.00')).toBeTruthy();
    api.fetchReconciliationSummary.mockRejectedValueOnce(new Error('ledger unavailable'));
    pick('Myntra (EJ)');
    const alert = await within(totals()).findByRole('alert');
    expect(within(alert).getByText('ledger unavailable')).toBeTruthy();
    expect(within(totals()).queryByText(/₹/)).toBeNull();
    expect(screen.queryByText(/No Myntra monthly settlement records found/)).toBeNull();

    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('₹2,000.00')).toBeTruthy();
  });
});
