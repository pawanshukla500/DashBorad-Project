/**
 * Shared settlement SQL fragments used across data routes.
 * Keep money math here so KPI definitions cannot drift.
 */
import { ORDER_SETTLEMENT_TOTALS_TABLE } from './orderSettlementTotals.js';

/** Read the transactionally refreshed per-order settlement totals. */
export const SETT_CTE = `
WITH sett AS (
  SELECT * FROM ${ORDER_SETTLEMENT_TOTALS_TABLE}
)
`;

/** Fee total expression on sett alias `s` */
export const SETT_FEE_SQL = `
  COALESCE(s.commission,0)+COALESCE(s.fixed_fee,0)+COALESCE(s.collection_fee,0)+
  COALESCE(s.pick_pack_fee,0)+COALESCE(s.shipping_fee,0)+COALESCE(s.reverse_shipping,0)+
  COALESCE(s.franchise_fee,0)+COALESCE(s.tcs,0)+COALESCE(s.tds,0)+COALESCE(s.gst_on_mp_fees,0)+
  COALESCE(s.other_fee,0)
`;

/**
 * Net Bank Receipt (cash that actually reached the bank) per order, on sett
 * alias `s` joined to orders alias `o`. Flipkart and Amazon bank_settlement
 * already nets the refund (checked in production); only Myntra keeps the
 * refunded principal in refund_amount, so only Myntra refunds are deducted here.
 * Owner-approved 2026-12-03 after the production check in
 * docs/ARCHITECTURE.md (Profit & Loss): subtracting refunds for every
 * marketplace counted Flipkart and Amazon refunds twice.
 */
export const NET_CASH_SQL = `(COALESCE(s.net_bank,0) - CASE WHEN o.marketplace = 'myntra' THEN COALESCE(s.refund_amount,0) ELSE 0 END)`;

/**
 * Unit COGS per order row (alias `o`): listing mapping for the marketplace,
 * then the 'all' listing, then the VB EXPORT master SKU, then catalog (FSN)
 * COGS. Needs COGS_JOINS (each join matches at most one row). Profit & Loss
 * and the order_items_summary view both use it, so their COGS cannot differ.
 */
export const COGS_UNIT_SQL = `COALESCE(sm_mp.cogs, sm_all.cogs, vsm.cogs, cc_mp.cogs, cc_all.cogs, 0)`;
export const COGS_TOTAL_SQL = `(${COGS_UNIT_SQL} * COALESCE(o.qty,1))`;
export const COGS_JOINS = `
        LEFT JOIN sku_master sm_mp  ON sm_mp.listing_sku = o.sku AND sm_mp.marketplace = o.marketplace
        LEFT JOIN sku_master sm_all ON sm_all.listing_sku = o.sku AND sm_all.marketplace = 'all'
        LEFT JOIN vb_sku_master vsm ON vsm.vb_export_sku = COALESCE(sm_mp.master_sku, sm_all.master_sku, o.vb_export_sku)
        LEFT JOIN catalog_cogs cc_mp  ON cc_mp.catalog_id = o.fsn AND cc_mp.marketplace = o.marketplace
        LEFT JOIN catalog_cogs cc_all ON cc_all.catalog_id = o.fsn AND cc_all.marketplace = 'all'
`;

const round2 = (value) => Math.round((+value || 0) * 100) / 100;

// charges_config seeded key -> summary.fees key. Seeded keys without a
// settlement column (ads, storage, EMI, ...) cannot be hidden from these sums.
export const CHARGE_FEE_KEYS = {
  commission: 'commission',
  fixed_fee: 'fixedFee',
  collection_fee: 'collectionFee',
  pick_pack_fee: 'pickPack',
  shipping_fee: 'shipping',
  reverse_shipping: 'reverseShipping',
  franchise_fee: 'franchiseFee',
  tcs: 'tcs',
  tds: 'tds',
  gst_on_mp_fees: 'gstOnFees',
};
const CUSTOM_CHARGE_TYPES = new Set(['per_order', 'pct_revenue', 'fixed_monthly']);

