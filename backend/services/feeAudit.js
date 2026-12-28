/**
 * The one order-grain fee audit engine (docs/FEE_AUDIT.md).
 *
 * Expected fees come from the DB rate card through calculateFees(); actual
 * fees are the signed Flipkart ledger (flipkartReco.js), or for other
 * marketplaces the fee columns of order_settlement_totals_by_seller. Payment Check
 * (GET /api/rate-card/reconcile), the order drawer (GET /api/order/:id) and
 * the Sales estimate (orderFeeService) all use these exports, so a fee never
 * has two expected values. Amazon keeps its own amazon_rate_card_rules engine.
 */
import { calculateFees, loadFromDb, normalizeCategory, normalizeMarketplaceCategory } from './rateCard.js';
import { expectedLogisticsFee } from './myntraLogisticsRates.js';
import { matchesRecoFilter, paise, particularsTotals, reconcileFlipkartOrder, RECO_TOLERANCE, reverseGstRate } from './flipkartReco.js';
import { MASTER_CATEGORY_JOINS, MASTER_CATEGORY_SQL } from './categorySql.js';
import { ORDER_RATE_MARKETPLACE_SQL, orderMarketplaceFilterSql } from './orderRateChannel.js';
import { currentDataVersion, reportCacheGeneration } from './reportCache.js';
import { ORDER_SETTLEMENT_TOTALS_TABLE } from './orderSettlementTotals.js';
import { orderTotalsSql } from './orderScopeSql.js';

/** A charged fee within ±₹2 of the rate card is not an issue. */
export const FEE_AUDIT_TOLERANCE = 2;

// `key` matches fee_disputes.fee_type. Myntra and Meesho show shipping and reverse
// shipping as charged only; Flipkart compares both (flipkartReco.js).
export const FEE_LINES = [
  { key: 'commission', label: 'Commission', expected: 'commission', actual: 'commission', compared: true },
  { key: 'fixed_fee', label: 'Fixed fee', expected: 'fixedFee', actual: 'fixed_fee', compared: true },
  { key: 'collection_fee', label: 'Collection fee', expected: 'collectionFee', actual: 'collection_fee', compared: true },
  { key: 'pick_pack', label: 'Pick & pack', expected: 'pickPack', actual: 'pick_pack_fee', compared: true },
  { key: 'franchise_fee', label: 'Franchise fee', expected: 'franchiseFee', actual: 'franchise_fee', compared: true },
  { key: 'shipping_fee', label: 'Shipping fee', expected: null, actual: 'shipping_fee', compared: false },
  { key: 'reverse_shipping', label: 'Reverse shipping', expected: null, actual: 'reverse_shipping', compared: false },
];

export const TAX_LINES = [
  { key: 'gst_on_fees', label: 'GST on fees', actual: 'gst_on_mp_fees' },
  { key: 'tcs', label: 'TCS (1% of fee base)', actual: 'tcs', rate: 0.01 },
  { key: 'tds', label: 'TDS (0.1% of fee base)', actual: 'tds', rate: 0.001 },
];

export const ISSUE_FILTERS = ['issues', 'overcharged', 'undercharged', 'no_rule'];

// Each entry holds a scope's whole audit (issue and no-rule rows included).
const MEMO_MAX = 6;
const memo = new Map();

// Myntra orders without an account belong to VB, as on the Sale Statement.
export const ACCOUNT_SQL = `CASE WHEN o.marketplace = 'myntra'
      THEN COALESCE(NULLIF(TRIM(o.seller_account), ''), 'myntra_vb')
      ELSE COALESCE(NULLIF(TRIM(o.seller_account), ''), 'default') END`;

function inputError(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

const num = value => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};
const round2 = value => Math.round((num(value) + Number.EPSILON) * 100) / 100 || 0;
const pct = (part, whole) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0);

function pick(row, ...keys) {
  for (const key of keys) {
    const value = row?.[key];
    if (value != null && value !== '') return value;
  }
  return null;
}

/** One weight parser: the upper bound of an 'a-b' slab, in kg (0.5 when unknown). */
export function parseWeightKg(slab) {
  if (typeof slab === 'number') return slab > 0 ? slab : 0.5;
  const text = String(slab ?? '');
  const values = text.match(/\d+(?:\.\d+)?/g)?.map(Number) || [];
  if (!values.length) return 0.5;
  const upper = values[values.length - 1];
  const kg = /\d\s*(?:g|gms?|grams?)\b/i.test(text) ? upper / 1000 : upper;
  return kg > 0 ? kg : 0.5;
}

const isFlipkart = marketplace => marketplace === 'flipkart' || marketplace === 'shopsy';

/** A fee as a positive charge: Flipkart from the signed ledger (a credit stays negative), others as stored. */
const chargeOf = (row, column) => (row?.ledger ? -num(row.ledger[column]) || 0 : Math.abs(num(row?.[column])));

const isRefunded = row => num(row?.refund_amount) > 0.01;

/** The Flipkart settlement reconciliation of one order (flipkartReco.js). */
export function reconcileRow(rc, row) {
  const o = toAuditOrder(row);
  const L = row?.ledger || null;
  const base = feeBase(o);
  const quantity = feeQuantity(o);
  const hasCard = rulesConfigured(rc) && Boolean(o.rateCategory) && base > 0;
  const result = reconcileFlipkartOrder({
    ledger: L,
    returnInfo: row?.return_info || null,
    invoiceAmount: o.invoiceAmount,
    quantity,
    fulfilmentType: o.fulfilmentType,
    expectedFees: isReturn => {
      if (!hasCard) return null;
      const fees = expectedFeesForOrder(rc, o, {
        isReturn,
        // Flipkart picks the rate by the order date it prints on the settlement; the orders row can be days later.
        orderDate: L?.order_date || o.orderDate || undefined,
        // Flipkart measures the parcel and names the zone on the settlement row.
        weight: Math.max(num(L?.dead_weight), num(L?.volumetric_weight)) || o.weight,
        zone: String(L?.shipping_zone || o.zone).toLowerCase(),
      });
      return fees.commission == null && fees.fixedFee == null && fees.collectionFee == null ? null : fees;
    },
  });
  return {
    ...result,
    orderId: row?.order_id ?? null,
    orderItemId: o.orderItemId,
    orderDate: o.orderDate,
    sku: row?.sku ?? null,
  };
}

