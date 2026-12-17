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
vi.mock('../api/client', () => new Proxy({}, {
  get(_target, name) {
    if (name === '__esModule') return true;
    if (name === 'then') return undefined;
    if (name === 'fetchOutstandingOrders') {
      return () => Promise.resolve({
        data: [orderRow('A', '60+ days'), orderRow('B', '31-60 days'), orderRow('C', '0-15 days')],
        total: 3, page: 1, pageSize: 50,
      });
    }
    return () => Promise.resolve({});
  },
  has: () => true,
}));
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { role: 'operator', email: 'u@example.test' } }) }));

const { default: OutstandingPaymentsPage } = await import('../pages/OutstandingPaymentsPage');

afterEach(cleanup);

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
