// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Each account serves one commission rule; saves stay pending until the
// test resolves them, so an account switch can land mid-save.
const saves = vi.hoisted(() => []);
const rule = (id, category, rate) => ({
  id, fee_code: 'commission', program: 'ALL', category, brand_name: '', weight_slab: '',
  start_date: '2026-01-01', end_date: '', price_min: 0, price_max: 999999,
  calculation_basis: 'per_unit', rate, tax_rate: 0.18, priority: 0, notes: '',
});
vi.mock('../api/client', () => ({
  fetchAmazonRateRules: vi.fn(account => Promise.resolve({
    rules: [account === 'acc_b' ? rule(2, 'B-CAT', '20') : rule(1, 'A-CAT', '10')],
    feeCatalog: [{ code: 'commission', label: 'Commission', programs: ['ALL'], defaultBasis: 'per_unit' }],
  })),
  fetchRateCardCategoryList: vi.fn(() => Promise.resolve({ categories: [] })),
  fetchAmazonPublishedRateCard: vi.fn(() => new Promise(() => {})), // the published-card panel is tested on its own
  createAmazonRateRule: vi.fn(() => new Promise(resolve => saves.push(resolve))),
  updateAmazonRateRule: vi.fn(() => new Promise(resolve => saves.push(resolve))),
  deleteAmazonRateRule: vi.fn(() => Promise.resolve({})),
}));
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { role: 'admin', email: 'a@example.test' } }) }));

const { default: AmazonRateCardEditor } = await import('../components/AmazonRateCardEditor');

afterEach(() => { cleanup(); saves.length = 0; });

async function openEdit(category) {
  await waitFor(() => expect(screen.getByText(category)).toBeTruthy());
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  expect(screen.getByText('Edit rate parameter')).toBeTruthy();
}

describe('AmazonRateCardEditor save race', () => {
  it('keeps the new account form when a save for the previous account resolves late', async () => {
    const view = render(<AmazonRateCardEditor sellerAccount="acc_a" />);
    await openEdit('A-CAT');
    fireEvent.click(screen.getByRole('button', { name: 'Save change' }));
    await waitFor(() => expect(saves).toHaveLength(1));

    // Switch account mid-save and open an unsaved edit under the new one.
    view.rerender(<AmazonRateCardEditor sellerAccount="acc_b" />);
    await openEdit('B-CAT');

    await act(async () => { saves[0]({}); });
    expect(screen.getByText('Edit rate parameter')).toBeTruthy();
    expect(screen.getByLabelText(/Fee rate/).value).toBe('20');
  });

  it('closes the form when the save resolves under the same account', async () => {
    render(<AmazonRateCardEditor sellerAccount="acc_a" />);
    await openEdit('A-CAT');
    fireEvent.click(screen.getByRole('button', { name: 'Save change' }));
    await waitFor(() => expect(saves).toHaveLength(1));
    await act(async () => { saves[0]({}); });
    await waitFor(() => expect(screen.queryByText('Edit rate parameter')).toBeNull());
  });
});
