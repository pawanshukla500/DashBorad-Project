// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../api/client', () => ({
  fetchRateCardCategories: vi.fn(() => Promise.resolve({ categories: ['women_kurta'] })),
  calculateRateCardFees: vi.fn(() => new Promise(() => {})),
  compareMarketplaceFees: vi.fn(() => new Promise(() => {})),
  refreshRateCard: vi.fn(() => Promise.resolve({})),
}));

const { default: CalculatorPage } = await import('../pages/CalculatorPage');
const client = await import('../api/client');
const { currencyFull } = await import('../utils/format');

afterEach(cleanup);

describe('CalculatorPage field labels', () => {
  it('names each control by its visible label', async () => {
    render(<CalculatorPage />);

    const category = screen.getByLabelText('Category');
    expect(category.tagName).toBe('SELECT');
    await waitFor(() => expect(category.value).toBe('women_kurta'));

    // The price input sits in a wrapper next to the ₹ prefix.
    expect(screen.getByLabelText('Sale price (₹)').getAttribute('placeholder')).toBe('Enter sale price');
    expect(screen.getByLabelText('Order date').getAttribute('type')).toBe('date');

    for (const name of ['Fulfilment type', 'Payment type', 'Delivery zone']) {
      expect(screen.getByRole('group', { name })).toBeTruthy();
    }

    fireEvent.click(screen.getByRole('button', { name: 'Is return order?' }));
    expect(screen.getByLabelText('Weight (kg)').value).toBe('0.5');
  });

  // POST /api/rate-card/refresh is admin-only (and a no-op); the calculator is open to every role.
  it('refreshes only the category list, without the admin-only rate-card POST', async () => {
    const client = await import('../api/client');
    vi.clearAllMocks();
    client.refreshRateCard.mockRejectedValueOnce(
      Object.assign(new Error('Forbidden'), { response: { data: { error: 'Access denied. Required role: admin' } } }),
    );
    render(<CalculatorPage />);
    await waitFor(() => expect(client.fetchRateCardCategories).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh rate card' }));
    await waitFor(() => expect(client.fetchRateCardCategories).toHaveBeenCalledTimes(2));
    expect(client.refreshRateCard).not.toHaveBeenCalled();
    expect(screen.queryByText(/Rate-card categories unavailable/)).toBeNull();
  });
});

describe('CalculatorPage fee result', () => {
  it('shows the price the fees were calculated for while a recalculation is pending or has failed', async () => {
    client.calculateRateCardFees
      .mockResolvedValueOnce({ price: 1000, commission: 100, commissionRate: 0.1, fixedFee: 20, collectionFee: 0, gstOnFees: 18, totalFees: 138, netToSeller: 862, marginPct: 86.2 })
      .mockRejectedValueOnce(new Error('rate card unavailable'));
    render(<CalculatorPage />);
    await waitFor(() => expect(screen.getByLabelText('Category').value).toBe('women_kurta'));

    fireEvent.change(screen.getByLabelText('Sale price (₹)'), { target: { value: '1000' } });
    expect(await screen.findByText(currencyFull(1000))).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Sale price (₹)'), { target: { value: '2000' } });
    expect(await screen.findByText(/Latest recalculation failed; showing previous result/)).toBeTruthy();
    expect(screen.getByText(currencyFull(1000))).toBeTruthy();
    expect(screen.queryByText(currencyFull(2000))).toBeNull();
  });
});