/** Accepts /orders rows (camelCase) and audit-SQL rows (snake_case). */
export function toAuditOrder(row = {}) {
  if (row.isAuditOrder) return row;
  const storedMarketplace = String(pick(row, 'marketplace') || 'flipkart').trim().toLowerCase();
  const rawCategory = pick(row, 'rateCategory', 'rate_category', 'category') || '';
  // Mirror IS_SHOPSY_ORDER (orderRateChannel.js): a Shopsy order stored under
  // flipkart with a shopsy_ category prices from the shopsy card on every
  // engine path (the SQL paths already alias the channel marketplace).
  const marketplace = storedMarketplace === 'shopsy' || /^shopsy[\s_-]+/i.test(String(rawCategory).trim())
    ? 'shopsy' : storedMarketplace;
  return {
    isAuditOrder: true,
    orderItemId: pick(row, 'orderItemId', 'order_item_id'),
    orderDate: pick(row, 'rawDate', 'order_date', 'orderDate'),
    marketplace,
    sellerAccount: String(pick(row, 'sellerAccount', 'seller_account') || 'default'),
    // A Shopsy order stored with a plain category ('kurta') prices from the
    // shopsy_ rule rows, so name the channel category at normalization.
    rateCategory: normalizeMarketplaceCategory(rawCategory, marketplace),
    masterCategory: pick(row, 'masterCategory', 'master_category'),
    // COALESCE(o.brand, o.brand_name)
    brand: pick(row, 'brand', 'brandName', 'brand_name'),
    weight: parseWeightKg(pick(row, 'weightSlab', 'weight_slab', 'weight')),
    fulfilmentType: pick(row, 'fulfilmentType', 'fulfilment_type'),
    zone: String(pick(row, 'shippingZone', 'shipping_zone') || 'national').toLowerCase(),
    // Myntra logistics pricing inputs (portal level/zone). Absent on
    // current order rows, so logistics fees stay explicitly unpriced
    // instead of borrowing another account's or a guessed level.
    myntraLevel: num(pick(row, 'myntraLevel', 'myntra_level', 'level', 'shippingLevel')) || null,
    myntraZone: pick(row, 'myntraZone', 'myntra_zone') ? String(pick(row, 'myntraZone', 'myntra_zone')).toUpperCase() : null,
    // Flipkart order_type is Prepaid / Postpaid / PartPaid (no COD value is stored);
    // calculateFees lowercases it, so only 'postpaid' takes the postpaid collection rate.
    // shortcut: PartPaid is priced at the prepaid rate (as calculateFees always did), map it
    // once a rate card publishes a separate part-paid collection fee.
    paymentType: pick(row, 'orderType', 'order_type') || 'prepaid',
    qty: num(pick(row, 'qty')),
    invoiceAmount: num(pick(row, 'finalInvoiceAmount', 'final_invoice_amount')),
    totalShareAmount: num(pick(row, 'totalShareAmount', 'total_share_amount')),
    settledSaleAmount: num(pick(row, 'settledSaleAmount', 'settled_sale_amount')),
    settledQuantity: num(pick(row, 'settledQuantity', 'settled_quantity')),
  };
}

/**
 * The price the marketplace charged fees on. Myntra: total_share_amount
 * (orders has no seller price), else the invoice. Others: the paid row's sale
 * amount, else the invoice.
 */
export function feeBase(order) {
  const o = toAuditOrder(order);
  const price = o.marketplace === 'myntra'
    ? (o.totalShareAmount || o.invoiceAmount)
    : (o.settledSaleAmount > 0 ? o.settledSaleAmount : o.invoiceAmount);
  return round2(price);
}

export function feeQuantity(order) {
  const o = toAuditOrder(order);
  return Math.max(1, Math.trunc(o.settledQuantity || o.qty || 1) || 1);
}

/** Expected marketplace fees for one order line from rate card `rc`. */
export function expectedFeesForOrder(rc, order, overrides = {}) {
  const o = toAuditOrder(order);
  return calculateFees(rc, {
    category: o.rateCategory,
    brandName: o.brand,
    weight: o.weight,
    fulfilmentType: o.fulfilmentType || undefined,
    zone: o.zone,
    paymentType: o.paymentType,
    orderDate: o.orderDate || undefined,
    price: feeBase(o),
    quantity: feeQuantity(o),
    ...overrides,
  });
}

/** The audit's category matcher: a commission rule for this marketplace category active on `onDate`. */
export function hasCommissionRule(rc, category, onDate) {
  const key = normalizeCategory(category);
  return Boolean(rc?.commission?.some(r => r.category === key
    && (!r.startDate || r.startDate <= onDate) && (!r.endDate || r.endDate >= onDate)));
}

/** True when a commission rule for the category overlaps [from, to] (inclusive ISO dates). */
export function hasCommissionRuleInRange(rc, category, from, to) {
  const key = normalizeCategory(category);
  if (!rc?.commission?.some(r => r.category === key)) return false;
  if (!from || !to) return hasCommissionRule(rc, category, to || from);
  return rc.commission.some(r => r.category === key
    && (!r.startDate || r.startDate <= to) && (!r.endDate || r.endDate >= from));
}

