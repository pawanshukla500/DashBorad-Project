// Amazon's settlement file is a long ledger, not a rate card.  Keep the
// source descriptions intact in amazon_settlement_lines and translate them to
// these stable internal codes only when reporting/reconciling.
//
// A fee rule is deliberately not seeded here. Amazon fees depend on the
// seller's contracted rate card, programme, product/weight slab and period.
// Unconfigured fees must remain "not configured", never be compared against
// a public/default Amazon rate.

import { bestWaiver } from './amazonFeeWaivers.js';

export const AMAZON_FEE_CATALOG = Object.freeze([
  {
    code: 'commission',
    label: 'Commission / Referral Fee',
    programs: ['ALL', 'FBA', 'FLEX'],
    defaultBasis: 'percent_of_sale',
    reconcilable: true,
    description: 'Marketplace commission. Refund-commission credits are shown separately from sale charges.',
  },
  {
    code: 'fixed_closing_fee',
    label: 'Fixed Closing Fee',
    programs: ['ALL', 'FBA', 'FLEX'],
    defaultBasis: 'per_unit',
    reconcilable: true,
    description: 'Flat closing fee charged on the sale line.',
  },
  {
    code: 'fba_pick_pack',
    label: 'FBA Pick & Pack Fee',
    programs: ['FBA'],
    defaultBasis: 'per_unit',
    reconcilable: true,
    description: 'FBA fulfilment charge. This is not applied to Flex orders.',
  },
  {
    code: 'fba_weight_handling',
    label: 'Weight Handling Fee',
    programs: ['FBA', 'FLEX'],
    defaultBasis: 'per_unit',
    reconcilable: true,
    description: 'Weight/handling charge present in both observed FBA and Flex settlement rows.',
  },
  {
    code: 'technology_fee',
    label: 'Flex Technology Fee',
    programs: ['FLEX'],
    defaultBasis: 'per_unit',
    reconcilable: true,
    description: 'Flex charge used instead of FBA Pick & Pack.',
  },
  {
    code: 'refund_fee',
    label: 'Refund Fee',
    programs: ['ALL', 'FBA', 'FLEX'],
    defaultBasis: 'per_unit',
    reconcilable: true,
    description: 'Flat fee Amazon keeps when an order is refunded to the customer (per returned unit, by item price).',
  },
  {
    code: 'return_processing_fee',
    label: 'Return Processing Fee',
    programs: ['FBA', 'FLEX'],
    defaultBasis: 'per_unit',
    reconcilable: true,
    description: 'Specific fee charged for returns in certain categories (Apparel, Shoes).',
  },
  {
    code: 'shipping_chargeback',
    label: 'Shipping Chargeback',
    programs: ['ALL', 'FBA', 'FLEX'],
    defaultBasis: 'per_unit',
    reconcilable: true,
    description: 'Only configure when this is a contracted, order-level charge.',
  },
]);

export const AMAZON_RECONCILABLE_FEE_CODES = Object.freeze(
  AMAZON_FEE_CATALOG.filter(item => item.reconcilable).map(item => item.code),
);

export const AMAZON_CALCULATION_BASES = Object.freeze([
  'per_order_line',
  'per_unit',
  'percent_of_sale',
]);

export const AMAZON_PROGRAMS = Object.freeze(['ALL', 'FBA', 'FLEX']);