/**
 * Admin charges settings (charges_config rows) applied to a settlement P&L:
 * a disabled seeded fee is added back to net bank, an enabled custom charge
 * is deducted. Pure; the caller reads the rows.
 */
export function applyChargesConfig({
  totalOrders = 0,
  grossRevenue = 0,
  netBank = 0,
  totalCogs = 0,
  fkTotalFees = 0,
  fees = {},
} = {}, rows = []) {
  const orders = +totalOrders || 0;
  const revenue = +grossRevenue || 0;
  const hiddenFees = [];
  const customByType = new Map();

  for (const row of rows || []) {
    if (row.source === 'custom') {
      const value = +row.custom_value;
      if (row.enabled !== true || !(value > 0)) continue;
      // shortcut: fixed_monthly applied once per report regardless of date range or seller-account scope (same as old P&L); upgrade when charges carry a period
      let amount = value; // fixed_monthly, NULL or unknown type: flat, once
      if (row.custom_type === 'per_order') amount = value * orders;
      if (row.custom_type === 'pct_revenue') amount = (value / 100) * revenue;
      if (!(amount > 0)) continue;
      const customType = CUSTOM_CHARGE_TYPES.has(row.custom_type) ? row.custom_type : 'flat';
      const entry = customByType.get(customType) || { customType, count: 0, amount: 0 };
      entry.count += 1;
      entry.amount += amount;
      customByType.set(customType, entry);
      continue;
    }
    const feeKey = CHARGE_FEE_KEYS[row.key];
    const amount = feeKey ? +fees[feeKey] || 0 : 0;
    if (row.enabled === false && amount > 0) {
      hiddenFees.push({ key: row.key, label: row.label, amount: round2(amount) });
    }
  }

  const custom = [...customByType.values()].map(entry => ({ ...entry, amount: round2(entry.amount) }));
  const hiddenAmount = round2(hiddenFees.reduce((total, fee) => total + fee.amount, 0));
  const customCount = custom.reduce((total, entry) => total + entry.count, 0);
  const customAmount = round2(custom.reduce((total, entry) => total + entry.amount, 0));
  const adjustedNetBank = round2(+netBank + hiddenAmount - customAmount);
  const grossProfit = round2(adjustedNetBank - (+totalCogs || 0));

  return {
    applied: hiddenFees.length > 0 || customCount > 0,
    available: true,
    hiddenFees,
    hiddenAmount,
    customByType: custom,
    customCount,
    customAmount,
    feeTotal: round2((+fkTotalFees || 0) - hiddenAmount + customAmount),
    netBank: adjustedNetBank,
    netMarginPct: revenue > 0 ? round2((adjustedNetBank / revenue) * 100) : 0,
    grossProfit,
    profitMarginPct: revenue > 0 ? round2((grossProfit / revenue) * 100) : 0,
  };
}

/**
 * Pure helpers for summary KPI math (unit-tested).
 * bankReceived === legacy myShare / totalSettlement.
 */
export function computeSummaryMetrics({
  totalOrders = 0,
  totalRevenue = 0,
  bankReceived = 0,
  totalFees = 0,
  returnCount = 0,
  unsettledCount = 0,
} = {}) {
  const orders = +totalOrders || 0;
  const revenue = +totalRevenue || 0;
  const bank = +bankReceived || 0;
  const fees = +totalFees || 0;
  const returns = +returnCount || 0;
  const unsettled = +unsettledCount || 0;
  return {
    totalOrders: orders,
    totalRevenue: revenue,
    bankReceived: bank,
    myShare: bank,           // legacy alias
    totalSettlement: bank,   // legacy alias — same as bankReceived
    totalFees: fees,
    unsettledCount: unsettled,
    returnCount: returns,
    returnRate: orders > 0 ? (returns / orders) * 100 : 0,
    avgOrderValue: orders > 0 ? revenue / orders : 0,
  };
}