export function rulesConfigured(rc) {
  return Boolean(rc && (rc.commission?.length || rc.fixedFee?.length || rc.collectionFee?.length
    || rc.pickAndPack?.length || rc.franchiseFee?.length || rc.myntraLogisticsFees?.length));
}

/**
 * Compare one order's paid-row fees with the rate card.
 * status: ok | overcharged | undercharged | no_settlement | no_rule.
 * Issues carry diff = actual − expected (positive = overcharged).
 */
export function auditOrder(rc, row) {
  const o = toAuditOrder(row);
  const base = feeBase(o);
  const quantity = feeQuantity(o);
  const disputes = row?.dispute_statuses || row?.disputeStatuses || {};
  const result = {
    orderItemId: o.orderItemId,
    orderDate: o.orderDate,
    marketplace: o.marketplace,
    sellerAccount: o.sellerAccount,
    masterCategory: o.masterCategory,
    rateCategory: o.rateCategory,
    rateCategoryKey: o.rateCategory ? normalizeCategory(o.rateCategory) : null,
    brand: o.brand,
    invoiceAmount: round2(o.invoiceAmount),
    feeBase: base,
    quantity,
    status: 'no_settlement',
    lines: [],
    issues: [],
    expected: null,
    totalOvercharge: 0,
    totalUndercharge: 0,
  };
  // Myntra level-based logistics fees are additive evidence on the audit
  // result: priced only from the account's own rc_myntra_logistics_fee rows
  // when the order carries a verified level/zone, unpriced with a reason
  // otherwise. Collection stays unpriced until its base/eligibility are
  // verified (the portal prints only a 0-2% range). Totals are unchanged.
  const withLogistics = (res) => {
    if (o.marketplace !== 'myntra') return res;
    const rows = rc?.myntraLogisticsFees || [];
    const date = o.orderDate ? String(o.orderDate).slice(0, 10) : null;
    const price = feeFamily => expectedLogisticsFee(rows, { feeFamily, level: o.myntraLevel, zone: o.myntraZone, date, quantity });
    return {
      ...res,
      logistics: {
        reverse: price('reverse'),
        forward: price('forward'),
        pick_pack: price('pick_pack'),
        air: price('air'),
        recall: price('recall'),
        iwit: price('iwit'),
        collection: { expected: null, status: 'unpriced', reason: 'collection_range_unverified' },
      },
    };
  };
  if (row?.ledger && isFlipkart(o.marketplace)) return auditLedgerOrder(rc, row, result, disputes);
  if (num(row?.settled_row_count ?? row?.settledRowCount) <= 0) return withLogistics(result);
  // Nothing to compare without a rule, a marketplace category or a price base.
  if (!rulesConfigured(rc) || !o.rateCategory || base <= 0) return withLogistics({ ...result, status: 'no_rule' });

  const expected = expectedFeesForOrder(rc, o);
  // Myntra pick & pack is level-based (rc_myntra_logistics_fee), so the
  // weight/price-shaped rc_pick_pack expectation must never compete with
  // it: when the level-based fee actually prices this order, the compared
  // line stands down and the additive logistics result is the single
  // source. When it cannot price (no level, date outside the card), the
  // legacy comparison keeps auditing the settled fee.
  let logisticsPriced = false;
  if (o.marketplace === 'myntra') {
    const ppDate = o.orderDate ? String(o.orderDate).slice(0, 10) : null;
    const pp = expectedLogisticsFee(rc?.myntraLogisticsFees || [], { feeFamily: 'pick_pack', level: o.myntraLevel, zone: o.myntraZone, date: ppDate, quantity });
    if (pp.status === 'priced') { expected.pickPack = null; logisticsPriced = true; }
  }
  // A generic franchise row (category 'all') alone never means the card
  // prices this category; the Exception Inbox flags the same gap. A
  // category-specific franchise rule does price it, so its comparison runs.
  const franchiseSpecific = expected.franchiseFee != null
    && expected.franchiseFeeMeta?.category && expected.franchiseFeeMeta.category !== 'all';
  if (!franchiseSpecific && !logisticsPriced && FEE_LINES.every(line => !line.compared || line.key === 'franchise_fee' || expected[line.expected] == null)) {
    return withLogistics({ ...result, status: 'no_rule' });
  }
  let over = 0;
  let under = 0;
  const refunded = isRefunded(row);
  for (const line of FEE_LINES) {
    if (!line.compared) continue;
    const exp = expected[line.expected];
    const actual = round2(Math.abs(num(row?.[line.actual])));
    // A fee the settlement does not itemize (0) is not compared, as before.
    if (exp == null || actual === 0) continue;
    // A returned order's total is net of the reversal: a leftover credit or a net below the card is not an undercharge.
    if (refunded && (num(row?.[line.actual]) < 0 || exp - actual > FEE_AUDIT_TOLERANCE)) continue;
    // Diff on the rounded expected value so line, month and fee totals agree to the paisa.
    const diff = round2(actual - round2(exp));
    const compared = { key: line.key, fee: line.label, expected: round2(exp), actual, diff };
    result.lines.push(compared);
    if (Math.abs(diff) > FEE_AUDIT_TOLERANCE) {
      result.issues.push({ ...compared, overcharged: diff > 0, disputeStatus: disputes[line.key] || null });
      if (diff > 0) over += diff; else under += -diff;
    }
  }
  const status = result.issues.length === 0 ? 'ok' : (over > 0 ? 'overcharged' : 'undercharged');
  return withLogistics({
    ...result,
    status,
    expected,
    totalOvercharge: round2(over),
    totalUndercharge: round2(under),
  });
}

