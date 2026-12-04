/**
 * Estimated money impact of a rate-card change set on the last 30 days of one
 * marketplace account's orders. Advisory only: it never blocks or changes a run.
 *
 * Orders are matched the way the fee engine (services/rateCard.js calculateFees)
 * matches them: normalized marketplace category, price inside the slab (both bounds
 * inclusive, one slab per order), fulfilment type, payment type and weight. Positive = higher fees.
 */
import { canonicalFulfilmentType, normalizeMarketplaceCategory, reverseWeightUpperBound } from './rateCard.js';
import { ORDER_CHANNEL_SQL } from './rateCardCoverage.js';
import { RATE_TABLES, normalizeObservationRow } from './rateCardObservationPlan.js';

export const IMPACT_WINDOW_DAYS = 30;
const RETURNED_STATUSES = ['RTO', 'Customer Return', 'Return', 'Refunded', 'Returned'];
const TYPE = { rc_commission: 'commission', rc_fixed_fee: 'fixed_fee', rc_collection_fee: 'collection_fee', rc_reverse_shipping: 'reverse_shipping', rc_pick_pack: 'pick_pack' };
const round2 = value => Math.round(value * 100) / 100;

// One order's fee under one rate row, in rupees; an absent row (added or removed slab) charges nothing.
function orderFee(table, row, order) {
  if (!row) return 0;
  if (table === 'rc_commission') return order.price * row.rate;
  if (table === 'rc_collection_fee') {
    const key = order.postpaid ? 'postpaid' : 'prepaid';
    return row[`${key}_type`] === 'flat' ? row[key] : order.price * row[key];
  }
  // Reverse shipping: the local fee is the estimate (orders carry no return zone here).
  if (table === 'rc_reverse_shipping') return row.local_fee;
  return row.rate; // fixed fee, pick & pack (normalizeObservationRow falls back to local_fee)
}

function weightRange(table, row) {
  if (table === 'rc_pick_pack') return [row.weight_min, row.weight_max];
  if (table === 'rc_reverse_shipping') return String(row.weight_slab).match(/\d+(?:\.\d+)?/g).map(Number); // "0kg-0.5kg"
  return null;
}

function matches(table, row, order) {
  if (order.category !== row.category) return false;
  if (table === 'rc_reverse_shipping' && !order.returned) return false;
  if (!(table === 'rc_pick_pack' && row.price_scope === 'all') && (order.price < row.price_min || order.price > row.price_max)) return false;
  // shortcut: a general commission row is applied to every brand's orders, even brands with their own row; split by brand rows if that skews estimates.
  if (table === 'rc_commission' && row.brand_name && order.brand !== row.brand_name.toLowerCase()) return false;
  if (table === 'rc_fixed_fee' || table === 'rc_pick_pack') {
    const wanted = canonicalFulfilmentType(row.fulfilment_type);
    const actual = canonicalFulfilmentType(String(order.fulfilment || (table === 'rc_fixed_fee' ? 'NON_FBF' : 'ALL')).replace('FLIPKART', 'FBF'));
    if (wanted !== 'ALL' && actual !== wanted) return false;
  }
  const weights = weightRange(table, row);
  if (weights) {
    const [min, max] = [weights[0], weights.at(-1)];
    if (!((min === 0 || order.weight > min) && order.weight <= max)) return false;
  }
  return true;
}

// Slabs that compete for one order: same table, category, brand, fulfilment type and weight band.
const slabGroup = (table, row) => JSON.stringify([table, row.category, row.brand_name || '', canonicalFulfilmentType(row.fulfilment_type, ''),
  row.weight_slab || '', row.weight_min ?? '', row.weight_max ?? '']);

/**
 * @param {import('pg').Pool} pool
 * @param {{ marketplace: string, sellerAccount?: string, diffs: object[] }} input plan diffs (with oldRow / newRow)
 * @returns {Promise<{ available: true, windowDays: number, totalEstimatedMonthlyImpact: number, items: object[] } | { available: false }>}
 *   `items[i]` belongs to `diffs[i]`.
 */
export async function estimateFeeImpact(pool, { marketplace, sellerAccount = 'default', diffs = [] } = {}) {
  try {
    // shortcut: non-Myntra price basis (final invoice amount, as orderFeeService); add Myntra's seller price if Myntra cards join this pipeline.
    const { rows } = await pool.query(
      `SELECT category, LOWER(COALESCE(NULLIF(TRIM(brand_name), ''), brand, '')) AS brand, fulfilment_type AS fulfilment,
              LOWER(COALESCE(order_type, '')) = 'postpaid' AS postpaid, weight_slab, final_invoice_amount::float8 AS price,
              (return_type IS NOT NULL OR orders_status = ANY($3)) AS returned, COUNT(*)::int AS orders
         FROM orders
        WHERE ${ORDER_CHANNEL_SQL} AND seller_account = $2 AND order_date >= CURRENT_DATE - $4::int
          AND final_invoice_amount IS NOT NULL AND orders_status IS DISTINCT FROM 'Cancelled'
        GROUP BY 1, 2, 3, 4, 5, 6, 7`,
      [marketplace, sellerAccount, RETURNED_STATUSES, IMPACT_WINDOW_DAYS]);
    // An order weighs the upper bound of its slab in kg ('0-500 gm' -> 0.5), 0.5 kg when unreadable.
    const orders = rows.map(r => {
      const weight = reverseWeightUpperBound(r.weight_slab);
      return { ...r, category: normalizeMarketplaceCategory(r.category, marketplace), weight: Number.isFinite(weight) && weight > 0 ? weight : 0.5 };
    });
    const scoped = diffs.map(diff => {
      const descriptor = RATE_TABLES.find(t => t.table === diff.table);
      const oldRow = diff.oldRow ? normalizeObservationRow(descriptor, diff.oldRow, { marketplace }) : null;
      const newRow = diff.newRow || null;
      const scope = newRow || oldRow;
      return { diff, oldRow, newRow, scope, group: slabGroup(diff.table, scope), count: 0, impact: 0 };
    });
    for (const order of orders) {
      // One slab per group charges an order; on a shared bound (₹300 in 0-300 and 300-500) the lower slab wins.
      // shortcut: calculateFees takes the latest-loaded row (start_date DESC, id DESC), which a diff cannot know; ascending price_min is the stable stand-in.
      const winners = new Map();
      for (const entry of scoped) {
        if (!matches(entry.diff.table, entry.scope, order)) continue;
        const best = winners.get(entry.group);
        if (!best || Number(entry.scope.price_min) < Number(best.scope.price_min)) winners.set(entry.group, entry);
      }
      for (const entry of winners.values()) {
        entry.count += order.orders;
        entry.impact += order.orders * (orderFee(entry.diff.table, entry.newRow, order) - orderFee(entry.diff.table, entry.oldRow, order));
      }
    }
    const items = scoped.map(({ diff, count, impact }) => ({ type: TYPE[diff.table] || diff.table, category: diff.category, slab: diff.slab, changeType: diff.changeType,
      basis: diff.table === 'rc_reverse_shipping' ? 'returns' : 'orders', ordersLast30Days: count, estimatedMonthlyImpact: round2(impact) }));
    return { available: true, windowDays: IMPACT_WINDOW_DAYS, totalEstimatedMonthlyImpact: round2(items.reduce((sum, item) => sum + item.estimatedMonthlyImpact, 0)), items };
  } catch (error) {
    console.warn('[rate-card-impact] estimate unavailable:', error.message);
    return { available: false };
  }
}
