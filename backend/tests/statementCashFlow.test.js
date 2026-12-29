import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// The Statements cash view (GET /api/settlement/sale-statement → cashFlow) against a mocked pool. All amounts are synthetic.
const mocks = vi.hoisted(() => ({ sql: [] }));
const month = (name, fields) => ({ payment_month: name, month_sort: new Date(`1 ${name.replace('-', ' ')}`), ...fields });

vi.mock('../db/index.js', async (importOriginal) => ({
  ...(await importOriginal()),
  isDbConfigured: async () => true,
  getPool: () => {
    const query = async (sql) => {
      mocks.sql.push(String(sql));
      if (/pg_stat_user_tables/.test(sql)) return { rows: [{ version: '1' }] };
      if (/pg_export_snapshot/.test(sql)) return { rows: [{ id: '00000001-1' }] };
      if (/AS cash_out/.test(sql)) return { rows: [month('Apr-2026', { settled_count: '3', cash_in: '1000', cash_out: '200', spf: '50' })] };
      if (/AS kind|\) n\s+WHERE line_date/.test(sql)) {
        return { rows: [month('Apr-2026', { ads: '-30', storage: '-20', other: '5' }), month('May-2026', { ads: '-7', storage: '0', other: '0' })] };
      }
      return { rows: [] };
    };
    // The statements read on checked-out clients; they answer like the pool.
    return { query, connect: async () => ({ query, release: () => {} }) };
  },
}));

const { default: dataRouter } = await import('../routes/data.js');
const { SETTLEMENT_FEE_SUMS_SQL } = await import('../services/orderSettlementTotals.js');
const { nonOrderCashLinesSql } = await import('../services/statementCash.js');

let server;
beforeAll(async () => {
  const app = express();
  app.use('/api', dataRouter);
  server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
});
afterAll(() => new Promise(resolve => server.close(resolve)));

describe('Statements: bank receipts by payment month', () => {
  it('adds account-level lines to cash in and never applies fees or SPF a second time', async () => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/settlement/sale-statement?marketplace=flipkart`);
    const { cashFlow } = await res.json();
    expect(cashFlow).toMatchObject([
      { paymentMonth: 'Apr-2026', settledCount: 3, cashIn: 1000, cashOut: 200, spf: 50, ads: -30, storage: -20, other: 5, totalReceived: 955 },
      { paymentMonth: 'May-2026', settledCount: 0, cashIn: 0, cashOut: 0, ads: -7, totalReceived: -7 },
    ]);
    const cashSql = mocks.sql.find(sql => /AS cash_out/.test(sql));
    // Only Myntra keeps the refunded principal in bank_settlement; fees follow the order_settlement_totals_by_seller rule.
    expect(cashSql).toContain("SUM(bank_settlement + CASE WHEN marketplace = 'myntra' THEN refund ELSE 0 END) AS cash_in");
    expect(cashSql).toContain(SETTLEMENT_FEE_SUMS_SQL);
  });

  it('reads each marketplace only its own account-level lines, with named columns', () => {
    const tables = mp => [...(nonOrderCashLinesSql(mp) || '').matchAll(/FROM (fk_\w+|amazon_\w+|mp_invoices)/g)].map(m => m[1]);
    expect(tables('flipkart')).toEqual(['fk_ads', 'fk_google_ads', 'fk_storage_recall', 'fk_spf_claims']);
    expect(tables('amazon')).toEqual(['amazon_settlement_lines']);
    expect(tables('myntra_ej')).toEqual(['mp_invoices']);
    expect(tables('')).toHaveLength(6);
    expect(nonOrderCashLinesSql('shopsy')).toBeNull();
    expect(nonOrderCashLinesSql('meesho')).toBeNull();
    expect(nonOrderCashLinesSql('myntra_vb')).toContain("COALESCE(seller_account, 'myntra_vb') = 'myntra_vb'");
    // A UNION takes its column names from the first SELECT, whichever marketplace puts it there.
    for (const mp of ['flipkart', 'amazon', 'myntra']) {
      expect(nonOrderCashLinesSql(mp).split('UNION ALL')[0]).toMatch(/AS line_date,[\s\S]*AS kind,[\s\S]*\bamount\b/);
    }
  });
});