// Fee-audit line key → flipkartReco fee column.
const RECO_COLUMN = { pick_pack: 'pick_pack_fee' };

/** auditOrder for a Flipkart order with a ledger: the fee lines of the reconciliation. */
function auditLedgerOrder(rc, row, result, disputes) {
  const reco = reconcileRow(rc, row);
  const o = toAuditOrder(row);
  if (!rulesConfigured(rc) || reco.status === 'no_rate_card' && !reco.lines.commission.expected) {
    return { ...result, status: 'no_rule', reco };
  }
  let over = 0;
  let under = 0;
  const lines = [];
  const issues = [];
  for (const line of FEE_LINES) {
    const column = RECO_COLUMN[line.key] || line.actual;
    const expected = paise(-reco.lines[column].expected);
    const actual = paise(-reco.lines[column].actual);
    // Nothing to compare when neither side moved, or the settlement has not reached the fee yet.
    if ((expected === 0 && actual === 0) || (reco.status === 'partial' && actual === 0)) continue;
    const compared = { key: line.key, fee: line.label, expected, actual, diff: paise(actual - expected) };
    lines.push(compared);
    if (Math.abs(compared.diff) > RECO_TOLERANCE) {
      issues.push({ ...compared, overcharged: compared.diff > 0, disputeStatus: disputes[line.key] || null });
      if (compared.diff > 0) over += compared.diff; else under -= compared.diff;
    }
  }
  return {
    ...result,
    status: issues.length === 0 ? 'ok' : (over > 0 ? 'overcharged' : 'undercharged'),
    lines,
    issues,
    reco,
    expected: {
      commissionRate: rc && o.rateCategory ? expectedFeesForOrder(rc, o, { orderDate: row.ledger.order_date || o.orderDate || undefined }).commissionRate : null,
      gstOnFees: paise(-reco.lines.gst.expected),
      tcs: paise(-reco.tax.tcs),
      tds: paise(-reco.tax.tds),
      totalFees: paise(lines.reduce((total, line) => total + line.expected, -reco.lines.gst.expected)),
    },
    totalOvercharge: round2(over),
    totalUndercharge: round2(under),
  };
}

export const cardKey = (marketplace, account) => `${marketplace}\u0001${account}`;

/**
 * One DB-only rate card per (marketplace, account); never the Excel workbook.
 * A card with no rules maps to null ("not configured"); a card that could not
 * be read throws, so a failed query is never reported as "not configured".
 */
export async function loadRateCards(pairs) {
  const cards = new Map();
  await Promise.all([...pairs].map(async ([marketplace, account]) => {
    // loadFromDb answers empty arrays for an unconfigured card and null only when a query failed.
    const card = await loadFromDb(marketplace, account);
    if (!card) throw new Error(`The ${marketplace} rate card could not be loaded`);
    cards.set(cardKey(marketplace, account), rulesConfigured(card) ? card : null);
  }));
  return cards;
}

function emptyMonth(month) {
  return {
    month, orders: 0, ordersWithSettlement: 0, settledOrders: 0, checkedOrders: 0, issueCount: 0,
    returnOrders: 0, returnAmount: 0, saleValue: 0, invoiceValue: 0, netSettled: 0,
    totalDeducted: 0, feeVariance: 0,
  };
}

function compactIssue(audit, month) {
  return {
    orderItemId: audit.orderItemId,
    orderDate: audit.orderDate,
    month,
    sellerAccount: audit.sellerAccount,
    masterCategory: audit.masterCategory,
    rateCategory: audit.rateCategory,
    rateCategoryKey: audit.rateCategoryKey,
    brand: audit.brand,
    invoiceAmount: audit.invoiceAmount,
    feeBase: audit.feeBase,
    quantity: audit.quantity,
    status: audit.status,
    issues: audit.issues,
    totalOvercharge: audit.totalOvercharge,
    totalUndercharge: audit.totalUndercharge,
  };
}

/**
 * Actual totals cover every order with an order_settlement_totals_by_seller row (the
 * Sale Statement universe). Expected values and variance cover comparable
 * settled orders only (status ok / overcharged / undercharged).
 */
// Full-history loops pause every YIELD_EVERY orders so health checks and other requests are answered meanwhile.
const YIELD_EVERY = 500;
const runNow = steps => { let step; do step = steps.next(); while (!step.done); return step.value; };
async function runPaced(steps) {
  let step;
  while (!(step = steps.next()).done) await new Promise(setImmediate);
  return step.value;
}

export const aggregateFeeAudit = (rows, cards = new Map()) => runNow(feeAuditSteps(rows, cards));

