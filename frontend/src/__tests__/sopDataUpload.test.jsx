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
  it('opens the flow named by ?flow= (Uploads page deep link)', () => {
    render(
      <MemoryRouter useTransitions={false} initialEntries={['/sop/data-upload?flow=payment']}>
        <SopDataUploadPage />
      </MemoryRouter>,
    );
    expect(screen.getAllByText('Settled Transactions').length).toBeGreaterThan(0);
    cleanup();
  });
  it('shows the marketplace-wise card with the Flipkart order steps from the SOP workbook', () => {
    renderPage();
    expect(screen.getByText(/Data Upload SOP — Marketplace wise/)).toBeTruthy();
    expect(screen.getByText('Remove double quotes from SKU and FSN columns')).toBeTruthy();
    expect(screen.getByText('Mention the upload month in Remarks')).toBeTruthy();
    expect(screen.getAllByText(/Report Center/).length).toBeGreaterThan(0);
    expect(screen.getByAltText(/Sales \/ Orders selected/)).toBeTruthy();
    expect(screen.getByAltText(/Report Center list/)).toBeTruthy();
    expect(screen.getByAltText(/Tax Reports tab/)).toBeTruthy();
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

  it('shows newcomer detail and watch-out guidance per step', () => {
    renderPage();
    expect(screen.getByText(/Open Flipkart Seller Hub at seller\.flipkart\.com/)).toBeTruthy();
    expect(screen.getByText(/Inside Tax Reports, choose the Sales Report item/)).toBeTruthy();
    expect(screen.getByText(/Use the Before Discount Amount column/)).toBeTruthy();
  });

  it('switches the whole SOP to Hindi and remembers the choice', () => {
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'हिंदी' }));
    expect(screen.getByText('Flipkart Seller Hub पर जाएँ')).toBeTruthy();
    // Newcomer guidance localizes too (no English detail left in Hindi mode).
    expect(screen.getByText(/seller\.flipkart\.com पर खोलें|Flipkart Seller Hub खोलें/)).toBeTruthy();
    expect(screen.queryByText(/Open Flipkart Seller Hub at seller\.flipkart\.com/)).toBeNull();
    expect(screen.getByText(/report Generated होने पर Download दबाएँ/)).toBeTruthy();
    expect(screen.getByText(/डेटा अपलोड SOP — मार्केटप्लेस के अनुसार/)).toBeTruthy();
    expect(localStorage.getItem('sop-lang')).toBe('hi');
    fireEvent.click(screen.getByRole('button', { name: 'English' }));
    expect(screen.getByText('Go to Flipkart Seller Hub')).toBeTruthy();
    expect(localStorage.getItem('sop-lang')).toBe('en');
  });

  it('switches to the return flow', () => {
    renderPage();
    fireEvent.click(screen.getByRole('tab', { name: 'Return Data Upload' }));
    expect(screen.getAllByText('Fulfillment Report').length).toBeGreaterThan(0);
    expect(screen.getByAltText(/Returns selected/)).toBeTruthy();
  });
});
