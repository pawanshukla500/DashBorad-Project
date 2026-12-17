// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Money that can be negative gets '+' only when positive: the month-wise totals row and the NOD cards.
const monthly = vi.hoisted(() => ({ rows: [], nodSummary: {} }));
vi.mock('../api/client', () => new Proxy({}, {
  get(_target, name) {
    if (name === '__esModule') return true;
    if (name === 'then') return undefined;
    if (name === 'fetchMyntraMonthlySummary') return () => Promise.resolve({ data: monthly.rows });
    if (name === 'fetchNonOrderDeductions') return () => Promise.resolve({ myntraNod: [], myntraNodSummary: monthly.nodSummary });
    return () => Promise.resolve({ data: [], myntraNod: [], myntraNodSummary: {} });
  },
  has: () => true,
}));
const auth = vi.hoisted(() => ({ role: 'operator' }));
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { role: auth.role, email: 'u@example.test' } }) }));

const { MyntraReconciliationPanel } = await import('../pages/MyntraReconciliationPanel');

afterEach(() => {
  cleanup();
  auth.role = 'operator';
});

const renderPanel = () => render(
  <MemoryRouter useTransitions={false}>
    <MyntraReconciliationPanel market={{ marketplace: 'myntra', display_name: 'Myntra' }} account="all" onAccountChange={() => {}} />
  </MemoryRouter>,
);
const totalsRow = async () => {
  renderPanel();
  return (await screen.findByText('Total (1 months)')).closest('tr');
};

describe('Myntra month-wise totals', () => {
  it.each([
    ['negative', -500, 100, '400', false],
    ['positive', 500, 100, '600', true],
  ])('signs a %s SPF & credits total like the monthly rows', async (_kind, spf, credits, digits, plus) => {
    monthly.rows = [{ month: '2026-11', seller_account: 'myntra_vb', spf_reimbursements: spf, credit_notes: credits }];
    const row = await totalsRow();
    const cell = within(row).getByText(new RegExp(digits)).closest('td');
    expect(cell.textContent.trim().startsWith('+')).toBe(plus);
    expect(cell.textContent).not.toMatch(/\+\s*-|\+\s*−/);
  });

  it('signs the NOD SPF and credit-note cards only when positive', async () => {
    monthly.rows = [];
    monthly.nodSummary = { spfTotal: -500, creditNotesTotal: 200 };
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: /Non-order deductions/ }));
    const card = label => screen.getByText(label).parentElement;
    expect(card('SPF claim reimbursements').textContent).not.toMatch(/\+\s*[-−]/);
    expect(within(card('SPF claim reimbursements')).getByText(/500/).textContent.trim().startsWith('+')).toBe(false);
    expect(within(card('Credit notes (CN)')).getByText(/200/).textContent.trim().startsWith('+')).toBe(true);
  });
});

describe('Myntra panel controls', () => {
  // The backfill POST is operator/admin only (protectMutations('/api/mp-settlement')).
  it.each([
    ['viewer', false],
    ['analyst', false],
    ['operator', true],
    ['admin', true],
  ])('shows Sync order statuses to a %s: %s', async (role, shown) => {
    monthly.rows = [];
    auth.role = role;
    renderPanel();
    await screen.findByRole('button', { name: 'Export report' });
    expect(screen.queryByRole('button', { name: /Sync order statuses/ }) !== null).toBe(shown);
  });

  it('marks the selected non-order category pill as pressed', async () => {
    monthly.rows = [];
    monthly.nodSummary = { spfCount: 2 };
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: /Non-order deductions/ }));
    const all = screen.getByRole('button', { name: /^All \(/ });
    const spf = screen.getByRole('button', { name: /^SPF claims \(/ });
    expect(all.getAttribute('aria-pressed')).toBe('true');
    expect(spf.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(spf);
    expect(spf.getAttribute('aria-pressed')).toBe('true');
    expect(all.getAttribute('aria-pressed')).toBe('false');
  });
});