function* feeAuditSteps(rows, cards) {
  const lines = new Map([...FEE_LINES, ...TAX_LINES].map(line => [line.key, {
    key: line.key, label: line.label, group: FEE_LINES.includes(line) ? 'mp' : 'tax', actual: line.actual,
    compared: line.compared !== false, charged: 0, chargedCompared: 0, expected: 0, comparedOrders: 0,
  }]));
  const months = new Map();
  const counts = { totalOrders: 0, ordersWithSettlement: 0, settledOrders: 0, checkedOrders: 0, noRuleOrders: 0, overchargedCount: 0, underchargedCount: 0, returnOrders: 0 };
  const money = { saleValue: 0, invoiceValue: 0, netSettlement: 0, refunds: 0, totalOvercharged: 0, totalUndercharged: 0 };
  const issueRows = [];
  const noRuleRows = [];
  let statutoryExpected = 0;

  let seen = 0;
  for (const row of rows) {
    if (++seen % YIELD_EVERY === 0) yield;
    const o = toAuditOrder(row);
    const month = row.month || String(o.orderDate || '').slice(0, 7) || 'unknown';
    if (!months.has(month)) months.set(month, emptyMonth(month));
    const m = months.get(month);
    m.orders += 1;
    counts.totalOrders += 1;

    const hasSettlement = row.has_settlement ?? (row.net_bank != null);
    const base = feeBase(o);
    if (hasSettlement) {
      const refund = num(row.refund_amount);
      const isReturn = refund > 0.01;
      counts.ordersWithSettlement += 1;
      m.ordersWithSettlement += 1;
      money.saleValue += base;
      money.invoiceValue += o.invoiceAmount;
      money.netSettlement += num(row.net_bank);
      money.refunds += refund;
      m.saleValue += base;
      m.invoiceValue += o.invoiceAmount;
      m.netSettled += num(row.net_bank);
      m.returnAmount += refund;
      if (isReturn) { counts.returnOrders += 1; m.returnOrders += 1; }
      for (const line of lines.values()) {
        const charged = chargeOf(row, line.actual);
        line.charged += charged;
        m.totalDeducted += charged;
      }
      // Statutory GST on what was actually charged.
      const taxable = ['commission', 'fixed_fee', 'franchise_fee']
        .concat(row.ledger ? ['collection_fee', 'pick_pack_fee', 'customer_addon_recovery'] : [])
        .reduce((sum, column) => sum + chargeOf(row, column), 0);
      statutoryExpected += taxable * 0.18;
    }

    if (hasSettlement && row.ledger) statutoryExpected += chargeOf(row, 'reverse_shipping') * reverseGstRate(row.ledger.reverse_date);

    const audit = auditOrder(cards.get(cardKey(o.marketplace, o.sellerAccount)) || null, row);
    if (audit.status === 'no_settlement') continue;
    counts.settledOrders += 1;
    m.settledOrders += 1;
    if (audit.status === 'no_rule') {
      counts.noRuleOrders += 1;
      noRuleRows.push(compactIssue(audit, month));
      continue;
    }
    counts.checkedOrders += 1;
    m.checkedOrders += 1;
    for (const compared of audit.lines) {
      const line = lines.get(compared.key);
      line.expected += compared.expected;
      line.chargedCompared += compared.actual;
      line.comparedOrders += 1;
      line.compared = true;
      m.feeVariance += compared.diff;
    }
    // Taxes: GST from calculateFees' rule; TCS / TDS as a share of the fee base.
    // Outside the Flipkart ledger a returned order's taxes are netted against their reversal: nothing to compare.
    const netted = !audit.reco && isRefunded(row);
    const gst = lines.get('gst_on_fees');
    if (!netted && audit.expected?.gstOnFees != null) {
      gst.expected += audit.expected.gstOnFees;
      gst.chargedCompared += chargeOf(row, 'gst_on_mp_fees');
      gst.comparedOrders += 1;
    }
    for (const tax of TAX_LINES.filter(item => item.rate && !netted)) {
      const line = lines.get(tax.key);
      line.expected += audit.reco ? audit.expected[tax.key] : base * tax.rate;
      line.chargedCompared += chargeOf(row, tax.actual);
      line.comparedOrders += 1;
    }
    if (audit.issues.length) {
      m.issueCount += 1;
      if (audit.status === 'overcharged') counts.overchargedCount += 1;
      else counts.underchargedCount += 1;
      money.totalOvercharged += audit.totalOvercharge;
      money.totalUndercharged += audit.totalUndercharge;
      issueRows.push(compactIssue(audit, month));
    }
  }

  const totalDeducted = [...lines.values()].reduce((sum, line) => sum + line.charged, 0);
  const feeVariance = [...lines.values()].filter(line => line.group === 'mp' && line.compared)
    .reduce((sum, line) => sum + (line.chargedCompared - line.expected), 0);
  const byFee = [...lines.values()].map(line => ({
    key: line.key,
    label: line.label,
    group: line.group,
    compared: line.compared,
    charged: round2(line.charged),
    expected: line.compared ? round2(line.expected) : null,
    chargedCompared: line.compared ? round2(line.chargedCompared) : null,
    variance: line.compared ? round2(line.chargedCompared - line.expected) : null,
    comparedOrders: line.comparedOrders,
    coveragePct: line.compared ? pct(line.chargedCompared, line.charged) : null,
    pctOfSales: pct(line.charged, money.saleValue),
    pctOfTotal: pct(line.charged, totalDeducted),
  }));
  const gstCharged = lines.get('gst_on_fees').charged;

  const byMonth = [...months.values()].sort((a, b) => a.month.localeCompare(b.month)).map(m => ({
    ...m,
    returnAmount: round2(m.returnAmount),
    saleValue: round2(m.saleValue),
    invoiceValue: round2(m.invoiceValue),
    netSettled: round2(m.netSettled),
    totalDeducted: round2(m.totalDeducted),
    feeVariance: round2(m.feeVariance),
    expectedNet: round2(m.netSettled + m.feeVariance),
    effectiveRatePct: pct(m.totalDeducted, m.saleValue),
  }));

  const issueCount = counts.overchargedCount + counts.underchargedCount;
  issueRows.sort((a, b) => (b.totalOvercharge + b.totalUndercharge) - (a.totalOvercharge + a.totalUndercharge)
    || String(b.orderDate || '').localeCompare(String(a.orderDate || '')));
  // no_rule rows are paged: a deterministic order keeps pages stable when
  // the audit recomputes over a differently-ordered source query.
  noRuleRows.sort((a, b) => String(a.month || '').localeCompare(String(b.month || ''))
    || String(a.orderItemId || '').localeCompare(String(b.orderItemId || '')));

  return {
    summary: {
      ...counts,
      issueCount,
      issuePct: pct(issueCount, counts.checkedOrders),
      totalOvercharged: round2(money.totalOvercharged),
      totalUndercharged: round2(money.totalUndercharged),
      saleValue: round2(money.saleValue),
      invoiceValue: round2(money.invoiceValue),
      netSettlement: round2(money.netSettlement),
      refunds: round2(money.refunds),
      totalDeducted: round2(totalDeducted),
      deductionPct: pct(totalDeducted, money.saleValue),
      feeVariance: round2(feeVariance),
      expectedNet: round2(money.netSettlement + feeVariance),
    },
    byFee,
    statutoryGst: {
      label: 'Statutory check: GST on the fees actually charged',
      expected: round2(statutoryExpected),
      charged: round2(gstCharged),
      variance: round2(gstCharged - statutoryExpected),
    },
    byMonth,
    issueRows,
    noRuleRows,
  };
}

