// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

// GET /reconcile/outstanding/orders labels aging_bucket '0-15 days' … '60+ days' (backend/routes/reconcile.js).
const orderRow = (id, aging_bucket) => ({
  order_item_id: id, order_id: `O-${id}`, order_date: '2026-10-01', days_outstanding: 77,
  marketplace: 'flipkart', seller_account: 'default', sku: 'SKU', category: 'Kurta',
  orders_status: 'Delivered', final_invoice_amount: 500, aging_bucket,
});
const calls = vi.hoisted(() => []);
const session = vi.hoisted(() => ({ filters: {} }));
vi.mock('../context/FilterContext', () => ({ useFilters: () => ({ filters: session.filters, refreshKey: 0 }) }));
vi.mock('../api/client', () => new Proxy({}, {
  get(_target, name) {
    if (name === '__esModule') return true;
    if (name === 'then') return undefined;
    if (name === 'fetchOutstandingOrders') {
      return params => {
        calls.push([name, params]);
        return Promise.resolve({
          data: [orderRow('A', '60+ days'), orderRow('B', '31-60 days'), orderRow('C', '0-15 days')],
          total: 3, page: 1, pageSize: 50,
        });
      };
    }
    return params => { calls.push([name, params]); return Promise.resolve({}); };
  },
  has: () => true,
}));
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { role: 'operator', email: 'u@example.test' } }) }));

const { default: OutstandingPaymentsPage } = await import('../pages/OutstandingPaymentsPage');

afterEach(() => { cleanup(); calls.length = 0; session.filters = {}; });

describe('Outstanding page filters', () => {
  it('sends the marketplace, account and date filters to the summary and the drilldown', async () => {
    session.filters = { marketplace: 'myntra_ej', startDate: '2026-08-01', endDate: '2026-08-31' };
    render(
      <MemoryRouter useTransitions={false}>
        <OutstandingPaymentsPage />
      </MemoryRouter>,
    );
    await screen.findByText('60+ days', { selector: 'span' });
    const sent = name => calls.find(([called]) => called === name)[1];
    expect(sent('fetchOutstandingSummary')).toEqual({ marketplace: 'myntra_ej', startDate: '2026-08-01', endDate: '2026-08-31' });
    expect(sent('fetchOutstandingOrders')).toMatchObject({
      marketplace: 'myntra_ej', seller_account: 'myntra_ej', startDate: '2026-08-01', endDate: '2026-08-31',
    });
  });

  it('lets the marketplace filter win over a conflicting link', async () => {
    session.filters = { marketplace: 'flipkart' };
    render(
      <MemoryRouter useTransitions={false} initialEntries={['/outstanding-payments?channel=myntra&account=myntra_ej']}>
        <OutstandingPaymentsPage />
      </MemoryRouter>,
    );
    await screen.findByText('60+ days', { selector: 'span' });
    for (const [name, params] of calls.filter(([called]) => called === 'fetchOutstandingOrders')) {
      expect(params.marketplace, name).toBe('flipkart');
      expect(params.seller_account, name).toBeUndefined();
    }
  });

  it('lets the Myntra account filter win over an account-only link', async () => {
    session.filters = { marketplace: 'myntra_vb' };
    render(
      <MemoryRouter useTransitions={false} initialEntries={['/outstanding-payments?account=myntra_ej']}>
        <OutstandingPaymentsPage />
      </MemoryRouter>,
    );
    await screen.findByText('60+ days', { selector: 'span' });
    const sent = calls.filter(([called]) => called === 'fetchOutstandingOrders').at(-1)[1];
    expect(sent).toMatchObject({ marketplace: 'myntra_vb', seller_account: 'myntra_vb' });
  });
});

describe('Outstanding orders aging tier badge', () => {
  it('colours the API bucket labels by severity', async () => {
    render(
      <MemoryRouter useTransitions={false}>
        <OutstandingPaymentsPage />
      </MemoryRouter>,
    );
    const badge = async label => (await screen.findByText(label, { selector: 'span' })).className;
    expect(await badge('60+ days')).toContain('text-rose-700');
    expect(await badge('31-60 days')).toContain('text-amber-700');
    expect(await badge('0-15 days')).toContain('text-secondary');
  });
});
