import { describe, expect, it, vi } from 'vitest';
import {
  getSkuSettlementBenchmark,
  getSkuSettlementMonths,
} from '../services/skuSettlementBenchmark.js';

/** The months are read from the pool, the report on one connection of it. */
const poolOf = answer => {
  const query = vi.fn(answer);
  return { query, connect: async () => ({ query, release() {} }) };
};
const reportCall = pool => pool.query.mock.calls.find(([sql]) => sql.includes('source_rows'));

function invoiceBenchmarkPool() {
  return poolOf(async sql => {
    if (sql.includes('SELECT DISTINCT TO_CHAR(DATE_TRUNC')) {
      return { rows: [{ month: '2026-04' }, { month: '2026-03' }] };
    }
    return {
      rows: [{
        seller_account: 'myntra_ej', sku: 'SKU-1', delivered_orders: 5, units: 5,
        representative_settlement: '430', exact_median: '430', min_settlement: '429.5', max_settlement: '430.5',
        tolerance_orders: 5, tolerance_units: 5,
        previous_representative_settlement: '427', previous_exact_median: '427',
        change_from_previous: '3', has_change_alert: true,
      }],
    };
  });
}

describe('SKU settlement benchmark invoice sources', () => {
  it('uses paid, positive, dated Myntra invoice lines and preserves the selected account', async () => {
    const pool = invoiceBenchmarkPool();

    const report = await getSkuSettlementBenchmark(pool, { marketplace: 'myntra', month: '2026-04' });

    expect(report.sourceReady).toBe(true);
    expect(report.rows[0]).toMatchObject({ seller_account: 'myntra_ej', representative_settlement: 430, has_change_alert: true });
    const [sql, params] = reportCall(pool);
    expect(sql).toContain('FROM mp_invoices i');
    expect(sql).toContain('DATE_TRUNC(\'month\', i.invoice_date)');
    expect(sql).toContain('AND i.invoice_date >= $1::date');
    expect(sql).toContain("LOWER(TRIM(COALESCE(i.status, ''))) = 'paid'");
    expect(sql).toContain('COALESCE(i.amount_received, 0) > 0');
    expect(params).toEqual(['2026-03-01', '2026-05-01', '2026-04-01', '2026-03-01', 'myntra']);
    // Without it PostgreSQL compares every SKU with every other one and runs into the statement timeout.
    const sent = pool.query.mock.calls.map(([text]) => text);
    expect(sent.indexOf('SET LOCAL enable_nestloop = off')).toBe(sent.indexOf(sql) - 1);
  });

  it('gets Meesho settlement months from the native suborder rollup, not from invoice rows', async () => {
    const pool = invoiceBenchmarkPool();

    await expect(getSkuSettlementMonths(pool, 'meesho')).resolves.toEqual(['2026-04', '2026-03']);
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toContain('FROM meesho_suborder_rollup r');
    expect(sql).not.toContain('mp_invoices');
    expect(sql).toContain("r.lifecycle_status = 'Delivered'");
    expect(sql).toContain('NOT r.has_return');
    expect(params).toEqual([]);
  });

  it('prices a Meesho suborder by its whole settlement, per seller account and order month', async () => {
    const pool = poolOf(async sql => (sql.includes('SELECT DISTINCT TO_CHAR') ? { rows: [{ month: '2026-07' }] } : { rows: [] }));
    await getSkuSettlementBenchmark(pool, { marketplace: 'meesho', month: '2026-07' });
    const [sql, params] = reportCall(pool);
    expect(sql).toContain('r.final_settlement::numeric AS net_settlement');
    expect(sql).toContain('r.seller_account AS seller_account');
    expect(sql).toContain("DATE_TRUNC('month', r.first_order_date)");
    expect(sql).not.toContain('mp_invoices');
    expect(params).toEqual(['2026-06-01', '2026-08-01', '2026-07-01', '2026-06-01']);
  });

  it('uses order month and positive, non-returned sales for Flipkart and Amazon', async () => {
    const pool = poolOf(async sql => (sql.includes('SELECT DISTINCT TO_CHAR') ? { rows: [{ month: '2026-07' }] } : { rows: [] }));

    await getSkuSettlementBenchmark(pool, { marketplace: 'flipkart', month: '2026-07' });
    const [flipkartSql] = reportCall(pool);
    expect(flipkartSql).toContain("DATE_TRUNC('month', o.order_date)::date AS order_month");
    expect(flipkartSql).toContain('COALESCE(f.bank_settlement, 0) > 0');
    expect(flipkartSql).toContain('returned_items AS MATERIALIZED');
    expect(flipkartSql).not.toContain('f.payment_date >= $1::date');

    pool.query.mockClear();
    await getSkuSettlementBenchmark(pool, { marketplace: 'amazon', month: '2026-07' });
    const [amazonSql] = reportCall(pool);
    expect(amazonSql).toContain("DATE_TRUNC('month', o.order_date)::date AS order_month");
    expect(amazonSql).toContain('excluded_order_lines AS MATERIALIZED');
    expect(amazonSql).toContain('SUM(CASE WHEN COALESCE(a.net_settlement, 0) > 0');
    expect(amazonSql).not.toContain('a.posted_month >= $1::date');
  });
});