const isIsoDate = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  // Date.parse rolls impossible dates over (2026-02-31 -> Mar 3); PostgreSQL
  // rejects those ::date casts, so require an exact round trip.
  if (value.startsWith('0000-')) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
};

/** Explicit query params only; malformed dates are ignored. */
export function parseFeeAuditQuery(query = {}) {
  const raw = String(query.marketplace || 'flipkart').trim().toLowerCase();
  if (!/^[a-z0-9_]{1,32}$/.test(raw)) throw inputError('marketplace is invalid');
  let marketplace = raw;
  let sellerAccount = String(query.seller_account ?? '').trim();
  if (raw === 'myntra_vb' || raw === 'myntra_ej') {
    marketplace = 'myntra';
    sellerAccount = raw;
  }
  if (sellerAccount.toLowerCase() === 'all') sellerAccount = '';
  if (sellerAccount.length > 100) throw inputError('seller_account is too long');
  const category = String(query.category ?? '').trim();
  if (category.length > 200) throw inputError('category is too long');
  return {
    marketplace,
    sellerAccount: sellerAccount || null,
    startDate: isIsoDate(query.startDate) ? query.startDate : null,
    endDate: isIsoDate(query.endDate) ? query.endDate : null,
    category: category || null,
  };
}

/** ONE parameterised query: orders + paid-row settlement totals + dispute state. */
export function buildFeeAuditQuery({ marketplace, sellerAccount, startDate, endDate, category, orderItemId, orderSearch, orderItemIds } = {}) {
  const values = [];
  const where = [];
  // Which settlement rows the Flipkart ledger has to add up.
  let ledgerWhere = 'order_item_id IS NOT NULL';
  if (orderItemId) {
    const param = `$${values.push(orderItemId)}`;
    where.push(`o.order_item_id = ${param}`);
    ledgerWhere = `order_item_id = ${param}`;
  } else if (orderSearch) {
    // An order id (with or without OD) or an order item id; the date range does not apply.
    const param = `$${values.push(orderSearch)}`;
    const match = `(order_item_id = ${param} OR order_id = ${param} OR order_id = 'OD' || ${param})`;
    where.push(`(o.order_item_id = ${param} OR o.order_id = ${param} OR o.order_id = 'OD' || ${param})`);
    where.push(`(${orderMarketplaceFilterSql(`$${values.push(marketplace)}`)})`);
    ledgerWhere = `order_item_id IN (SELECT order_item_id FROM orders WHERE ${match})`;
  } else {
    // Effective date = order date, else the settlement payment date (the
    // SELECT below coalesces the same way); a row with neither has no month.
    const effectiveDate = 'COALESCE(o.order_date, s.payment_date)';
    where.push(`${effectiveDate} IS NOT NULL`);
    // Shopsy scope = the Shopsy channel (shopsy rows plus legacy flipkart
    // rows with shopsy_ categories); other scopes keep the stored value.
    where.push(`(${orderMarketplaceFilterSql(`$${values.push(marketplace)}`)})`);
    if (sellerAccount) where.push(`${ACCOUNT_SQL} = $${values.push(sellerAccount)}`);
    if (startDate) where.push(`${effectiveDate} >= $${values.push(startDate)}::date`);
    if (endDate) where.push(`${effectiveDate} <= $${values.push(endDate)}::date`);
    // The filter is the master category; the rate lookup still uses o.category.
    if (category) where.push(`${MASTER_CATEGORY_SQL} = $${values.push(category)}`);
  }
  // One page of a reconciliation: the same scope, only those orders.
  if (orderItemIds) {
    const param = `$${values.push(orderItemIds)}`;
    where.push(`o.order_item_id = ANY(${param}::text[])`);
    ledgerWhere = `order_item_id = ANY(${param}::text[])`;
  }
  const withLedger = Boolean(orderItemId) || isFlipkart(marketplace);
  // Zero sums are stripped below: most fee columns are empty on any one order, and a
  // full-history scope holds one ledger per order in memory.
  const nonZero = (expression, name) => `NULLIF(${expression}, 0) AS ${name}`;
  const sum = column => nonZero(`SUM(${column})`, column);
  return {
    values,
    text: `
      WITH disputes AS (
        SELECT order_item_id, jsonb_object_agg(fee_type, dispute_status) AS dispute_statuses
        FROM fee_disputes
        GROUP BY order_item_id
      )${withLedger ? `,
      fk_ledger AS (
        SELECT order_item_id,
          ${['sale_amount', 'refund', 'commission', 'fixed_fee', 'collection_fee', 'pick_pack_fee', 'shipping_fee',
    'reverse_shipping', 'franchise_fee', 'no_cost_emi_fee', 'installation_fee', 'tech_visit_fee', 'uninstallation_fee',
    'customer_addon_recovery', 'shopsy_marketing_fee', 'cancellation_fee', 'marketplace_fee', 'tcs', 'tds',
    'gst_on_mp_fees'].map(sum).join(', ')},
          ${nonZero('SUM(CASE WHEN refund < 0 THEN 0 ELSE COALESCE(total_offer_amount,0) + COALESCE(my_share,0) END)', 'sale_adj')},
          ${nonZero('SUM(CASE WHEN refund < 0 THEN COALESCE(total_offer_amount,0) + COALESCE(my_share,0) ELSE 0 END)', 'return_adj')},
          ${nonZero('SUM(COALESCE(protection_fund,0) + COALESCE(offer_adjustments,0) + COALESCE(customer_addons,0))', 'claims')},
          ${nonZero('SUM(bank_settlement)', 'bank')},
          MAX(sale_amount + COALESCE(total_offer_amount,0) + COALESCE(my_share,0)) FILTER (WHERE sale_amount > 0) AS sale_price,
          MAX(return_type) FILTER (WHERE refund < 0) AS return_type,
          TO_CHAR(MIN(payment_date) FILTER (WHERE reverse_shipping < 0), 'YYYY-MM-DD') AS reverse_date,
          TO_CHAR(MIN(order_date), 'YYYY-MM-DD') AS order_date,
          MAX(dead_weight) AS dead_weight, MAX(volumetric_weight) AS volumetric_weight,
          MAX(NULLIF(shipping_zone, '')) AS shipping_zone
        FROM fk_settlement_orders
        WHERE ${ledgerWhere}
        GROUP BY order_item_id
      ),
      latest_return AS (
        SELECT DISTINCT ON (order_item_id) order_item_id, return_type, return_status, quantity
        FROM returns
        WHERE marketplace = 'flipkart' AND LOWER(COALESCE(return_status, '')) <> 'cancelled' AND ${ledgerWhere}
        ORDER BY order_item_id, return_approval_date DESC NULLS LAST, id DESC
      )` : ''}
      SELECT
        o.order_item_id, o.order_id, o.sku,
        ${withLedger ? 'jsonb_strip_nulls(to_jsonb(f)) AS ledger, jsonb_strip_nulls(to_jsonb(r)) AS return_info,' : ''}
        TO_CHAR(COALESCE(o.order_date, s.payment_date), 'YYYY-MM-DD') AS order_date,
        TO_CHAR(DATE_TRUNC('month', COALESCE(o.order_date, s.payment_date)), 'YYYY-MM') AS month,
        ${ORDER_RATE_MARKETPLACE_SQL} AS marketplace,
        ${ACCOUNT_SQL} AS seller_account,
        o.category AS rate_category,
        ${MASTER_CATEGORY_SQL} AS master_category,
        COALESCE(NULLIF(o.brand, ''), o.brand_name) AS brand,
        o.weight_slab, o.fulfilment_type, o.shipping_zone, o.order_type, o.qty,
        o.final_invoice_amount, o.total_share_amount,
        (s.order_item_id IS NOT NULL) AS has_settlement,
        s.commission, s.fixed_fee, s.collection_fee, s.pick_pack_fee, s.franchise_fee,
        s.shipping_fee, s.reverse_shipping, s.tcs, s.tds, s.gst_on_mp_fees,
        s.net_bank, s.refund_amount, s.settled_row_count, s.settled_quantity,
        ${withLedger ? 'COALESCE(f.sale_price, s.settled_sale_amount) AS settled_sale_amount' : 's.settled_sale_amount'},
        d.dispute_statuses
      FROM orders o
      ${MASTER_CATEGORY_JOINS}
      LEFT JOIN ${ORDER_SETTLEMENT_TOTALS_TABLE} s ON ${orderTotalsSql('s')}
      LEFT JOIN disputes d ON d.order_item_id = o.order_item_id
      ${withLedger ? `LEFT JOIN fk_ledger f ON f.order_item_id = o.order_item_id
      LEFT JOIN latest_return r ON r.order_item_id = o.order_item_id` : ''}
      WHERE ${where.join(' AND ')}
    `,
  };
}

