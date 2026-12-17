// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ fetchAmazonFcMaster: vi.fn(), removeAmazonFc: vi.fn(), saveAmazonFc: vi.fn() }));
vi.mock('../api/client', () => api);

const { default: AmazonFcSettings } = await import('../pages/AmazonFcSettings');

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('Amazon FC settings accessibility', () => {
  it('names every modal field by its label and the icon-only close button', async () => {
    api.fetchAmazonFcMaster.mockResolvedValue([]);
    render(<AmazonFcSettings />);
    fireEvent.click(await screen.findByRole('button', { name: /Add new FC/ }));
    for (const label of ['FC code (e.g. BOM5)', 'Ship from city (e.g. Bhiwandi)', 'Ship from state (e.g. MAHARASHTRA)']) {
      expect(screen.getByLabelText(label).tagName, label).toBe('INPUT');
    }
    expect(screen.getByLabelText('FC type (FBA or Flex)').tagName).toBe('SELECT');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByLabelText('FC type (FBA or Flex)')).toBeNull();
  });

  it('names the error dismiss button', async () => {
    api.fetchAmazonFcMaster.mockRejectedValue(new Error('FC list unavailable'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<AmazonFcSettings />);
    expect(await screen.findByText('FC list unavailable')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss error' }));
    expect(screen.queryByText('FC list unavailable')).toBeNull();
  });
});
