/**
 * Judges a rate change by the fee it charges, not by the row it sits in.
 *
 * A band that is split, merged or re-keyed appears as REMOVED + ADDED rows, so a
 * row-to-row check never sees the change: the 9 Dec Sangria kurta commission fell
 * from 10% to 0% this way and was not flagged. Here every group of changed bands
 * (one brand's commission, one weight slab's reverse shipping, one fulfilment's
 * fixed fee) is compared at each price point where the old and new bands both apply.
 * Unchanged bands never need comparing: a point covered by an unchanged band
 * cannot also be covered by a different new band.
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

const GROUP_KEY = {
  rc_commission: row => `${row.category}|${String(row.brand_name ?? '').trim().toLowerCase()}`,
  rc_fixed_fee: row => `${row.category}|${row.fulfilment_type ?? ''}`,
  rc_collection_fee: row => `${row.category}|${row.fulfilment_type ?? ''}`,
  rc_pick_pack: row => `${row.category}|${row.fulfilment_type ?? ''}|${num(row.weight_min)}-${num(row.weight_max)}`,
  rc_reverse_shipping: row => `${row.category}|${row.weight_slab ?? ''}`
};

const FIELDS = {
  rc_commission: ['rate'],
  rc_fixed_fee: ['rate'],
  rc_collection_fee: ['prepaid', 'postpaid'],
  rc_pick_pack: ['rate', 'local_fee', 'zonal_fee', 'national_fee'],
  rc_reverse_shipping: ['local_fee', 'zonal_fee', 'national_fee', 'local_additional_fee', 'zonal_additional_fee', 'national_additional_fee']
};

const ABSOLUTE_RUPEES = { rc_fixed_fee: 20, rc_pick_pack: 10, rc_reverse_shipping: 25 };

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

const band = row => ({ lo: num(row.price_min), hi: num(row.price_max) });
const covering = (rows, point) => rows.find(row => {
  const { lo, hi } = band(row);
  return lo !== null && hi !== null && point >= lo && point <= hi;
});

function evaluateGroup(table, members) {
  const oldRows = members.map(d => d.oldRow).filter(Boolean);
  const newRows = members.map(d => d.newRow).filter(Boolean);
  const edges = new Set([0]);
  for (const row of [...oldRows, ...newRows]) {
    for (const value of [num(row.price_min), num(row.price_max)]) if (value !== null) edges.add(value);
  }
  const sorted = [...edges].sort((a, b) => a - b);
  const points = sorted.flatMap((value, index) => (index + 1 < sorted.length ? [value, (value + sorted[index + 1]) / 2] : [value]));
  let worst = null;
  for (const point of points) {
    const oldRow = covering(oldRows, point), newRow = covering(newRows, point);
    if (!oldRow || !newRow) continue;
    for (const field of FIELDS[table]) {
      const o = num(oldRow[field]), n = num(newRow[field]);
      if (o === null || n === null || !breaches(table, field, oldRow, newRow, o, n)) continue;
      const delta = Math.abs(n - o);
      if (!worst || delta > worst.delta) worst = { field, at: point, old: o, new: n, delta, oldRow, newRow };
    }
  }
  return worst;
}

const rupees = value => `₹${Math.round(value)}`;
const percent = value => `${(value * 100).toFixed(2)}%`;

function explain(table, members, worst) {
  const first = members[0].newRow || members[0].oldRow;
  if (table === 'rc_commission') {
    return `${first.category} commission${first.brand_name ? ` for ${first.brand_name}` : ''} changed by ${(worst.delta * 100).toFixed(2)} pp at ${rupees(worst.at)}: ${percent(worst.old)} → ${percent(worst.new)}.`;
  }
  if (table === 'rc_reverse_shipping') {
    return `${first.category} reverse shipping ${first.weight_slab} changed by ${rupees(worst.delta)} on ${worst.field.replace(/_/g, ' ')} at ${rupees(worst.at)}: ${rupees(worst.old)} → ${rupees(worst.new)}.`;
  }
  const fulfilment = first.fulfilment_type ? ` (${first.fulfilment_type})` : '';
  if (table === 'rc_collection_fee') {
    const type = worst.newRow[`${worst.field}_type`] ?? worst.oldRow[`${worst.field}_type`];
    const show = value => (type === 'pct' ? percent(value) : rupees(value));
    return `${first.category}${fulfilment} collection fee ${worst.field} changed from ${show(worst.old)} to ${show(worst.new)}.`;
  }
  return `${first.category}${fulfilment} ${table === 'rc_pick_pack' ? 'pick & pack' : 'fixed closing fee'} ${worst.field} changed by ${rupees(worst.delta)} at ${rupees(worst.at)}: ${rupees(worst.old)} → ${rupees(worst.new)}.`;
}

/**
 * Flags every diff in a group whose fee changes at any shared price point beyond the
 * threshold. Mutates the diffs (anomaly, anomalyReason, anomalyGroup) and returns one
 * summary per flagged group, so an alert names a change once, not once per band.
 */
export function flagEffectiveChanges(diffs = []) {
  const groups = new Map();
  for (const diff of diffs) {
    if (!FIELDS[diff.table] || !GROUP_KEY[diff.table]) continue;
    const row = diff.newRow || diff.oldRow;
    if (!row) continue;
    const key = `${diff.table}#${GROUP_KEY[diff.table](row)}`;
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
