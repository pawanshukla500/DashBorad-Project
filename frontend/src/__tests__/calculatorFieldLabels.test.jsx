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
});
