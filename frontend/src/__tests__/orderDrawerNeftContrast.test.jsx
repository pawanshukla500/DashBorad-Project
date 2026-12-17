// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Illustrative figures only.
vi.mock('../api/client', () => new Proxy({}, {
  get(_target, name) {
    if (name === '__esModule') return true;
    if (name === 'then') return undefined;
    if (name === 'fetchOrderDetail') {
      return () => Promise.resolve({
        order: { orderItemId: 'OI-NEFT-1', category: 'Kurta Sets', qty: 1, finalInvoiceAmount: 1249, marketplace: 'flipkart' },
        returnInfo: null, bankReceived: 868.42, refundAmount: 0, settlementStatus: 'Settled', rcAudit: null,
        settlementRows: [
          { neftId: 'N-1', neftType: 'Forward', paymentDate: '2026-10-07', saleAmount: 1249, commission: -224.82, bankSettlement: 1024.18 },
          { neftId: 'N-2', neftType: 'Reverse', paymentDate: '2026-10-14', saleAmount: 0, commission: -10, bankSettlement: -10 },
        ],
      });
    }
    return () => Promise.resolve(null);
  },
  has: () => true,
}));
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { role: 'admin', email: 'admin@example.test' } }) }));

const { default: OrderDetailDrawer } = await import('../components/OrderDetailDrawer');

afterEach(cleanup);

describe('order drawer › Settlement by NEFT cycle', () => {
  it('prints deductions in rose-700 and the tinted Till date total in the 800 shades', async () => {
    render(<OrderDetailDrawer orderItemId="OI-NEFT-1" onClose={() => {}} />);
    // rose-600 on the grey rows and the tinted Till date column measured 3.8-4.3:1, below 4.5:1.
    const cells = await screen.findAllByText('−₹224.82');
    expect(cells.length).toBeGreaterThan(0);
    for (const cell of cells) expect(cell.className).toContain('text-rose-700');
    const totals = screen.getAllByText('−₹234.82');
    expect(totals.length).toBeGreaterThan(0);
    for (const total of totals) expect(total.className).toContain('text-rose-800');
    const sales = screen.getAllByText('+₹1249.00').filter(el => el.className.includes('font-semibold'));
    expect(sales.length).toBeGreaterThan(0);
    for (const sale of sales) expect(sale.className).toContain('text-emerald-800');
  });
});
