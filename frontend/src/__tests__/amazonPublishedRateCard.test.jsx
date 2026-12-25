// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  fetchAmazonPublishedRateCard: vi.fn(),
  loadAmazonPublishedRateCard: vi.fn(() => Promise.resolve({ loaded: 77, removed: 0 })),
}));
vi.mock('../api/client', () => api);

const { default: AmazonPublishedRateCard } = await import('../components/AmazonPublishedRateCard');

const status = {
  source: { url: 'https://sell.amazon.in/fees-and-pricing', capturedOn: '2026-12-25', refundFeeUrl: 'https://sellercentral.amazon.in/help/hub/reference/external/G21531', effectiveFrom: '2026-03-16', closingRevisedOn: '2026-09-07' },
  feeCategories: ['Apparel - Ethnic wear', 'Shoes'],
  stepLevels: ['basic', 'standard', 'premium'],
  stepLevel: null,
  fbaNetwork: null,
  loadedRules: 0,
  categories: [{ category: 'Women Kurtas', orders: 12, loaded: null, suggested: 'Apparel - Ethnic wear' }],
  unlinked: { skus: 3, orders: 9 },
};
const show = () => render(<MemoryRouter useTransitions={false}><AmazonPublishedRateCard sellerAccount="default" isAdmin /></MemoryRouter>);

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('AmazonPublishedRateCard', () => {
  it('sends the chosen STEP level with the suggested fee category, and links unlinked MSKUs', async () => {
    api.fetchAmazonPublishedRateCard.mockResolvedValue(status);
    show();
    await screen.findByText('Women Kurtas');
    expect(screen.getByRole('link', { name: 'Link them' }).getAttribute('href')).toBe('/profit-analysis?queue=unmerged&portal=amazon');
    fireEvent.change(screen.getByLabelText(/STEP level/), { target: { value: 'standard' } });
    fireEvent.click(screen.getByRole('button', { name: 'Load rate card' }));
    await waitFor(() => expect(api.loadAmazonPublishedRateCard).toHaveBeenCalledWith({
      seller_account: 'default', step_level: 'standard', fba_network: 'ixd', category_map: { 'Women Kurtas': 'Apparel - Ethnic wear' },
    }));
    await screen.findByText('Loaded 77 rules.');
  });

  it('starts on the Standard level and IXD, the choices this account uses', async () => {
    api.fetchAmazonPublishedRateCard.mockResolvedValue(status);
    show();
    await screen.findByText('Women Kurtas');
    expect(screen.getByLabelText(/STEP level/).value).toBe('standard');
    expect(screen.getByLabelText(/FBA weight handling/).value).toBe('ixd');
  });

  it('shows a failed status request as an error with retry, not as an empty card', async () => {
    api.fetchAmazonPublishedRateCard.mockRejectedValue(new Error('boom'));
    show();
    expect((await screen.findByRole('alert')).textContent).toContain('boom');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });
});
