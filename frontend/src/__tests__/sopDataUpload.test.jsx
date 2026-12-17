// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = { role: 'admin' };
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { role: auth.role, email: 'u@example.test' } }) }));

import SopDataUploadPage from '../pages/SopDataUploadPage';
import { FLIPKART_UPLOAD_SOP } from '../data/flipkartUploadSop';
import uploadPageSource from '../pages/UploadPage.jsx?raw';

afterEach(() => cleanup());
beforeEach(() => { auth.role = 'admin'; localStorage.removeItem('sop-lang'); });

const renderPage = (entry = '/sop/data-upload') => render(
  <MemoryRouter useTransitions={false} initialEntries={[entry]}>
    <SopDataUploadPage />
  </MemoryRouter>,
);

function BareNavProbe() {
  const nav = useNavigate();
  return <button type="button" onClick={() => nav('/sop/data-upload')}>bare-nav</button>;
}

describe('Data Upload SOP page (Flipkart) guided stepper', () => {
  it('search filters steps, print button fires, last-updated shows', () => {
    const printSpy = vi.spyOn(window, 'print').mockImplementation(() => {});
    const { container } = renderPage();
    expect(screen.getAllByText(/Last updated: 12 Dec 2026/).length).toBeGreaterThan(0);
    fireEvent.change(screen.getByLabelText('Search steps…'), { target: { value: 'warehouse city' } });
    const aside = within(container.querySelector('aside'));
    expect(aside.getByText(/VLOOKUP warehouse city/)).toBeTruthy();
    expect(aside.queryByText(/Remove double quotes/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Print / PDF' }));
    expect(printSpy).toHaveBeenCalled();
    printSpy.mockRestore();
  });

  it('opens the flow named by ?flow= (Uploads page deep link)', () => {
    renderPage('/sop/data-upload?flow=payment');
    expect(screen.getByText(/1 \/ 16/)).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Payment Data Upload' }).getAttribute('aria-selected')).toBe('true');
  });

  it('deep-links a step with ?step= and falls back on bad params', () => {
    renderPage('/sop/data-upload?flow=returns&step=returns-03');
    expect(screen.getByText(/3 \/ 17/)).toBeTruthy();
    cleanup();
    renderPage('/sop/data-upload?flow=nope&step=orders-99');
    expect(screen.getByText(/1 \/ 24/)).toBeTruthy();
  });

  it('resets to the first flow/step when arriving via the bare sidebar path', () => {
    render(
      <MemoryRouter useTransitions={false} initialEntries={['/sop/data-upload?flow=payment&step=payment-05']}>
        <SopDataUploadPage />
        <BareNavProbe />
      </MemoryRouter>,
    );
    expect(screen.getByText(/5 \/ 16/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'bare-nav' }));
    expect(screen.getByText(/1 \/ 24/)).toBeTruthy();
  });

  it('Back/Next move through steps and Back is disabled on the first', () => {
    renderPage();
    const back = screen.getByRole('button', { name: /Back/ });
    expect(back.disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /Next/ }));
    expect(screen.getByText(/2 \/ 24/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Back/ }));
    expect(screen.getByText(/1 \/ 24/)).toBeTruthy();
  });

  it('picking a search result navigates and clears the search', () => {
    const { container } = renderPage();
    fireEvent.change(screen.getByLabelText('Search steps…'), { target: { value: 'warehouse city' } });
    fireEvent.click(within(container.querySelector('aside')).getByRole('button', { name: /VLOOKUP warehouse/ }));
    expect(screen.getByText(/17 \/ 24/)).toBeTruthy();
    expect(screen.getByLabelText('Search steps…').value).toBe('');
  });

  it('shows the active step with its screenshot, highlight and Open Uploads on the last step', () => {
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: /3\. Report Center/ }));
    expect(screen.getByText(/3 \/ 24/)).toBeTruthy();
    expect(screen.getAllByAltText(/Report Center list/).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Enlarge screenshot' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^24\. Mention/ }));
    expect(screen.getByText(/24 \/ 24/)).toBeTruthy();
    expect(screen.getAllByAltText(/Sales \/ Orders selected/).length).toBeGreaterThan(0);
    expect(screen.getByRole('link', { name: /Open Uploads/ }).getAttribute('href')).toContain('dataset=orders');
  });

  it('enlarge opens the viewer; Escape closes it and returns focus', () => {
    renderPage('/sop/data-upload?flow=orders&step=orders-07');
    const enlarge = screen.getByRole('button', { name: 'Enlarge screenshot' });
    enlarge.focus(); // a real click focuses the button before opening
    fireEvent.click(enlarge);
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(enlarge);
  });

  it('hides Open Uploads from non-operator roles', () => {
    auth.role = 'viewer';
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: /^24\. Mention/ }));
    expect(screen.queryByRole('link', { name: /Open Uploads/ })).toBeNull();
  });

  it('switches to the payment flow with its steps and FK settlement screenshot', () => {
    renderPage();
    fireEvent.click(screen.getByRole('tab', { name: 'Payment Data Upload' }));
    expect(screen.getByText(/1 \/ 16/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^13\. Choose file type: FK Settlement/ }));
    expect(screen.getAllByAltText(/FK Settlement Report selected/).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: /^16\. Mention/ }));
    expect(screen.getByRole('link', { name: /Open Uploads/ }).getAttribute('href')).toContain('dataset=fk-settlement');
  });

  it('shows newcomer detail and watch-out guidance per step', () => {
    renderPage();
    expect(screen.getAllByText(/Open Flipkart Seller Hub at seller\.flipkart\.com/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Use the Before Discount Amount column/).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: /6\. Sales Reports/ }));
    expect(screen.getAllByText(/Inside Tax Reports, choose the Sales Report item/).length).toBeGreaterThan(0);
  });

  it('switches the whole SOP to Hindi and remembers the choice', () => {
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'हिंदी' }));
    expect(screen.getByText(/1 \/ 24/)).toBeTruthy();
    expect(screen.getAllByText(/Flipkart Seller Hub पर जाएँ/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/seller\.flipkart\.com पर खोलें|Flipkart Seller Hub खोलें/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Open Flipkart Seller Hub at seller\.flipkart\.com/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /3\. Report Center/ }));
    expect(screen.getAllByText(/Generated होने पर Download दबाएँ/).length).toBeGreaterThan(0);
    expect(screen.getByText(/डेटा अपलोड SOP — मार्केटप्लेस के अनुसार/)).toBeTruthy();
    expect(localStorage.getItem('sop-lang')).toBe('hi');
    fireEvent.click(screen.getByRole('button', { name: 'English' }));
    expect(screen.getAllByText('Go to Flipkart Seller Hub').length).toBeGreaterThan(0);
    expect(localStorage.getItem('sop-lang')).toBe('en');
  });

  it('switches to the return flow', () => {
    const { container } = renderPage();
    fireEvent.click(screen.getByRole('tab', { name: 'Return Data Upload' }));
    expect(screen.getByText(/1 \/ 17/)).toBeTruthy();
    expect(within(container.querySelector('aside')).getByText(/Fulfillment Report/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /11\. Go to ReconCentral/ }));
    expect(screen.getAllByAltText(/Returns selected/).length).toBeGreaterThan(0);
  });

  it('quotes the Uploads page text as the page reads today', () => {
    const sop = JSON.stringify(FLIPKART_UPLOAD_SOP);
    const buttons = [...sop.matchAll(/button on UploadPage\.jsx reads ([^.,]+)/g)].map(m => m[1]);
    const destinations = FLIPKART_UPLOAD_SOP.flows.map(f => f.checklist.en.destination.match(/Uploads → Flipkart → ([^,]+),/)[1]);
    expect(buttons).toEqual(['Sales / orders', 'Returns', 'FK settlement report']);
    expect(destinations).toEqual(['Sales / orders', 'Returns', 'FK settlement report']);
    // datasetLabel is shown as the Uploads path in captions and the "Open Uploads (…)" link.
    expect(FLIPKART_UPLOAD_SOP.flows.map(f => f.datasetLabel)).toEqual(destinations);
    for (const label of [...buttons, ...destinations]) expect(uploadPageSource).toContain(`label: '${label}'`);
    for (const text of ['Select dataset type', 'Ready to upload', 'Drag & drop your file here']) {
      expect(uploadPageSource).toContain(text);
      expect(sop).toContain(text);
    }
    for (const stale of ['Select Dataset Type', 'Ready to Upload', 'Sales / Orders', 'Drag and Drop']) expect(sop).not.toContain(stale);
  });

  it('print tree contains the complete flow and the last-updated line uses accessible colour', () => {
    const { container } = renderPage();
    const printTree = container.querySelector('.print\\:block');
    expect(printTree).toBeTruthy();
    expect(printTree.textContent).toContain('24. Mention the upload month in Remarks');
    expect(printTree.textContent).toContain('Before Discount Amount');
    expect(screen.getAllByText(/Last updated:/)[0].className).toContain('text-secondary');
    expect(screen.getAllByText(/Last updated:/)[0].className).not.toContain('text-outline');
  });
});
