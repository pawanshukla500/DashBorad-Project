// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = { role: 'admin' };
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { role: auth.role, email: 'u@example.test' } }) }));

import SopDataUploadPage from '../pages/SopDataUploadPage';
import { FLIPKART_UPLOAD_SOP } from '../data/flipkartUploadSop';
import { MYNTRA_UPLOAD_SOP } from '../data/myntraUploadSop';
import { DATA_TYPE_KEYS_BY_MARKETPLACE } from '../utils/uploadLinks';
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

describe('Data Upload SOP page (Myntra) guided stepper', () => {
  it('opens Myntra from ?marketplace= with orders, returns and payment flows', () => {
    renderPage('/sop/data-upload?marketplace=myntra');
    expect(screen.getByText(/1 \/ 15/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Myntra' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('tab', { name: 'Return Data Upload' }));
    expect(screen.getByText(/1 \/ 9/)).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Payment Data Upload' }));
    expect(screen.getByText(/1 \/ 12/)).toBeTruthy();
    expect(screen.getAllByText(/Prepaid and Postpaid/).length).toBeGreaterThan(0);
  });

  it('payment flow uploads Prepaid first, then Postpaid, into Invoice / payment', () => {
    renderPage('/sop/data-upload?marketplace=myntra&flow=payment');
    fireEvent.click(screen.getByRole('button', { name: /^8\. Upload the Prepaid/ }));
    expect(screen.getByText(/8 \/ 12/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^9\. Upload the Postpaid/ }));
    expect(screen.getByText(/9 \/ 12/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^12\. Verify in Payment Check/ }));
    expect(screen.getByRole('link', { name: /Open Uploads/ }).getAttribute('href')).toContain('account=myntra_vb');
    expect(screen.getByRole('link', { name: /Open Uploads/ }).getAttribute('href')).toContain('dataset=myntra-invoices');
  });

  it('EJ account picker retargets Open Uploads and Hindi covers Myntra steps', () => {
    renderPage('/sop/data-upload?marketplace=myntra&flow=orders');
    fireEvent.click(screen.getByRole('button', { name: /Myntra \(EJ\) 45833/ }));
    fireEvent.click(screen.getByRole('button', { name: /^15\. Verify the orders/ }));
    expect(screen.getByRole('link', { name: /Open Uploads/ }).getAttribute('href')).toContain('account=myntra_ej');
    expect(screen.getByRole('link', { name: /Open Uploads/ }).getAttribute('href')).toContain('dataset=myntra-orders');
    fireEvent.click(screen.getByRole('button', { name: 'हिंदी' }));
    expect(screen.getAllByText(/Myntra Partner Portal पर जाकर sign in करें/).length).toBeGreaterThan(0);
  });

  it('keeps the marketplace, account and step in the address, so a reload or Back lands on the same guide', () => {
    let address;
    const Address = () => { address = useLocation().search; return null; };
    const open = entry => render(<MemoryRouter useTransitions={false} initialEntries={[entry]}><SopDataUploadPage /><Address /><BareNavProbe /></MemoryRouter>);
    open('/sop/data-upload?marketplace=myntra&flow=orders&step=orders-02');
    fireEvent.click(screen.getByRole('button', { name: /Myntra \(EJ\) 45833/ }));
    fireEvent.click(screen.getByRole('button', { name: /Next/ }));
    expect(address).toBe('?marketplace=myntra&account=myntra_ej&flow=orders&step=orders-03');
    cleanup();
    open(`/sop/data-upload${address}`);
    expect(screen.getByText(/3 \/ 15/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Myntra \(EJ\) 45833/ }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'bare-nav' }));
    expect(screen.getByText(/1 \/ 24/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Myntra' }));
    fireEvent.click(screen.getByRole('button', { name: 'Flipkart' }));
    expect(address).toBe('?marketplace=flipkart&flow=orders&step=orders-01');
  });

  it('shows the captured portal screenshots with the step they belong to', () => {
    renderPage('/sop/data-upload?marketplace=myntra&flow=orders&step=orders-03');
    expect(screen.getByText(/3 \/ 15/)).toBeTruthy();
    expect(screen.getAllByAltText(/REPORT dropdown open with Seller_Orders_Report/).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('tab', { name: 'Payment Data Upload' }));
    expect(screen.getAllByAltText(/Financial Report page with Monthly Reports/).length).toBeGreaterThan(0);
  });

  it('Myntra datasets and labels match the Uploads page exactly', () => {
    expect(MYNTRA_UPLOAD_SOP.flows.map(f => f.dataset)).toEqual(DATA_TYPE_KEYS_BY_MARKETPLACE.myntra);
    expect(MYNTRA_UPLOAD_SOP.flows.map(f => f.datasetLabel)).toEqual(['Sales / orders', 'Returns', 'Invoice / payment']);
    for (const label of MYNTRA_UPLOAD_SOP.flows.map(f => f.datasetLabel)) expect(uploadPageSource).toContain(`label: '${label}'`);
    const sop = JSON.stringify(MYNTRA_UPLOAD_SOP);
    for (const text of ['Drag & drop your file here', 'Select dataset type', 'Download template (with 2–3 sample rows)', 'Add a remark for this upload (optional)']) {
      expect(uploadPageSource).toContain(text);
      expect(sop).toContain(text);
    }
    expect(sop).toContain('10708');
    expect(sop).toContain('45833');
    expect(sop).toContain('Prepaid');
    expect(sop).toContain('Postpaid');
  });
});