// This expression is intentionally more detailed than CATEGORY_CASE_SQL. The
// existing dashboard uses broad buckets for cross-marketplace summaries;
// Amazon fee reconciliation needs each contracted charge and its GST split.
export const AMAZON_FEE_CODE_CASE_SQL = `
  CASE
    WHEN amount_description = 'Principal' THEN 'principal'
    WHEN amount_description = 'Product Tax' THEN 'product_tax'
    WHEN amount_description = 'Shipping' THEN 'shipping'
    WHEN amount_description IN ('Shipping tax', 'Shipping Tax') THEN 'shipping_tax'
    WHEN amount_description ILIKE 'Shipping tax discount%' THEN 'shipping_tax_discount'
    WHEN amount_description ILIKE 'Shipping discount%' THEN 'shipping_discount'

    WHEN amount_type = 'ItemTCS' THEN 'tcs'
    WHEN amount_type = 'ItemTDS' THEN 'tds'

    WHEN amount_description ILIKE 'FBA Pick & Pack Fee%'
      AND (amount_description ILIKE '%CGST%' OR amount_description ILIKE '%SGST%' OR amount_description ILIKE '%IGST%' OR amount_description ILIKE '%GST%')
      THEN 'fba_pick_pack_tax'
    WHEN amount_description ILIKE 'FBA Pick & Pack Fee%' THEN 'fba_pick_pack'

    WHEN amount_description ILIKE 'FBA Weight Handling Fee%'
      AND (amount_description ILIKE '%CGST%' OR amount_description ILIKE '%SGST%' OR amount_description ILIKE '%IGST%' OR amount_description ILIKE '%GST%')
      THEN 'fba_weight_handling_tax'
    WHEN amount_description ILIKE 'FBA Weight Handling Fee%' THEN 'fba_weight_handling'

    WHEN amount_description ILIKE 'Fixed closing fee%'
      AND (amount_description ILIKE '%CGST%' OR amount_description ILIKE '%SGST%' OR amount_description ILIKE '%IGST%' OR amount_description ILIKE '%GST%')
      THEN 'fixed_closing_fee_tax'
    WHEN amount_description ILIKE 'Fixed closing fee%' THEN 'fixed_closing_fee'

    WHEN amount_description ILIKE 'Technology%Fee%'
      AND (amount_description ILIKE '%CGST%' OR amount_description ILIKE '%SGST%' OR amount_description ILIKE '%IGST%' OR amount_description ILIKE '%GST%')
      THEN 'technology_fee_tax'
    WHEN amount_description ILIKE 'Technology%Fee%' THEN 'technology_fee'

    WHEN amount_description ILIKE 'Refund commission%'
      AND (amount_description ILIKE '%CGST%' OR amount_description ILIKE '%SGST%' OR amount_description ILIKE '%IGST%' OR amount_description ILIKE '%GST%')
      THEN 'refund_fee_tax'
    WHEN amount_description ILIKE 'Refund commission%' THEN 'refund_fee'

    WHEN amount_description ILIKE '%commission%'
      AND (amount_description ILIKE '%CGST%' OR amount_description ILIKE '%SGST%' OR amount_description ILIKE '%IGST%' OR amount_description ILIKE '%GST%')
      THEN 'commission_tax'
    WHEN amount_description ILIKE 'Commission%' THEN 'commission'

    WHEN amount_description ILIKE 'Return Processing Fee%'
      AND (amount_description ILIKE '%CGST%' OR amount_description ILIKE '%SGST%' OR amount_description ILIKE '%IGST%' OR amount_description ILIKE '%GST%')
      THEN 'return_processing_fee_tax'
    WHEN amount_description ILIKE 'Return Processing Fee%' THEN 'return_processing_fee'

    WHEN amount_description ILIKE 'Shipping Chargeback%'
      AND (amount_description ILIKE '%CGST%' OR amount_description ILIKE '%SGST%' OR amount_description ILIKE '%IGST%' OR amount_description ILIKE '%GST%')
      THEN 'shipping_chargeback_tax'
    WHEN amount_description ILIKE 'Return Processing Fee%'
      AND (amount_description ILIKE '%CGST%' OR amount_description ILIKE '%SGST%' OR amount_description ILIKE '%IGST%' OR amount_description ILIKE '%GST%')
      THEN 'return_processing_fee_tax'
    WHEN amount_description ILIKE 'Return Processing Fee%' THEN 'return_processing_fee'

    WHEN amount_description ILIKE 'Shipping Chargeback%' THEN 'shipping_chargeback'

    WHEN amount_description ILIKE 'Gift wrap%' OR amount_description ILIKE 'Gift Wrap%' THEN 'gift_wrap'
    WHEN amount_type = 'Promotion' OR amount_description ILIKE '%discount%' OR amount_description ILIKE 'Promo%' THEN 'promotion'
    WHEN amount_type = 'FBA Inventory Reimbursement' THEN 'inventory_reimbursement'
    ELSE 'other'
  END
`;