/** Rate card for one order (drawer); DB rows only. */
export async function loadRateCard(marketplace, account) {
  const cards = await loadRateCards([[marketplace, account]]);
  return cards.get(cardKey(marketplace, account)) || null;
}

/**
 * Run `work` once per scope and data version and keep the result (the newest `max`). Without a readable data
 * version nothing is kept, so a result can never outlive the data it came from.
 */
async function memoized(store, max, scope, work) {
  const version = await currentDataVersion();
  const prefix = version == null ? null : `${reportCacheGeneration()}|${version}|`;
  const key = prefix && `${prefix}${JSON.stringify(scope)}`;
  // A result of an older data version can never be served again: free it now.
  if (prefix) for (const old of store.keys()) if (!old.startsWith(prefix)) store.delete(old);
  if (key && store.has(key)) {
    const hit = store.get(key);
    store.delete(key);
    store.set(key, hit);
    return hit;
  }
  const result = work();
  if (key) {
    store.set(key, result);
    while (store.size > max) store.delete(store.keys().next().value);
    result.catch(() => store.delete(key));
  }
  return result;
}

async function loadAuditRows(pool, scope) {
  const { text, values } = buildFeeAuditQuery(scope);
  const { rows } = await pool.query(text, values);
  const cards = await cardsForRows(rows, scope);
  return { rows, cards, rulesConfigured: [...cards.values()].some(Boolean) };
}

