// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import SopDataUploadPage from '../pages/SopDataUploadPage';

afterEach(() => cleanup());

const renderPage = () => render(
  <MemoryRouter useTransitions={false} initialEntries={['/sop/data-upload']}>
    <SopDataUploadPage />
  </MemoryRouter>,
);

describe('Data Upload SOP page (Flipkart)', () => {
  it('shows the marketplace-wise card with the Flipkart order steps from the SOP workbook', () => {
    renderPage();
    expect(screen.getByText(/Data Upload SOP — Marketplace wise/)).toBeTruthy();
    expect(screen.getByText('Remove double quotes from SKU and FSN columns')).toBeTruthy();
    expect(screen.getByText('Mention the upload month in Remarks')).toBeTruthy();
    expect(screen.getAllByText(/Report Center/).length).toBeGreaterThan(0);
    expect(screen.getByAltText(/Sales \/ Orders selected/)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Open Uploads/ }).getAttribute('href'))
      .toContain('dataset=orders');
  });

  it('switches to the payment flow with its steps and FK settlement screenshot', () => {
    renderPage();
    fireEvent.click(screen.getByRole('tab', { name: 'Payment Data Upload' }));
    expect(screen.getAllByText('Settled Transactions').length).toBeGreaterThan(0);
    expect(screen.getByText('Choose file type: FK Settlement Reports')).toBeTruthy();
    expect(screen.getByAltText(/FK Settlement Report selected/)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Open Uploads/ }).getAttribute('href'))
      .toContain('dataset=fk-settlement');
  });

  it('switches to the return flow', () => {
    renderPage();
    fireEvent.click(screen.getByRole('tab', { name: 'Return Data Upload' }));
    expect(screen.getAllByText('Fulfillment Report').length).toBeGreaterThan(0);
    expect(screen.getByAltText(/Returns selected/)).toBeTruthy();
  });
});
