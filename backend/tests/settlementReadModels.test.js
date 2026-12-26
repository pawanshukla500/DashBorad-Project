import { describe, expect, it, vi } from 'vitest';
import {
  ORDER_SETTLEMENT_TOTALS_LOCK_KEY,
  ORDER_SETTLEMENT_TOTALS_SELECT,
  refreshOrderSettlementTotals,
} from '../services/orderSettlementTotals.js';
import { amazonReportingRollupUnifiedSelect } from '../services/amazonSettlementReportingRollups.js';
import { SETT_CTE } from '../services/settlementSql.js';

function recordingQueryable(results = {}) {
  const statements = [];
  const query = vi.fn(async (sql, params) => {
    const text = String(sql).replace(/\s+/g, ' ').trim();
    statements.push({ text, params });
    const match = Object.entries(results).find(([prefix]) => text.startsWith(prefix));
    if (match && match[1] instanceof Error) throw match[1];
    return match ? match[1] : { rowCount: 0 };
  });
  return { query, statements };
}

describe('settlement reporting read models', () => {
  it('serializes rebuilds, builds the model once and writes only changed rows', async () => {
    const { query, statements } = recordingQueryable({
      'CREATE TEMP TABLE': { rowCount: 42 },
      'DELETE FROM order_settlement_totals_by_seller': { rowCount: 2 },
      'INSERT INTO order_settlement_totals_by_seller': { rowCount: 5 },
    });

    await expect(refreshOrderSettlementTotals({ query })).resolves.toEqual({ rowsRefreshed: 42, rowsChanged: 7 });

    const texts = statements.map(statement => statement.text);
    expect(texts[0]).toBe('SELECT pg_advisory_xact_lock($1)');
    expect(statements[0].params).toEqual([ORDER_SETTLEMENT_TOTALS_LOCK_KEY]);
    const create = texts.find(text => text.startsWith('CREATE TEMP TABLE order_settlement_totals_next ON COMMIT DROP'));
    expect(create).toContain('FROM unified_settlements');
    expect(create).toContain('GROUP BY order_item_id');
    expect(texts).toContain('ANALYZE order_settlement_totals_next');
    const remove = texts.find(text => text.startsWith('DELETE FROM order_settlement_totals_by_seller'));
    expect(remove).toContain('WHERE NOT EXISTS');
    const upsert = texts.find(text => text.startsWith('INSERT INTO order_settlement_totals_by_seller'));
    expect(upsert).toContain('ON CONFLICT (order_item_id, order_scope) DO UPDATE SET');
    expect(upsert).toContain('IS DISTINCT FROM');
    // Every stored metric is compared and updated, so the end state equals a full rebuild.
    for (const column of ['net_bank', 'refund_amount', 'payment_date', 'settled_row_count', 'gst_on_mp_fees', 'settled_sale_amount', 'settled_quantity']) {
      expect(upsert).toContain(`${column} = EXCLUDED.${column}`);
      expect(upsert).toContain(`EXCLUDED.${column}`);
    }
    // The fee-audit base columns compare at their stored types.
    expect(upsert).toContain('fresh.settled_sale_amount::NUMERIC(14,2)');
    expect(upsert).toContain('fresh.settled_quantity::INTEGER');
    expect(upsert).toContain('fresh.settled_row_count::BIGINT');
    // The lock precedes every write.
    expect(texts.indexOf(create)).toBeGreaterThan(0);
  });

  it('takes the fee-audit price base and units from paid rows with MAX, never SUM', () => {
    const select = ORDER_SETTLEMENT_TOTALS_SELECT.replace(/\s+/g, ' ');
    // Every marketplace but Meesho keeps its original paid-row expression in the ELSE branch.
    expect(select).toContain("COALESCE(MAX(CASE WHEN marketplace = 'meesho' THEN CASE WHEN sale_amount > 0 THEN sale_amount END ELSE CASE WHEN bank_settlement > 0 THEN sale_amount + CASE WHEN marketplace = 'flipkart' THEN COALESCE(total_offer_amount,0) + COALESCE(my_share,0) ELSE 0 END END END), 0) AS settled_sale_amount");
    expect(select).toContain("MAX(CASE WHEN marketplace = 'meesho' THEN CASE WHEN sale_amount > 0 THEN quantity END ELSE CASE WHEN bank_settlement > 0 THEN quantity END END) AS settled_quantity");
  });

  it('sums Meesho and Flipkart rows signed and keeps the paid-row ABS expression for everyone else', () => {
    const select = ORDER_SETTLEMENT_TOTALS_SELECT.replace(/\s+/g, ' ');
    for (const column of ['commission', 'fixed_fee', 'collection_fee', 'pick_pack_fee', 'shipping_fee', 'franchise_fee', 'tcs', 'tds', 'gst_on_mp_fees']) {
      expect(select).toContain(`SUM(CASE WHEN marketplace = 'meesho' THEN COALESCE(${column},0) ELSE CASE WHEN marketplace = 'flipkart' THEN -COALESCE(${column},0) ELSE CASE WHEN bank_settlement > 0 THEN ABS(COALESCE(${column},0)) ELSE 0 END END END) AS ${column}`);
    }
    expect(select).toContain("SUM(CASE WHEN marketplace = 'meesho' THEN COALESCE(reverse_shipping,0) ELSE CASE WHEN marketplace = 'flipkart' THEN -COALESCE(reverse_shipping,0) ELSE ABS(COALESCE(reverse_shipping,0)) END END) AS reverse_shipping");
    // Whatever Flipkart's Marketplace Fee holds beyond the stored columns stays in the fee total.
    expect(select).toContain("SUM(CASE WHEN marketplace = 'flipkart' THEN -COALESCE(marketplace_fee,0) + COALESCE(commission,0)");
    expect(select).toContain("SUM(CASE WHEN marketplace = 'meesho' THEN COALESCE(reverse_shipping,0) ELSE CASE WHEN bank_settlement > 0 THEN ABS(COALESCE(reverse_shipping,0)) ELSE 0 END END) AS settled_reverse_shipping");
    expect(select).toContain("COUNT(CASE WHEN marketplace = 'meesho' OR bank_settlement > 0 THEN 1 END) AS settled_row_count");
    // The refund is the explicit negative `refund` cell only; the bank sign is never used to infer one.
    expect(select).toContain('SUM(CASE WHEN refund < 0 THEN ABS(refund) ELSE 0 END) AS refund_amount');
    expect(select).toContain('SUM(bank_settlement) AS net_bank');
  });

  it('opens and commits a transaction when called with a pool', async () => {
    const { query, statements } = recordingQueryable({ 'CREATE TEMP TABLE': { rowCount: 7 } });
    const client = { query, release: vi.fn() };
    const pool = { connect: vi.fn(async () => client) };

    await expect(refreshOrderSettlementTotals(pool)).resolves.toMatchObject({ rowsRefreshed: 7 });
    expect(statements[0].text).toBe('BEGIN');
    expect(statements[1].text).toBe('SELECT pg_advisory_xact_lock($1)');
    expect(statements.at(-1).text).toBe('COMMIT');
    expect(client.release).toHaveBeenCalledOnce();
  });

  it('rolls back and releases its connection when the rebuild fails', async () => {
    const { query, statements } = recordingQueryable({ 'CREATE TEMP TABLE': new Error('statement timeout') });
    const client = { query, release: vi.fn() };
    const pool = { connect: vi.fn(async () => client) };

    await expect(refreshOrderSettlementTotals(pool)).rejects.toThrow('statement timeout');
    expect(statements.at(-1).text).toBe('ROLLBACK');
    expect(statements.some(statement => statement.text.startsWith('DELETE FROM order_settlement_totals_by_seller'))).toBe(false);
    expect(client.release).toHaveBeenCalledOnce();
  });

  it('keeps CTE consumers on the compact per-order source', () => {
    expect(SETT_CTE).toContain('SELECT * FROM order_settlement_totals_by_seller');
    expect(ORDER_SETTLEMENT_TOTALS_SELECT).toContain('GROUP BY order_item_id');
    expect(ORDER_SETTLEMENT_TOTALS_SELECT).toContain('AS negative_bank_amount');
  });

  it('re-applies signed Amazon fee netting at the historic order/day grain', () => {
    const sql = amazonReportingRollupUnifiedSelect();
    expect(sql).toContain('ABS(SUM(r.tcs)) AS tcs');
    expect(sql).toContain('ABS(SUM(r.mp_other_fee)) AS mp_other_fee');
    expect(sql).toContain('GROUP BY COALESCE(ord.order_item_id');
  });
});