/**
 * Full audit for a scope, memoized per data version so issue pages, status
 * filters and the export reuse one computation.
 */
export async function computeFeeAudit(pool, scope) {
  return memoized(memo, MEMO_MAX, scope, async () => {
    const { rows, cards, rulesConfigured } = await loadAuditRows(pool, scope);
    return { ...await runPaced(feeAuditSteps(rows, cards)), rulesConfigured };
  });
}

async function cardsForRows(rows, scope) {
  const defaultAccount = scope.marketplace === 'myntra' ? 'myntra_vb' : 'default';
  const account = scope.sellerAccount || defaultAccount;
  const pairs = new Map([[cardKey(scope.marketplace, account), [scope.marketplace, account]]]);
  let seen = 0;
  for (const row of rows) {
    if (++seen % YIELD_EVERY === 0) await new Promise(setImmediate);
    const o = toAuditOrder(row);
    pairs.set(cardKey(o.marketplace, o.sellerAccount), [o.marketplace, o.sellerAccount]);
  }
  return loadRateCards(pairs.values());
}

// Every order of an export goes out as JSON; beyond this the date range has to be narrowed.
const EXPORT_MAX_ORDERS = 50_000;

const reconcileAuditRow = (cards, row) => {
  const o = toAuditOrder(row);
  return reconcileRow(cards.get(cardKey(o.marketplace, o.sellerAccount)) || null, row);
};

// What any status filter or page needs without keeping the priced orders: the particulars summed per status
// (they add up) and one sort entry per order, largest difference first.
function* summarizeReconciliation(rows, cards) {
  const statuses = new Map();
  const entries = [];
  for (const [index, row] of rows.entries()) {
    if (index % YIELD_EVERY === YIELD_EVERY - 1) yield;
    const result = reconcileAuditRow(cards, row);
    if (!statuses.has(result.status)) statuses.set(result.status, particularsTotals());
    statuses.get(result.status).add(result);
    entries.push({
      status: result.status,
      difference: Math.abs(result.difference),
      id: String(result.orderItemId),
      account: row.seller_account,
      index,
    });
  }
  entries.sort((a, b) => b.difference - a.difference || a.id.localeCompare(b.id));
  return { statuses, entries };
}

function pickReconciliation({ statuses, entries }, { status = 'settled', page = 1, pageSize = 50, all = false } = {}) {
  const counts = {};
  for (const entry of entries) counts[entry.status] = (counts[entry.status] || 0) + 1;
  const totals = particularsTotals();
  for (const [name, statusTotals] of statuses) {
    if (matchesRecoFilter(name, status)) totals.merge(statusTotals);
  }
  const matched = entries.filter(entry => matchesRecoFilter(entry.status, status));
  if (all && matched.length > EXPORT_MAX_ORDERS) {
    throw inputError(`Export is limited to ${EXPORT_MAX_ORDERS} orders; narrow the date range`);
  }
  return {
    particulars: totals.rows(),
    counts,
    slice: all ? matched : matched.slice((page - 1) * pageSize, page * pageSize),
    page: { total: matched.length, page: all ? 1 : page, pageSize: all ? matched.length : pageSize, status },
  };
}

const reconciliationOf = ({ particulars, counts, page }, rows, cards) => ({
  particulars,
  counts,
  orders: { rows: rows.map(row => reconcileAuditRow(cards, row)), ...page },
});

/**
 * Settlement reconciliation of a scope. The particulars are the sum of exactly
 * the orders the status filter lists, so summary and order view cannot differ.
 */
export function aggregateReconciliation(rows, cards, options) {
  const picked = pickReconciliation(runNow(summarizeReconciliation(rows, cards)), options);
  return reconciliationOf(picked, picked.slice.map(entry => rows[entry.index]), cards);
}

// Three full-history summaries: each holds one small entry per order.
const RECO_MEMO_MAX = 3;
const recoMemo = new Map();

/**
 * A scope's summary is computed once per data version; a page, a status filter or the export then reads only
 * its own orders again instead of pricing the whole history each time.
 */
export async function computeReconciliation(pool, scope, options) {
  let loaded = null;
  const summary = await memoized(recoMemo, RECO_MEMO_MAX, scope, async () => {
    loaded = await loadAuditRows(pool, scope);
    return { ...await runPaced(summarizeReconciliation(loaded.rows, loaded.cards)), rulesConfigured: loaded.rulesConfigured };
  });
  const picked = pickReconciliation(summary, options);
  let rows;
  let cards;
  if (loaded) {
    rows = picked.slice.map(entry => loaded.rows[entry.index]);
    cards = loaded.cards;
  } else {
    const page = picked.slice.length
      ? await loadAuditRows(pool, { ...scope, orderItemIds: picked.slice.map(entry => entry.id) })
      : { rows: [], cards: new Map() };
    const byKey = new Map(page.rows.map(row => [`${row.seller_account}|${row.order_item_id}`, row]));
    rows = picked.slice.map(entry => byKey.get(`${entry.account}|${entry.id}`)).filter(Boolean);
    cards = page.cards;
  }
  return { ...reconciliationOf(picked, rows, cards), rulesConfigured: summary.rulesConfigured };
}

/** Issue rows for one status filter (default: overcharged + undercharged). */
export function filterIssueRows(audit, status = 'issues') {
  if (status === 'no_rule') return audit.noRuleRows;
  if (status === 'overcharged' || status === 'undercharged') return audit.issueRows.filter(row => row.status === status);
  return audit.issueRows;
}

/** Test hook: forget memoized audits. */
export function clearFeeAuditMemo() {
  memo.clear();
  recoMemo.clear();
}
