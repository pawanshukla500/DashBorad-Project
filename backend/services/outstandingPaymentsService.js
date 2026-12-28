import { ORDER_SETTLEMENT_TOTALS_TABLE } from './orderSettlementTotals.js';
import { orderScopeSql, sameOrderSql } from './orderScopeSql.js';
import { meeshoNonOrderLinesSql, meeshoPaidSql } from './meeshoConsumerSql.js';
import { IST_TODAY_SQL, payableStatusSql, RETURNED_STATUSES_SQL } from './orderStatusSql.js';

// An order is unsettled while nothing has paid it. Every marketplace but Meesho reads that from order_settlement_totals (unchanged);
// a Meesho order is paid when its own account holds a native posting (or, default account, a legacy settlement row), because
// order_settlement_totals is keyed by the suborder number alone and cannot tell two accounts apart.
const UNSETTLED_SQL = `CASE WHEN o.marketplace = 'meesho' THEN NOT ${meeshoPaidSql('o.seller_account', 'o.order_item_id')} ELSE ost.order_item_id IS NULL END`;
const RECEIVABLE_SQL = `${UNSETTLED_SQL}
  AND ${payableStatusSql('o')} AND o.return_type IS NULL AND rt.order_item_id IS NULL`;
// Returned by its status, a returns record or a refund in the settlement. Never NULL: most Flipkart orders have no status.
const RETURNED_SQL = `(COALESCE(ost.refund_amount, 0) > 0 OR COALESCE(o.orders_status, '') IN ${RETURNED_STATUSES_SQL} OR o.return_type IS NOT NULL OR rt.order_item_id IS NOT NULL)`;

const NOT_PAYABLE_SQL = `(${UNSETTLED_SQL}) AND NOT (${RECEIVABLE_SQL}) AND (o.marketplace = 'meesho' OR NOT ${RETURNED_SQL})`;
const NO_PAYMENT_SQL = `NOT (${UNSETTLED_SQL}) AND COALESCE(ost.net_bank, 0) <= 0 AND ${payableStatusSql('o')} AND NOT ${RETURNED_SQL}`;

const ORDER_SOURCES_SQL = `orders o
    LEFT JOIN ${ORDER_SETTLEMENT_TOTALS_TABLE} ost ON ost.order_item_id = o.order_item_id
    LEFT JOIN (
      SELECT DISTINCT ON (r.order_item_id, ${orderScopeSql('r')})
             r.order_item_id, r.marketplace, r.seller_account, r.return_type, r.return_reason
      FROM order_returns r
      ORDER BY r.order_item_id, ${orderScopeSql('r')}, r.return_requested_date DESC NULLS LAST, r.id DESC
    ) rt ON ${sameOrderSql('rt')}`;

// Shopsy is a selling framework inside Flipkart, never a channel of its own; older rows may still carry its key.
const channelSql = column => `CASE WHEN LOWER(${column}) = 'shopsy' THEN 'flipkart' ELSE LOWER(${column}) END`;
/** The stored marketplace keys of one channel, for `= ANY($n)`. */
export const channelMarketplaces = channel => (['flipkart', 'shopsy'].includes(channel) ? ['flipkart', 'shopsy'] : [channel]);

// Days since the order (or invoice) date, in India. This is an age, not a due date: no verified payment terms are stored, so
// nothing here says "overdue". A row without a date belongs to the oldest tier, as in the order list.
const AGE_TIERS = { aging_0_15: '<= 15', aging_16_30: 'BETWEEN 16 AND 30', aging_31_60: 'BETWEEN 31 AND 60', aging_60_plus: '> 60' };
const agingSql = (dateColumn, amount, included = 'TRUE') => Object.entries(AGE_TIERS).map(([key, range]) =>
  `ROUND(COALESCE(SUM(${amount}) FILTER (WHERE ${included} AND COALESCE(${IST_TODAY_SQL} - ${dateColumn}::date, 999) ${range}), 0), 2) AS ${key}`).join(',\n      ');

