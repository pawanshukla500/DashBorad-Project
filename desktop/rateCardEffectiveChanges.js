/**
 * Judges a rate change by the fee it charges, not by the row it sits in.
 *
 * A band that is split, merged or re-keyed appears as REMOVED + ADDED rows, so a
 * row-to-row check never sees the change: the 9 Dec Sangria kurta commission fell
 * from 10% to 0% this way and was not flagged. Here every group of changed bands
 * (one brand's commission, one fulfilment's fixed or collection fee, one fulfilment's
 * pick & pack band, one weight slab's reverse shipping) is compared at each price point
 * where the old and new bands both apply. Unchanged bands never need comparing: a point
 * covered by an unchanged band cannot also be covered by a different new band.
 *
 * Groups use canonical values: the category through `canonicalCategory`, the fulfilment
 * and brand as the planner writes them, and the weight band from its numeric bounds. The
 * same band written two ways is therefore one group.
 *
 * Mirrored byte-for-byte in desktop/rateCardEffectiveChanges.js (drift test in
 * backend/tests/rateCardEffectiveChanges.test.js).
 */
const num = value => {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/** Seller Hub writes "no upper bound" as ₹999999 in some rows and ₹10000000 in others: one band, one identity. */
export const OPEN_ENDED_CEILING = 10000000;
export function canonicalPriceCeiling(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && (parsed === 999999 || parsed >= OPEN_ENDED_CEILING) ? OPEN_ENDED_CEILING : value;
}

/** A weight band from its numeric bounds when the row has them, otherwise its slab text with the spacing removed. */
export function weightBandKey(row) {
  const lo = num(row.weight_min), hi = num(row.weight_max);
  return lo !== null && hi !== null ? `${lo.toFixed(3)}-${hi.toFixed(3)}` : String(row.weight_slab ?? '').replace(/\s+/g, '').toLowerCase();
}

const fulfilmentKey = value => String(value || 'ALL').toUpperCase().replace(/[ -]/g, '_');
const brandKey = value => {
  const text = String(value ?? '').trim().toLowerCase();
  return ['general', 'all brands'].includes(text) ? '' : text;
};
const identity = value => value;

const GROUP_KEY = {
  rc_commission: (row, category) => `${category(row.category)}|${brandKey(row.brand_name)}`,
  rc_fixed_fee: (row, category) => `${category(row.category)}|${fulfilmentKey(row.fulfilment_type)}`,
  rc_collection_fee: (row, category) => `${category(row.category)}|${fulfilmentKey(row.fulfilment_type)}`,
  rc_pick_pack: (row, category) => `${category(row.category)}|${fulfilmentKey(row.fulfilment_type)}|${weightBandKey(row)}`,
  rc_reverse_shipping: (row, category) => `${category(row.category)}|${weightBandKey(row)}`
};

const FIELDS = {
  rc_commission: ['rate'],
  rc_fixed_fee: ['rate'],
  rc_collection_fee: ['prepaid', 'postpaid'],
  rc_pick_pack: ['rate', 'local_fee', 'zonal_fee', 'national_fee', 'local_additional_fee', 'zonal_additional_fee', 'national_additional_fee'],
  rc_reverse_shipping: ['local_fee', 'zonal_fee', 'national_fee', 'local_additional_fee', 'zonal_additional_fee', 'national_additional_fee']
};

const ABSOLUTE_RUPEES = { rc_fixed_fee: 20, rc_pick_pack: 10, rc_reverse_shipping: 25 };
/** A collection fee changing basis (percent to flat or back) is judged in rupees on this order value. */
const REFERENCE_ORDER = 1000;
const BASIS_CHANGE_RUPEES = 15;
const feeAt = (value, basis) => (basis === 'pct' ? value * REFERENCE_ORDER : value);

function breaches(table, field, oldRow, newRow, o, n) {
  const delta = Math.abs(n - o);
  if (table === 'rc_commission') return delta >= 0.05 || (o > 0 && delta / o >= 0.5);
  if (table === 'rc_collection_fee') {
    const type = newRow[`${field}_type`] ?? oldRow[`${field}_type`];
    return delta >= (type === 'pct' ? 0.02 : 15);
  }
  if (table === 'rc_fixed_fee' || table === 'rc_pick_pack') {
    return delta >= ABSOLUTE_RUPEES[table] || (o > 0 && delta / o >= 0.5);
  }
  return delta >= ABSOLUTE_RUPEES[table];
}

const ceiling = row => num(canonicalPriceCeiling(row.price_max));
const band = row => ({ lo: num(row.price_min), hi: ceiling(row) });
const covering = (rows, point) => rows.find(row => {
  const { lo, hi } = band(row);
  return lo !== null && hi !== null && point >= lo && point <= hi;
});

function evaluateGroup(table, members) {
  const oldRows = members.map(d => d.oldRow).filter(Boolean);
  const newRows = members.map(d => d.newRow).filter(Boolean);
  const edges = new Set([0]);
  for (const row of [...oldRows, ...newRows]) {
    for (const value of [num(row.price_min), ceiling(row)]) if (value !== null) edges.add(value);
  }
  const sorted = [...edges].sort((a, b) => a - b);
  const points = sorted.flatMap((value, index) => (index + 1 < sorted.length ? [value, (value + sorted[index + 1]) / 2] : [value]));
  let worst = null;
  for (const point of points) {
    const oldRow = covering(oldRows, point), newRow = covering(newRows, point);
    if (!oldRow || !newRow) continue;
    for (const field of FIELDS[table]) {
      const o = num(oldRow[field]), n = num(newRow[field]);
      if (o === null || n === null) continue;
      const oldBasis = oldRow[`${field}_type`], newBasis = newRow[`${field}_type`];
      if (table === 'rc_collection_fee' && oldBasis && newBasis && oldBasis !== newBasis) {
        // The number can barely move while the fee moves a lot: 3% and ₹0.03 are ₹30 and ₹0.03 on a ₹1,000 order.
        const delta = Math.abs(feeAt(n, newBasis) - feeAt(o, oldBasis));
        if (delta >= BASIS_CHANGE_RUPEES && (!worst || delta > worst.delta)) worst = { field, at: point, old: o, new: n, delta, oldRow, newRow, basisChange: true };
        continue;
      }
      if (!breaches(table, field, oldRow, newRow, o, n)) continue;
      const delta = Math.abs(n - o);
      if (!worst || delta > worst.delta) worst = { field, at: point, old: o, new: n, delta, oldRow, newRow };
    }
  }
  return worst;
}

const rupees = value => `₹${Math.round(value)}`;
const percent = value => `${(value * 100).toFixed(2)}%`;

function explain(table, members, worst) {
  const first = members.map(diff => diff.newRow).find(Boolean) || members[0].oldRow;
  if (table === 'rc_commission') {
    return `${first.category} commission${first.brand_name ? ` for ${first.brand_name}` : ''} changed by ${(worst.delta * 100).toFixed(2)} pp at ${rupees(worst.at)}: ${percent(worst.old)} → ${percent(worst.new)}.`;
  }
  if (table === 'rc_reverse_shipping') {
    return `${first.category} reverse shipping ${first.weight_slab} changed by ${rupees(worst.delta)} on ${worst.field.replace(/_/g, ' ')} at ${rupees(worst.at)}: ${rupees(worst.old)} → ${rupees(worst.new)}.`;
  }
  const fulfilment = first.fulfilment_type ? ` (${first.fulfilment_type})` : '';
  if (table === 'rc_collection_fee') {
    const oldBasis = worst.oldRow[`${worst.field}_type`], newBasis = worst.newRow[`${worst.field}_type`];
    if (worst.basisChange) {
      const shown = (value, basis) => (basis === 'pct' ? percent(value) : `₹${value.toFixed(2)}`);
      return `${first.category}${fulfilment} collection fee ${worst.field} changed from ${shown(worst.old, oldBasis)} to ${shown(worst.new, newBasis)} (₹${feeAt(worst.old, oldBasis).toFixed(2)} → ₹${feeAt(worst.new, newBasis).toFixed(2)} on a ₹1,000 order).`;
    }
    const type = newBasis ?? oldBasis;
    const show = value => (type === 'pct' ? percent(value) : rupees(value));
    return `${first.category}${fulfilment} collection fee ${worst.field} changed from ${show(worst.old)} to ${show(worst.new)}.`;
  }
  return `${first.category}${fulfilment} ${table === 'rc_pick_pack' ? 'pick & pack' : 'fixed closing fee'} ${worst.field} changed by ${rupees(worst.delta)} at ${rupees(worst.at)}: ${rupees(worst.old)} → ${rupees(worst.new)}.`;
}

/**
 * Flags every diff in a group whose fee changes at any shared price point beyond the
 * threshold. Mutates the diffs (anomaly, anomalyReason, anomalyGroup) and returns one
 * summary per flagged group, so an alert names a change once, not once per band.
 * `canonicalCategory` maps a stored or scraped category to the planner's category, so
 * a legacy spelling ("saree") and its canonical form ("sari") are one group.
 */
export function flagEffectiveChanges(diffs = [], { canonicalCategory = identity } = {}) {
  const groups = new Map();
  for (const diff of diffs) {
    if (!FIELDS[diff.table] || !GROUP_KEY[diff.table]) continue;
    const row = diff.newRow || diff.oldRow;
    if (!row) continue;
    const key = `${diff.table}#${GROUP_KEY[diff.table](row, canonicalCategory)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(diff);
  }
  const summaries = [];
  for (const [key, members] of groups) {
    const table = members[0].table;
    const worst = evaluateGroup(table, members);
    if (!worst) continue;
    const reason = explain(table, members, worst);
    for (const diff of members) Object.assign(diff, { anomaly: true, anomalyReason: reason, anomalyGroup: key });
    summaries.push({ group: key, table, rows: members.length, reason });
  }
  return summaries;
}
