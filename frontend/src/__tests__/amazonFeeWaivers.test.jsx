// @vitest-environment jsdom
import { buildAmazonWeightDisputeExport } from '../utils/exportXlsx';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  fetchAmazonFeeWaivers: vi.fn(),
  importAmazonFeeWaivers: vi.fn(),
  deleteAmazonFeeWaiver: vi.fn(),
}));
vi.mock('../api/client', () => api);

const { default: AmazonFeeWaivers } = await import('../components/AmazonFeeWaivers');

const waiver = { id: 1, fee_code: 'fba_weight_handling', fee_category: 'Apparel - Ethnic wear', price_min: '0.00', price_max: '1000.00', rate: '0.500000', start_date: '2026-05-01', end_date: '2026-05-31' };

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('AmazonFeeWaivers', () => {
  it('lists saved waivers, and reports the rows of a pasted e-mail it could not add', async () => {
    api.fetchAmazonFeeWaivers.mockResolvedValue({ waivers: [waiver] });
    api.importAmazonFeeWaivers.mockResolvedValue({ found: 2, added: 1, rejected: [{ row: 'Cars · Referral Fee', reason: 'Unknown product category' }] });
    render(<AmazonFeeWaivers sellerAccount="default" isAdmin />);
    expect(await screen.findByText('50% of standard')).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Paste one or more/), { target: { value: 'mail text' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add waivers' }));
    await screen.findByText('Read 2 waiver rows, 1 new.');
    expect(screen.getByText(/Cars · Referral Fee: Unknown product category/)).toBeTruthy();
    await waitFor(() => expect(api.importAmazonFeeWaivers).toHaveBeenCalledWith({ seller_account: 'default', text: 'mail text' }));
    expect(screen.getByLabelText(/Paste one or more/).value).toBe('mail text'); // kept, so it can be fixed
  });

  it('shows a failed load as an error with retry, not as no waivers', async () => {
    api.fetchAmazonFeeWaivers.mockRejectedValue(new Error('boom'));
    render(<AmazonFeeWaivers sellerAccount="default" isAdmin={false} />);
    expect((await screen.findByRole('alert')).textContent).toContain('boom');
    expect(screen.queryByText(/No waivers added/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add waivers' })).toBeNull();
  });
});

describe('weight dispute export', () => {
  const line = extra => ({ order_id: 'O-1', order_date: '2026-09-10', sku: 'A', category: 'Saree', program: 'FBA', quantity: 1, weight_kg: '0.50', billed: 28.79, expected: 20.3, claim: 8.5, reason: 'Billed at a heavier weight slab', ...extra });

  it('totals the claim per SKU and keeps every order as evidence', () => {
    const { sheets } = buildAmazonWeightDisputeExport([line(), line({ order_id: 'O-2' }), line({ sku: 'B', claim: 2 })]);
    expect(sheets[0].rows.map(row => [row[0], row[3], row[5], row[6]])).toEqual([['A', 2, 17, 'O-1'], ['B', 1, 2, 'O-1']]);
    expect(sheets[1].rows).toHaveLength(3);
    expect(() => buildAmazonWeightDisputeExport([])).toThrow('No weight handling disputes');
  });
});