// Every figure a channel, an account and the page total carry; all of them add up.
const METRICS = [
  'total_orders_count', 'total_orders_amount', 'returns_orders_count', 'returns_amount', 'marketplace_fees', 'payment_received',
  'orders_count', 'unsettled', 'not_payable_count', 'not_payable_amount', 'no_payment_count', 'no_payment_amount',
  'settled_not_paid', 'settled_adjusted', ...Object.keys(AGE_TIERS),
];
const toCents = value => Math.round(Number(value || 0) * 100);

/** Adds up rows of the metrics above and derives the two figures that complete the bridge. */
function sumMetrics(rows) {
  const cents = Object.fromEntries(METRICS.map(key => [key, rows.reduce((sum, row) => sum + toCents(row[key]), 0)]));
  // Orders invoiced − returns − fees − payments − not payable − difference = orders awaiting payment. The difference is what a
  // settlement added or withheld outside those columns: marketplace-funded offers, claims, part payments.
  cents.settlement_difference = cents.total_orders_amount - cents.returns_amount - cents.marketplace_fees
    - cents.payment_received - cents.not_payable_amount - cents.unsettled;
  cents.total = cents.unsettled + cents.settled_not_paid;
  return Object.fromEntries(Object.entries(cents).map(([key, value]) => [key, value / 100]));
}

// Myntra rows from before the account registry carry the seller id instead of the account.
const MYNTRA_ACCOUNTS = { myntra_ej: { name: 'Myntra (EJ - 45833)', seller_id: '45833' }, myntra_vb: { name: 'Myntra (VB - 10708)', seller_id: '10708' } };
const accountSql = (marketplace, account) => `CASE ${Object.entries(MYNTRA_ACCOUNTS).map(([key, { seller_id }]) =>
  `WHEN ${marketplace} = 'myntra' AND ${account} = '${seller_id}' THEN '${key}'`).join(' ')} ELSE COALESCE(${account}, 'default') END`;
/** The stored seller_account values of one account, for `= ANY($n)`. */
export const storedAccounts = account => [account, MYNTRA_ACCOUNTS[account]?.seller_id].filter(Boolean);

export const DEFAULT_B2C_CHANNELS = [
  { key: 'myntra', name: 'Myntra', icon: 'myntra', defaultGrace: 15, defaultCycle: 15, cashback: 0 },
  { key: 'flipkart', name: 'Flipkart', icon: 'flipkart', defaultGrace: 7, defaultCycle: 7, cashback: 0 },
  { key: 'amazon', name: 'Amazon-India', icon: 'amazon', defaultGrace: 14, defaultCycle: 7, cashback: 0 },
  { key: 'meesho', name: 'Meesho', icon: 'meesho', defaultGrace: 15, defaultCycle: 7, cashback: 0 },
  { key: 'ajio', name: 'Ajio', icon: 'ajio', defaultGrace: 30, defaultCycle: 15, cashback: 0 },
];

export const DEFAULT_D2C_VENDORS = [
  { key: 'phonepe', name: 'PhonePe', graceDays: 2, cycleDays: 1 },
  { key: 'manual', name: 'Manual', graceDays: 15, cycleDays: 15 },
  { key: 'gokwik', name: 'Gokwik', graceDays: 3, cycleDays: 2 },
  { key: 'cod_ekart', name: 'COD-Ekart', graceDays: 7, cycleDays: 7 },
  { key: 'cod_amazon', name: 'COD-Amazon', graceDays: 7, cycleDays: 7 },
  { key: 'cod_delhivery', name: 'COD-Delhivery', graceDays: 7, cycleDays: 7 },
  { key: 'cod_bluedart', name: 'COD-Bluedart', graceDays: 7, cycleDays: 7 },
];

/**
 * Ensure the configuration table exists. This used to run CREATE + ALTER
 * COLUMN TYPE on every request; ALTER takes an ACCESS EXCLUSIVE lock even when
 * the type is unchanged, so each Outstanding Payments load briefly locked the
 * table. The schema work now runs once per process (retried after a failure)
 * and the ALTER only when the column still has its old type.
 */
