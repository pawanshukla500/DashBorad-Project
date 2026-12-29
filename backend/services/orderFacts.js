// The order-level reports' rows, as they are joined live and as stored in report_order_facts (services/reportStore.js). A
// report writes its SQL once, over the aliases o, s and ret, and takes the FROM clause and the few looked-up expressions
// from LIVE_ORDERS or STORED_ORDERS.
import { MASTER_CATEGORY_SQL } from './categorySql.js';
import { unsettledOrderSql } from './meeshoConsumerSql.js';
import { orderTotalsSql, sameOrderSql } from './orderScopeSql.js';
import { ORDER_SETTLEMENT_TOTALS_TABLE } from './orderSettlementTotals.js';
import { COGS_JOINS, COGS_TOTAL_SQL } from './settlementSql.js';

const ORDER_COLUMNS = [
  'id', 'order_id', 'order_item_id', 'order_date', 'marketplace', 'seller_account', 'delivery_state', 'orders_status',
  'brand_name', 'sku', 'fsn', 'category', 'vb_export_sku', 'qty', 'final_invoice_amount', 'shipping_zone', 'return_type',
  'fulfilment_type', 'weight_slab', 'commission', 'fixed_fee', 'collection_fee', 'pick_pack_fee', 'shipping_fee',
];
const SETTLEMENT_COLUMNS = [
  'order_item_id', 'net_bank', 'refund_amount', 'commission', 'fixed_fee', 'collection_fee', 'pick_pack_fee',
  'shipping_fee', 'reverse_shipping', 'franchise_fee', 'tcs', 'tds', 'gst_on_mp_fees', 'other_fee',
];
const RETURN_COLUMNS = [
  'order_item_id', 'marketplace', 'return_type', 'return_status', 'return_reason', 'final_condition', 'primary_pv_output',
  'product_title',
];

const MASTER_SKU_SQL = 'COALESCE(sm_mp.master_sku, sm_all.master_sku, o.vb_export_sku, o.sku)';
const WEIGHT_SLAB_SQL = 'COALESCE(vsm.weight_slab, sm_all.weight_slab, sm_mp.weight_slab)';
// A listing without a VB EXPORT SKU, or whose listing SKU has no mapping at all (Profit & Loss's merge alert).
const UNMERGED_SQL = '(o.vb_export_sku IS NULL OR NOT EXISTS (SELECT 1 FROM sku_master sm WHERE sm.listing_sku = o.sku))';

const liveFrom = (ret = 'ret') => `
      FROM orders o
      LEFT JOIN order_returns ${ret} ON ${sameOrderSql(ret)}
      LEFT JOIN ${ORDER_SETTLEMENT_TOTALS_TABLE} s ON ${orderTotalsSql('s')}`;

export const LIVE_ORDERS = {
  from: liveFrom,
  /** Joins the expressions below read; they add at most one row each. */
  lookups: COGS_JOINS,
  category: MASTER_CATEGORY_SQL,
  /** What buildWhere compares a category filter with; null keeps its own id lookup. */
  categoryFilter: null,
  masterSku: MASTER_SKU_SQL,
  weightSlab: WEIGHT_SLAB_SQL,
  cogsTotal: COGS_TOTAL_SQL,
  unmerged: UNMERGED_SQL,
  unsettled: unsettledOrderSql('o'),
  /** For a query that does not join returns: one row per order. */
  oneRowPerOrder: '',
};

const asColumns = (prefix, columns) => columns.map(column => `o.${prefix}${column} AS ${column}`).join(', ');

export const STORED_ORDERS = {
  from: (ret = 'ret') => `
      FROM report_order_facts o
      CROSS JOIN LATERAL (SELECT ${asColumns('s_', SETTLEMENT_COLUMNS)}) s
      CROSS JOIN LATERAL (SELECT ${asColumns('ret_', RETURN_COLUMNS)}) ${ret}`,
  lookups: '',
  category: 'o.master_category',
  categoryFilter: 'o.master_category',
  masterSku: 'o.master_sku',
  weightSlab: 'o.master_weight_slab',
  cogsTotal: 'o.cogs_total',
  unmerged: 'o.unmerged',
  unsettled: 'o.unsettled',
  // An order with two matching returns has two rows, as the live join has.
  oneRowPerOrder: 'AND o.first_row',
};

/** The stored rows: the live join above with every looked-up value beside its order. */
export const ORDER_FACTS_SELECT = `
  SELECT ${ORDER_COLUMNS.map(column => `o.${column}`).join(', ')},
    ${SETTLEMENT_COLUMNS.map(column => `s.${column} AS s_${column}`).join(', ')},
    ${RETURN_COLUMNS.map(column => `ret.${column} AS ret_${column}`).join(', ')},
    COALESCE(ret.id, 0) AS ret_id,
    ROW_NUMBER() OVER (PARTITION BY o.id ORDER BY ret.id) = 1 AS first_row,
    ${MASTER_CATEGORY_SQL} AS master_category,
    ${MASTER_SKU_SQL} AS master_sku,
    ${WEIGHT_SLAB_SQL} AS master_weight_slab,
    ${COGS_TOTAL_SQL} AS cogs_total,
    ${UNMERGED_SQL} AS unmerged,
    (${unsettledOrderSql('o')}) AS unsettled
  ${liveFrom()}
  ${COGS_JOINS}`;

/** Rewrites only the rows that changed, so a rebuild after a small upload does not bloat the table. */
export async function buildOrderFacts(client) {
  await client.query(`CREATE TEMP TABLE report_new_facts ON COMMIT DROP AS
    SELECT x.*, MD5(x::text) AS row_hash FROM (${ORDER_FACTS_SELECT}) x`);
  await client.query('ANALYZE report_new_facts');
  await client.query(`DELETE FROM report_order_facts f WHERE NOT EXISTS (
    SELECT 1 FROM report_new_facts n WHERE n.id = f.id AND n.ret_id = f.ret_id AND n.row_hash = f.row_hash)`);
  // ON CONFLICT, not NOT EXISTS: on an analyzed empty table that anti join rescanned the rows it was inserting.
  await client.query('INSERT INTO report_order_facts SELECT * FROM report_new_facts ON CONFLICT (id, ret_id) DO NOTHING');
}