function number(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function sameText(left, right) {
  return String(left || '').trim().toLowerCase() === String(right || '').trim().toLowerCase();
}

function dateInRange(date, startDate, endDate) {
  if (!date) return true;
  const value = String(date).slice(0, 10);
  if (startDate && value < String(startDate).slice(0, 10)) return false;
  if (endDate && value > String(endDate).slice(0, 10)) return false;
  return true;
}

function normalizedRule(rule) {
  return {
    ...rule,
    code: String(rule.fee_code || rule.code || '').trim(),
    sellerAccount: String(rule.seller_account || rule.sellerAccount || 'default').trim() || 'default',
    program: String(rule.program || 'ALL').trim().toUpperCase(),
    category: String(rule.category || 'ALL').trim() || 'ALL',
    brandName: String(rule.brand_name || rule.brandName || '').trim(),
    weightSlab: String(rule.weight_slab || rule.weightSlab || '').trim(),
    basis: String(rule.calculation_basis || rule.basis || 'per_unit').trim(),
    rate: number(rule.rate),
    taxRate: number(rule.tax_rate ?? rule.taxRate),
    priceMin: number(rule.price_min ?? rule.priceMin, 0),
    priceMax: number(rule.price_max ?? rule.priceMax, 999999),
    priority: number(rule.priority),
    zone: String(rule.shipping_zone || '').trim(),
    manual: rule.source !== 'amazon_published',
  };
}

// Each rule list is prepared once: doing it for every order and fee held the server for a minute on the full history.
const preparedRules = new WeakMap();
function rulesForFee(rules, feeCode) {
  if (!rules) return [];
  if (!preparedRules.has(rules)) preparedRules.set(rules, Map.groupBy(rules.map(normalizedRule), rule => rule.code));
  return preparedRules.get(rules).get(feeCode) || [];
}

// '0.5-1' is a band in kg (above 0.5 up to 1); anything else must equal the order's slab as text.
function weightMatches(slab, weight) {
  if (!slab) return true;
  const band = /^(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)$/.exec(slab);
  if (!band) return sameText(slab, weight);
  const kg = number(weight, 0);
  return kg > Number(band[1]) && kg <= Number(band[2]);
}

function ruleSpecificity(rule, row) {
  return [
    rule.sellerAccount === String(row.seller_account || 'default') ? 8 : 0,
    rule.program === String(row.program || '').toUpperCase() ? 4 : 0,
    !['', 'ALL'].includes(rule.category.toUpperCase()) ? 2 : 0,
    rule.brandName ? 2 : 0,
    rule.manual ? 1 : 0, // the seller's own rule beats the published card, whatever weight or zone the card splits by
    rule.weightSlab ? 2 : 0,
    rule.zone ? 2 : 0,
    rule.start_date ? 1 : 0,
    rule.priority,
    number(rule.id),
  ];
}

function compareSpecificity(left, right, row) {
  const a = ruleSpecificity(left, row);
  const b = ruleSpecificity(right, row);
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return b[index] - a[index];
  }
  return 0;
}

