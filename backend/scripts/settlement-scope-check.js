// Read-only check before releasing order_settlement_totals_by_seller (docs/ARCHITECTURE.md, Order identity).
// Counts only, in a READ ONLY transaction: node backend/scripts/settlement-scope-check.js
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { orderScopeSql } from '../services/orderScopeSql.js';

export const SETTLEMENT_SCOPE_CHECK_SQL = `
  WITH o AS MATERIALIZED (SELECT order_item_id, ${orderScopeSql('orders')} AS scope FROM orders WHERE order_item_id IS NOT NULL),
       u AS MATERIALIZED (SELECT order_item_id, ${orderScopeSql('s')} AS scope FROM unified_settlements s WHERE order_item_id IS NOT NULL GROUP BY 1, 2),
       paid AS (SELECT o.*, BOOL_OR(u.scope = o.scope) AS keeps_payment FROM o JOIN u USING (order_item_id) GROUP BY 1, 2)
  SELECT
    (SELECT COUNT(*)::int FROM (SELECT 1 FROM u GROUP BY order_item_id HAVING COUNT(*) > 1) x) AS ids_paid_by_several_sellers,
    (SELECT COUNT(*)::int FROM (SELECT 1 FROM o GROUP BY order_item_id HAVING COUNT(DISTINCT scope) > 1) x) AS ids_ordered_from_several_sellers,
    COUNT(*)::int AS orders_with_a_payment_today,
    COUNT(*) FILTER (WHERE keeps_payment IS NOT TRUE)::int AS orders_losing_their_payment
  FROM paid`;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { getPool } = await import('../db/index.js');
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query("SET LOCAL statement_timeout = '60s'");
    console.table((await client.query(SETTLEMENT_SCOPE_CHECK_SQL)).rows);
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
    await pool.end();
  }
}
