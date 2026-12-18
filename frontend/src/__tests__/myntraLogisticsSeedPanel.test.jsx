// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  seedMyntraLogisticsText: vi.fn(),
}));
vi.mock('../api/client', () => api);

const { default: MyntraLogisticsSeedPanel } = await import('../components/MyntraLogisticsSeedPanel');

const CAPTURE = 'Reverse Logistics\nLevel 1 106 127 182';

function fillForm() {
  fireEvent.change(screen.getByLabelText('Effective from'), { target: { value: '2026-04-13' } });
  fireEvent.change(screen.getByLabelText('Captured card text'), { target: { value: CAPTURE } });
}

beforeEach(() => {
  api.seedMyntraLogisticsText.mockReset();
  api.seedMyntraLogisticsText.mockResolvedValue({
    dryRun: true, sellerAccount: 'myntra_vb', rows: 3,
    skipped: [{ feeFamily: 'reverse', levelLabel: 'Level 91', zone: 'L', reason: 'not_listed' }],
    sample: [{ feeFamily: 'reverse', levelLabel: 'Level 1', zone: 'Z', amount: 127 }],
  });
});
afterEach(cleanup);

describe('Myntra logistics seed panel', () => {
  it('previews a dry run with the verified seller pair and shows rows and skips', async () => {
    render(<MyntraLogisticsSeedPanel />);
    fillForm();
    fireEvent.click(screen.getByRole('button', { name: 'Preview rows' }));
    await waitFor(() => expect(api.seedMyntraLogisticsText).toHaveBeenCalled());
    const payload = api.seedMyntraLogisticsText.mock.calls[0][0];
    expect(payload).toMatchObject({
      sellerAccount: 'myntra_vb', verifiedSellerId: '10708',
      effectiveFrom: '2026-04-13', dryRun: true,
    });
    expect(payload.text).toContain('Level 1 106 127 182');
    expect(await screen.findByText(/3 rows ready/)).toBeTruthy();
    expect(screen.getByText(/Level 91 · zone L · not listed/)).toBeTruthy();
  });

  it('seeds only after preview and an explicit confirm', async () => {
    render(<MyntraLogisticsSeedPanel />);
    fillForm();
    fireEvent.click(screen.getByRole('button', { name: 'Preview rows' }));
    await screen.findByText(/3 rows ready/);
    api.seedMyntraLogisticsText.mockResolvedValue({ sellerAccount: 'myntra_vb', inserted: 3, skipped: [] });
    fireEvent.click(screen.getByRole('button', { name: 'Seed card' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm seed' }));
    await waitFor(() => expect(api.seedMyntraLogisticsText).toHaveBeenCalledTimes(2));
    expect(api.seedMyntraLogisticsText.mock.calls[1][0]).toMatchObject({ dryRun: false });
    expect(await screen.findByText(/Inserted 3 rows/)).toBeTruthy();
  });

  it('starts on the page account when opened from EJ', async () => {
    render(<MyntraLogisticsSeedPanel initialAccount="myntra_ej" />);
    expect(screen.getByLabelText('Seller ID shown in portal').value).toBe('45833');
    fillForm();
    fireEvent.click(screen.getByRole('button', { name: 'Preview rows' }));
    await waitFor(() => expect(api.seedMyntraLogisticsText).toHaveBeenCalled());
    expect(api.seedMyntraLogisticsText.mock.calls[0][0]).toMatchObject({ sellerAccount: 'myntra_ej', verifiedSellerId: '45833' });
  });

  it('locks the form while a preview is in flight so no edit can race it', async () => {
    let resolvePreview;
    api.seedMyntraLogisticsText.mockImplementation(() => new Promise(resolve => { resolvePreview = resolve; }));
    render(<MyntraLogisticsSeedPanel />);
    fillForm();
    fireEvent.click(screen.getByRole('button', { name: 'Preview rows' }));
    expect(screen.getByLabelText('Captured card text').disabled).toBe(true);
    resolvePreview({ dryRun: true, sellerAccount: 'myntra_vb', rows: 3, skipped: [], sample: [] });
    expect(await screen.findByText(/3 rows ready/)).toBeTruthy();
    expect(screen.getByLabelText('Captured card text').disabled).toBe(false);
  });

  it('drops the confirm step when a re-preview fails', async () => {
    render(<MyntraLogisticsSeedPanel />);
    fillForm();
    fireEvent.click(screen.getByRole('button', { name: 'Preview rows' }));
    await screen.findByText(/3 rows ready/);
    fireEvent.click(screen.getByRole('button', { name: 'Seed card' }));
    expect(screen.getByRole('button', { name: 'Confirm seed' })).toBeTruthy();
    api.seedMyntraLogisticsText.mockRejectedValueOnce({ response: { data: { error: 'preview unavailable' } } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview rows' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Confirm seed' })).toBeNull();
  });

  it('follows the page account when it switches from VB to EJ', async () => {
    const { rerender } = render(<MyntraLogisticsSeedPanel initialAccount="myntra_vb" />);
    expect(screen.getByLabelText('Seller ID shown in portal').value).toBe('10708');
    rerender(<MyntraLogisticsSeedPanel initialAccount="myntra_ej" />);
    expect(screen.getByLabelText('Seller account').value).toBe('myntra_ej');
    expect(screen.getByLabelText('Seller ID shown in portal').value).toBe('45833');
  });

  it('moves focus to Confirm seed when the confirm step appears', async () => {
    render(<MyntraLogisticsSeedPanel />);
    fillForm();
    fireEvent.click(screen.getByRole('button', { name: 'Preview rows' }));
    await screen.findByText(/3 rows ready/);
    fireEvent.click(screen.getByRole('button', { name: 'Seed card' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Confirm seed' }));
  });

  it('discards a preview that returns after the page account switched', async () => {
    let resolvePreview;
    api.seedMyntraLogisticsText.mockImplementation(() => new Promise(resolve => { resolvePreview = resolve; }));
    const { rerender } = render(<MyntraLogisticsSeedPanel initialAccount="myntra_vb" />);
    fillForm();
    fireEvent.click(screen.getByRole('button', { name: 'Preview rows' }));
    rerender(<MyntraLogisticsSeedPanel initialAccount="myntra_ej" />);
    resolvePreview({ dryRun: true, sellerAccount: 'myntra_vb', rows: 3, skipped: [], sample: [] });
    // The VB preview must not land under EJ: no rows-ready, Seed stays disabled.
    await waitFor(() => expect(screen.getByLabelText('Captured card text').disabled).toBe(false));
    expect(screen.queryByText(/rows ready/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Seed card' }).disabled).toBe(true);
  });

  it('shows the server refusal instead of a success state', async () => {
    api.seedMyntraLogisticsText.mockRejectedValue({
      response: { data: { error: 'Capture could not be seeded: 1 level line(s) could not be parsed.' } },
    });
    render(<MyntraLogisticsSeedPanel />);
    fillForm();
    fireEvent.click(screen.getByRole('button', { name: 'Preview rows' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByText(/could not be parsed/)).toBeTruthy();
    expect(screen.queryByText(/rows ready/)).toBeNull();
  });
});