export function matchAmazonRateRule(rules, row, feeCode) {
  const program = String(row.program || '').toUpperCase();
  const category = String(row.category || '').trim();
  const brandName = String(row.brand_name || '').trim();
  const weightSlab = String(row.weight_slab || '').trim();
  const zone = String(row.shipping_zone || '').trim();
  const sellerAccount = String(row.seller_account || 'default').trim() || 'default';
  // Price bands are about one item. Closing and refund fee bands also include what the buyer paid for shipping.
  const shipping = feeCode === 'fixed_closing_fee' || feeCode === 'refund_fee'
    ? number(row.shipping_amount) + number(row.shipping_tax_amount) + number(row.shipping_discount_amount) + number(row.shipping_tax_discount_amount)
    : 0;
  const unitPrice = Number(((number(row.sale_amount) + shipping) / Math.max(1, number(row.quantity, 1))).toFixed(2));
  const orderDate = row.order_date || row.first_posted;

  return rulesForFee(rules, feeCode)
    .filter(rule => rule.sellerAccount === sellerAccount || rule.sellerAccount === 'default')
    .filter(rule => rule.program === 'ALL' || rule.program === program)
    .filter(rule => ['ALL', ''].includes(rule.category.toUpperCase()) || sameText(rule.category, category))
    .filter(rule => !rule.brandName || sameText(rule.brandName, brandName))
    // A per-line weight handling rule is about the weight of the whole line; a per-unit rule about one item.
    .filter(rule => weightMatches(rule.weightSlab, feeCode === 'fba_weight_handling' && rule.basis === 'per_order_line' && Number(weightSlab) > 0
      ? Number(weightSlab) * Math.max(1, number(row.quantity, 1)) : weightSlab))
    .filter(rule => !rule.zone || sameText(rule.zone, zone))
    .filter(rule => unitPrice >= rule.priceMin && unitPrice <= rule.priceMax)
    .filter(rule => dateInRange(orderDate, rule.start_date, rule.end_date))
    .sort((a, b) => compareSpecificity(a, b, row))[0] || null;
}

export function calculateAmazonExpectedFee(rule, row) {
  if (!rule) return null;
  const normalized = normalizedRule(rule);
  const quantity = Math.max(1, number(row.quantity, 1));
  const saleAmount = number(row.sale_amount);
  let base = 0;

  if (normalized.basis === 'percent_of_sale') base = saleAmount * normalized.rate;
  else if (normalized.basis === 'per_order_line') base = normalized.rate;
  else base = quantity * normalized.rate; // per_unit is the default

  const tax = base * normalized.taxRate;
  return {
    ruleId: normalized.id ?? null,
    basis: normalized.basis,
    expectedBase: Number(base.toFixed(2)),
    expectedTax: Number(tax.toFixed(2)),
    expectedTotal: Number((base + tax).toFixed(2)),
  };
}

// The refund fee is per returned unit and depends on that unit's price, which the refund's own month
// may not carry: fall back to the order line's invoice price.
function refundedUnits(row) {
  const quantity = Math.max(1, number(row.quantity, 1));
  const unit = number(row.sale_amount) > 0 ? number(row.sale_amount) / quantity : number(row.order_unit_price);
  if (!(unit > 0)) return null;
  const units = Math.min(quantity, Math.max(1, Math.round(Math.abs(number(row.refund_amount)) / unit)));
  // shortcut: shipping the buyer paid is known only when it is in the same settlement month (most of it is discounted to nil),
  // so a later refund is banded on the item price alone.
  const shipping = number(row.shipping_amount) + number(row.shipping_tax_amount) + number(row.shipping_discount_amount) + number(row.shipping_tax_discount_amount);
  return {
    ...row, sale_amount: unit * units, quantity: units,
    shipping_amount: Math.max(0, shipping) * units / quantity, shipping_tax_amount: 0, shipping_discount_amount: 0, shipping_tax_discount_amount: 0,
  };
}

const SHIPPING_FEE_CODES = new Set(['fba_weight_handling', 'fba_pick_pack', 'technology_fee']);

// A waiver only ever lowers the expected fee. Weight handling waivers are a share of the standard rate.
function applyWaiver(expected, feeCode, row, waivers) {
  if (feeCode !== 'commission' && !(feeCode === 'fba_weight_handling' && expected)) return { expected };
  const quantity = Math.max(1, number(row.quantity, 1));
  const waiver = bestWaiver(waivers, {
    feeCode,
    feeCategory: row.fee_category,
    unitPrice: Number((number(row.sale_amount) / quantity).toFixed(2)),
    orderDate: row.order_date || row.first_posted,
  });
  if (!waiver) return { expected };
  const rate = Number(waiver.rate);
  const base = feeCode === 'commission' ? number(row.sale_amount) * rate : expected.expectedBase * rate;
  const taxRate = feeCode === 'commission' ? 0.18 : (expected.expectedBase ? expected.expectedTax / expected.expectedBase : 0);
  const tax = base * taxRate;
  const total = Number((base + tax).toFixed(2));
  if (expected && total >= expected.expectedTotal) return { expected };
  return {
    expected: { ruleId: expected?.ruleId ?? null, basis: 'waiver', expectedBase: Number(base.toFixed(2)), expectedTax: Number(tax.toFixed(2)), expectedTotal: total },
    waiver: { rate, start_date: waiver.start_date, end_date: waiver.end_date },
  };
}