let outstandingConfigReady = null;

export function ensureOutstandingConfigTable(pool) {
  if (!outstandingConfigReady) {
    outstandingConfigReady = createOutstandingConfigTable(pool).catch(error => {
      outstandingConfigReady = null;
      throw error;
    });
  }
  return outstandingConfigReady;
}

async function createOutstandingConfigTable(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS outstanding_payment_config (
      id SERIAL PRIMARY KEY,
      channel_type TEXT NOT NULL, -- 'B2C' or 'D2C'
      channel_key TEXT NOT NULL UNIQUE,
      channel_name TEXT NOT NULL,
      grace_period_days INT DEFAULT 15,
      payment_cycle_days INT DEFAULT 7,
      cashback_rate NUMERIC(14,2) DEFAULT 0,
      is_active BOOLEAN DEFAULT TRUE,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  const { rows: cashbackType } = await pool.query(`
    SELECT numeric_precision, numeric_scale
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'outstanding_payment_config'
      AND column_name = 'cashback_rate'
  `);
  const { numeric_precision: precision, numeric_scale: scale } = cashbackType[0] || {};
  if (Number(precision) !== 14 || Number(scale) !== 2) {
    await pool.query('ALTER TABLE outstanding_payment_config ALTER COLUMN cashback_rate TYPE NUMERIC(14,2)');
  }

  // Seed default rows if empty
  const countRes = await pool.query('SELECT COUNT(*) FROM outstanding_payment_config');
  if (Number(countRes.rows[0].count || 0) === 0) {
    for (const b of DEFAULT_B2C_CHANNELS) {
      await pool.query(`
        INSERT INTO outstanding_payment_config (channel_type, channel_key, channel_name, grace_period_days, payment_cycle_days, cashback_rate)
        VALUES ('B2C', $1, $2, $3, $4, $5)
        ON CONFLICT (channel_key) DO NOTHING
      `, [b.key, b.name, b.defaultGrace, b.defaultCycle, b.cashback]);
    }
    for (const d of DEFAULT_D2C_VENDORS) {
      await pool.query(`
        INSERT INTO outstanding_payment_config (channel_type, channel_key, channel_name, grace_period_days, payment_cycle_days, cashback_rate)
        VALUES ('D2C', $1, $2, $3, $4, 0)
        ON CONFLICT (channel_key) DO NOTHING
      `, [d.key, d.name, d.graceDays, d.cycleDays]);
    }
  }
}

/**
 * Fetch all outstanding payment configs
 */
export async function getOutstandingConfig(pool) {
  await ensureOutstandingConfigTable(pool);
  const res = await pool.query('SELECT * FROM outstanding_payment_config ORDER BY channel_type, id');
  return res.rows;
}

/**
 * Update a specific channel's configuration
 */
export async function updateOutstandingConfig(pool, channelKey, { grace_period_days, payment_cycle_days, is_active }) {
  await ensureOutstandingConfigTable(pool);
  const res = await pool.query(`
    UPDATE outstanding_payment_config
    SET
      grace_period_days = COALESCE($1, grace_period_days),
      payment_cycle_days = COALESCE($2, payment_cycle_days),
      is_active = COALESCE($3, is_active),
      updated_at = NOW()
    WHERE channel_key = $4
    RETURNING *
  `, [grace_period_days, payment_cycle_days, is_active, channelKey]);
  return res.rows[0];
}

/**
 * Orders awaiting payment for more than 30 days, per channel and seller account: the orders in the two oldest tiers above.
 * `since` is the day the newest of them passed 30 days; an order without a date counts from its upload.
 */
export async function agedUnpaidOrders(pool) {
  const age = `COALESCE(${IST_TODAY_SQL} - o.order_date::date, 999)`;
  const { rows } = await pool.query(`
    SELECT ${channelSql('o.marketplace')} AS marketplace, ${accountSql('o.marketplace', 'o.seller_account')} AS seller_account,
      COUNT(*)::int AS count, COUNT(*) FILTER (WHERE ${age} > 60)::int AS over_60_count,
      SUM(o.final_invoice_amount) AS amount, SUM(o.final_invoice_amount) FILTER (WHERE ${age} > 60) AS over_60_amount,
      TO_CHAR(MIN(o.order_date), 'YYYY-MM-DD') AS oldest, TO_CHAR(MAX(COALESCE(o.order_date::date + 31, (o.uploaded_at AT TIME ZONE 'Asia/Kolkata')::date)), 'YYYY-MM-DD') AS since
    FROM ${ORDER_SOURCES_SQL}
    WHERE ${age} > 30 AND ${RECEIVABLE_SQL}
    GROUP BY 1, 2
    ORDER BY count DESC
  `);
  return rows;
}

/**
 * The outstanding matrix per channel and seller account, computed live. Outstanding is the invoice value of orders that can
 * still be paid and have no settlement, plus pending invoices; it is not reduced by the fees those orders will be charged.
 * The bridge to it is exact: orders − returns − fees − payments − not payable − settlement difference = awaiting payment.
 * `filters`: { marketplace, sellerAccount, startDate, endDate }; dates are order dates (invoice dates for invoices).
 */
export async function computeOutstandingMatrix(pool, filters = {}) {
  const { marketplace = null, sellerAccount = null, startDate = null, endDate = null } = filters;
  await ensureOutstandingConfigTable(pool);

  const configsRes = await pool.query('SELECT * FROM outstanding_payment_config');
  const configMap = new Map();
  for (const c of configsRes.rows) {
    configMap.set(c.channel_key.toLowerCase(), c);
  }

  // 1. Discover all active marketplaces dynamically
  const discoveredRes = await pool.query(`
    SELECT DISTINCT ${channelSql('marketplace')} AS marketplace FROM (
      SELECT marketplace FROM orders WHERE marketplace IS NOT NULL
      UNION
      SELECT marketplace FROM mp_config WHERE is_active = true
      UNION
      SELECT marketplace FROM marketplace_accounts WHERE is_active = true
      UNION
      SELECT marketplace FROM mp_invoices WHERE marketplace IS NOT NULL
    ) sub WHERE marketplace != ''
  `);

  const discoveredSet = new Set(discoveredRes.rows.map(r => r.marketplace));
  for (const def of DEFAULT_B2C_CHANNELS) {
    discoveredSet.add(def.key);
  }

  // The same selection on every source, so no figure on the page mixes filtered and unfiltered rows.
  const selection = (columns) => {
    const values = [];
    const conds = [[columns.marketplace, '= ANY(?)', marketplace && channelMarketplaces(marketplace)], [columns.account, '= ANY(?)', sellerAccount && storedAccounts(sellerAccount)],
      [columns.date, '>= ?', startDate], [columns.date, '<= ?', endDate]]
      .filter(([column, , value]) => column && value)
      .map(([column, test, value]) => `${column} ${test.replace('?', `$${values.push(value)}`)}`);
    return { conds, values };
  };
  const whereSql = conds => (conds.length ? `WHERE ${conds.join(' AND ')}` : '');
  const orderSel = selection({ marketplace: 'o.marketplace', account: 'o.seller_account', date: 'o.order_date' });

  // 2. Query pure live database orders + settlements + fee aggregates
  const channelDataRes = await pool.query(`
    SELECT
      ${channelSql('o.marketplace')} AS marketplace,
      ${accountSql('o.marketplace', 'o.seller_account')} AS seller_account,
      COUNT(*) AS total_orders_count,
      ROUND(COALESCE(SUM(o.final_invoice_amount), 0), 2) AS total_orders_amount,

      -- Returns: the refund the settlement states, else the invoice value of a returned order.
      -- Meesho: only the refund its payment file states (column Q); a returned order that is not paid yet adds no assumed refund.
      ROUND(COALESCE(SUM(CASE
        WHEN o.marketplace = 'meesho' OR COALESCE(ost.refund_amount, 0) > 0 THEN COALESCE(ost.refund_amount, 0)
        WHEN ${RETURNED_SQL} THEN o.final_invoice_amount
      END), 0), 2) AS returns_amount,
      COUNT(*) FILTER (WHERE ${RETURNED_SQL}) AS returns_orders_count,

      ROUND(COALESCE(SUM(ost.net_bank), 0), 2) AS payment_received,
      ROUND(COALESCE(SUM(
        COALESCE(ost.commission, 0) + COALESCE(ost.fixed_fee, 0) + COALESCE(ost.collection_fee, 0) + COALESCE(ost.pick_pack_fee, 0) +
        COALESCE(ost.shipping_fee, 0) + COALESCE(ost.reverse_shipping, 0) + COALESCE(ost.franchise_fee, 0) + COALESCE(ost.tcs, 0) +
        COALESCE(ost.tds, 0) + COALESCE(ost.gst_on_mp_fees, 0) + COALESCE(ost.other_fee, 0)
      ), 0), 2) AS marketplace_fees,

      -- Awaiting payment: can still be paid, not returned, no settlement.
      COUNT(*) FILTER (WHERE ${RECEIVABLE_SQL}) AS orders_count,
      ROUND(COALESCE(SUM(o.final_invoice_amount) FILTER (WHERE ${RECEIVABLE_SQL}), 0), 2) AS unsettled,
      ${agingSql('o.order_date', 'o.final_invoice_amount', RECEIVABLE_SQL)},

      -- No settlement and not payable now (packed, in transit, lost); a returned order is already in returns_amount, except on Meesho.
      COUNT(*) FILTER (WHERE ${NOT_PAYABLE_SQL}) AS not_payable_count,
      ROUND(COALESCE(SUM(o.final_invoice_amount) FILTER (WHERE ${NOT_PAYABLE_SQL}), 0), 2) AS not_payable_amount,

      -- A settlement exists but it paid nothing, and no return explains why. Not part of the outstanding total.
      COUNT(*) FILTER (WHERE ${NO_PAYMENT_SQL}) AS no_payment_count,
      ROUND(COALESCE(SUM(o.final_invoice_amount) FILTER (WHERE ${NO_PAYMENT_SQL}), 0), 2) AS no_payment_amount

    FROM ${ORDER_SOURCES_SQL}
    ${whereSql(orderSel.conds)}
    GROUP BY 1, 2
    ORDER BY 1, 2
  `, orderSel.values);

  // 3. Query pending invoices from mp_invoices
  const invoiceSel = selection({ marketplace: 'marketplace', account: "COALESCE(seller_account, 'default')", date: 'invoice_date' });
  const pendingInvoicesRes = await pool.query(`
    SELECT
      ${channelSql('marketplace')} AS marketplace,
      ${accountSql('marketplace', 'seller_account')} AS seller_account,
      ROUND(COALESCE(SUM(net_payable - amount_received), 0), 2) AS settled_not_paid,
      ${agingSql('invoice_date', 'net_payable - amount_received')}
    FROM mp_invoices
    ${whereSql(['net_payable > amount_received', ...invoiceSel.conds])}
    GROUP BY 1, 2
  `, invoiceSel.values);

  // 4. Query Flipkart non-order adjustments if any
  let fkNetAdj = 0;
  try {
    const fkSel = selection({ date: 'payment_date' });
    const fkSum = table => `COALESCE((SELECT SUM(settlement_value) FROM ${table} ${whereSql(fkSel.conds)}), 0)`;
    const fkRes = await pool.query(`
      SELECT ROUND(${fkSum('fk_spf_claims')} - ${fkSum('fk_storage_recall')} - ${fkSum('fk_ads')}, 2) AS net_adj
    `, fkSel.values);
    fkNetAdj = Number(fkRes.rows[0]?.net_adj || 0);
  } catch (e) {
    fkNetAdj = 0;
  }

  // 4b. Meesho account-level lines (ads, referral, platform compensation / recovery) sit outside every order settlement: shown as
  // "settled adjusted" per account, never added to the totals (the same rule as the Flipkart non-order lines).
  const meeshoAdjByAccount = new Map();
  try {
    const adjSel = selection({ account: 'n.seller_account', date: 'n.line_date' });
    const adjRes = await pool.query(`
      SELECT n.seller_account, ROUND(COALESCE(SUM(n.amount), 0), 2) AS net_adj
      FROM (${meeshoNonOrderLinesSql()}) n
      ${whereSql(adjSel.conds)}
      GROUP BY n.seller_account
    `, adjSel.values);
    for (const r of adjRes.rows) meeshoAdjByAccount.set(r.seller_account, Number(r.net_adj || 0));
  } catch (e) {
    meeshoAdjByAccount.clear();
  }

  // Orders, invoices and account-level lines of each channel, by seller account.
  const sources = [
    ...channelDataRes.rows,
    ...pendingInvoicesRes.rows,
    ...[...meeshoAdjByAccount].map(([seller_account, settled_adjusted]) => ({ marketplace: 'meesho', seller_account, settled_adjusted })),
  ];
  const wanted = marketplace && channelMarketplaces(marketplace)[0];
  const b2cChannels = [...new Set([...DEFAULT_B2C_CHANNELS.map(c => c.key), ...discoveredSet])]
    .filter(channel => !wanted || channel === wanted)
    .map((channel) => {
      const channelName = configMap.get(channel)?.channel_name || DEFAULT_B2C_CHANNELS.find(c => c.key === channel)?.name
        || channel.charAt(0).toUpperCase() + channel.slice(1);
      const byAccount = new Map(channel === 'myntra' && !sellerAccount ? Object.keys(MYNTRA_ACCOUNTS).map(key => [key, []]) : []);
      for (const row of sources.filter(source => source.marketplace === channel)) {
        byAccount.set(row.seller_account, [...(byAccount.get(row.seller_account) || []), row]);
      }
      const accounts = [...byAccount].map(([key, rows]) => ({
        account_key: key,
        account_name: (channel === 'myntra' && MYNTRA_ACCOUNTS[key]?.name) || `${channelName} (${key})`,
        seller_id: (channel === 'myntra' && MYNTRA_ACCOUNTS[key]?.seller_id) || null,
        ...sumMetrics(rows),
      }));
      const channelLines = channel === 'flipkart' ? [{ settled_adjusted: fkNetAdj }] : [];
      return {
        channel_key: channel,
        channel_name: channelName,
        icon: channel,
        ...sumMetrics([...accounts, ...channelLines]),
        has_accounts: accounts.length > 1 || channel === 'myntra',
        accounts,
      };
    });
  const b2cTotal = sumMetrics(b2cChannels);

  // D2C Vendors (Pure Live DB mode: empty / 0 unless data ingested)
  const d2cVendors = DEFAULT_D2C_VENDORS.map(v => ({
    vendor_key: v.key,
    vendor_name: v.name,
    settled_not_paid: 0,
    settled_adjusted: 0,
    total: 0,
    overdue: 0,
    due_in_grace: 0,
    upcoming: 0,
    due_total: 0,
  }));

  const d2cTotal = {
    settled_not_paid: 0,
    settled_adjusted: 0,
    total: 0,
    overdue: 0,
    due_in_grace: 0,
    upcoming: 0,
  };

  return {
    configured: true,
    kpis: {
      total_orders: b2cTotal.total_orders_amount,
      returns: b2cTotal.returns_amount,
      marketplace_fees: b2cTotal.marketplace_fees,
      payment_received: b2cTotal.payment_received,
      not_payable: b2cTotal.not_payable_amount,
      settlement_difference: b2cTotal.settlement_difference,
      unsettled: b2cTotal.unsettled,
      settled_not_paid: b2cTotal.settled_not_paid,
      settled_adjusted: b2cTotal.settled_adjusted,
      total_outstanding: b2cTotal.total,
    },
    b2c: {
      channels: b2cChannels,
      total: b2cTotal,
    },
    d2c: {
      last_payment_date: '-',
      vendors: d2cVendors,
      total: d2cTotal,
    },
  };
}