// A weight handling charge worth raising with Amazon: more than the card rate after the waiver for that
// order date, so `claim` (GST included) is the variance. The reason says when the amount is a heavier slab's.
function weightDispute(row, rules, waivers, { status, actualBase, variance }) {
  if (status !== 'overcharged') return null;
  const weight = number(row.weight_slab) * Math.max(1, number(row.quantity, 1));
  // Amazon's charge may carry any waiver share, so all of them are tried when naming the slab it billed.
  const shares = [1, ...waivers.filter(w => w.fee_code === 'fba_weight_handling').map(w => number(w.rate))];
  // shortcut: heavier slabs up to 2 kg; add more when the catalogue gets heavier items.
  const heavier = [1, 2].filter(kg => kg > weight).some(kg => {
    const rule = matchAmazonRateRule(rules, { ...row, weight_slab: String(kg), quantity: 1 }, 'fba_weight_handling');
    return rule && shares.some(share => Math.abs(number(rule.rate) * share - actualBase) < 0.015);
  });
  return { reason: heavier ? 'Billed at a heavier weight slab' : 'Charged above the card rate', claim: variance };
}

export function buildAmazonFeeComparison(row, rules, waivers = []) {
  const fees = {};
  for (const fee of AMAZON_FEE_CATALOG) {
    const actualBase = Math.max(0, -number(row[`${fee.code}_base`]));
    const actualTax = Math.max(0, -number(row[`${fee.code}_tax`]));
    const credits = Math.max(0, number(row[`${fee.code}_credit`]));
    const actualTotal = Number((actualBase + actualTax - credits).toFixed(2));
    const isRefundFee = fee.code === 'refund_fee';
    // A row containing a customer refund or fulfilment-fee refund may represent
    // only part of a multi-unit order. Do not compare its net fee to a full-sale
    // rate rule: it needs return quantity / credit verification instead.
    // Shipping fees are the exception: on a customer return with no fee credit Amazon keeps the whole charge.
    const isKeptShipping = SHIPPING_FEE_CODES.has(fee.code) && Boolean(row.has_refund) && !row.has_fee_refund && actualTotal > 0;
    const isReturnLifecycle = !isRefundFee && !isKeptShipping && Boolean(row.has_refund || row.has_fee_refund);
    // Amazon charges weight handling per shipment and splits it over the lines of a multi-item order.
    const isShared = fee.code === 'fba_weight_handling' && number(row.order_lines) > 1;
    // An exchange order has no sale value, is still shipped at the full rate and gets no waiver.
    const isSale = row.sale_amount > 0 || (row.is_exchange && fee.code === 'fba_weight_handling');
    const knownProgram = !['MIXED', 'UNKNOWN'].includes(String(row.program || '').toUpperCase());

    let rule = null;
    let priced = row;
    if (isRefundFee) {
      priced = row.has_refund && actualTotal > 0 ? refundedUnits(row) : null;
      rule = priced ? matchAmazonRateRule(rules, priced, fee.code) : null;
    } else if (isSale && !isReturnLifecycle && !isShared && knownProgram) {
      rule = matchAmazonRateRule(rules, row, fee.code);
    }
    let expected = calculateAmazonExpectedFee(rule, priced || row);
    let waiver;
    if (!isRefundFee && !row.is_exchange && !isReturnLifecycle && !isShared && knownProgram && row.sale_amount > 0) {
      ({ expected, waiver } = applyWaiver(expected, fee.code, row, waivers));
    }
    const variance = expected ? Number((actualTotal - expected.expectedTotal).toFixed(2)) : null;
    let status;
    if (isReturnLifecycle) status = 'return_review';
    else if (isShared && actualTotal > 0) status = 'shared_shipment';
    else if (expected) status = Math.abs(variance) <= 0.01 ? 'matched' : variance > 0 ? 'overcharged' : 'undercharged';
    else status = actualTotal > 0 ? 'not_configured' : 'not_applicable';
    fees[fee.code] = {
      code: fee.code,
      label: fee.label,
      actualBase,
      actualTax,
      credits,
      actualTotal,
      ruleId: expected?.ruleId ?? null,
      waiver: waiver ?? null,
      expectedBase: expected?.expectedBase ?? null,
      expectedTax: expected?.expectedTax ?? null,
      expectedTotal: expected?.expectedTotal ?? null,
      variance,
      status,
    };
    if (fee.code === 'fba_weight_handling') {
      const dispute = weightDispute(row, rules, waivers, { status, actualBase, variance });
      if (dispute) fees[fee.code].dispute = dispute;
    }
  }
  return fees;
}

const rounded = totals => Object.fromEntries(Object.entries(totals).map(([key, value]) =>
  [key, typeof value === 'number' ? Number(value.toFixed(2)) : value]));

/**
 * Totals of the compared lines. Per fee, a line is eligible when Amazon charged the fee or a rate expects it, and checked when a rate
 * priced it, so checked is always part of eligible. The rest is a charge on a return, a share of a multi-item shipment, or a charge
 * that needs a rate. Expected, `comparedTotal` and variance are all of the checked lines; `actualTotal` is of every line.
 */
export function summarizeAmazonFees(comparedRows) {
  const summary = {
    orderLines: comparedRows.length, saleLines: 0, refundLines: 0, grossSales: 0, refundValue: 0, netSettlement: 0,
    actualFees: 0, comparedFees: 0, expectedFees: 0, potentialOvercharge: 0, configuredComparisons: 0,
    returnReviewCharges: 0, sharedShipmentCharges: 0, unconfiguredCharges: 0,
    fbaLines: 0, flexLines: 0, mixedLines: 0, unknownProgramLines: 0,
  };
  const buckets = Object.fromEntries(AMAZON_FEE_CATALOG.map(fee => [fee.code, {
    code: fee.code, label: fee.label, actualBase: 0, actualTax: 0, credits: 0, actualTotal: 0, comparedTotal: 0, expectedTotal: 0,
    variance: 0, eligibleLines: 0, configuredLines: 0, returnReviewLines: 0, sharedShipmentLines: 0, unconfiguredLines: 0,
  }]));
  const programLines = { FBA: 'fbaLines', FLEX: 'flexLines', MIXED: 'mixedLines' };

  for (const row of comparedRows) {
    const saleAmount = Number(row.sale_amount || 0);
    summary.grossSales += saleAmount;
    summary.refundValue += Math.abs(Number(row.refund_amount || 0));
    summary.netSettlement += Number(row.net_settlement || 0);
    if (saleAmount > 0) summary.saleLines += 1;
    if (row.has_refund) summary.refundLines += 1;
    summary[programLines[String(row.program || '').toUpperCase()] || 'unknownProgramLines'] += 1;

    for (const fee of Object.values(row.fees)) {
      const bucket = buckets[fee.code];
      for (const key of ['actualBase', 'actualTax', 'credits', 'actualTotal']) bucket[key] += fee[key];
      summary.actualFees += fee.actualTotal;
      if (fee.expectedTotal != null) {
        bucket.eligibleLines += 1;
        bucket.configuredLines += 1;
        bucket.comparedTotal += fee.actualTotal;
        bucket.expectedTotal += fee.expectedTotal;
        bucket.variance += fee.variance;
        summary.comparedFees += fee.actualTotal;
        summary.expectedFees += fee.expectedTotal;
        summary.configuredComparisons += 1;
        if (fee.variance > 0) summary.potentialOvercharge += fee.variance;
      } else if (fee.actualTotal > 0) {
        bucket.eligibleLines += 1;
        const reason = { return_review: 'returnReview', shared_shipment: 'sharedShipment' }[fee.status] || 'unconfigured';
        bucket[`${reason}Lines`] += 1;
        summary[`${reason}Charges`] += 1;
      }
    }
  }
  return { summary: rounded(summary), feeBreakdown: Object.values(buckets).map(rounded) };
}
