// Mirrors the server's rule (backend/routes/rateCard.js, replacesSql): a later row
// replaces an earlier one only when both price the same orders and it runs at least as long.
// Dates are the API's YYYY-MM-DD strings.

const text = value => String(value ?? '').trim();
const num = (value, blank) => (value == null || value === '' ? blank : Number(value));
const brand = row => text(row.brand_name).toLowerCase();
const fulfilment = row => (text(row.fulfilment_type) || 'ALL').toUpperCase();

const SCOPE = {
  commission: brand,
  franchise_fee: brand,
  fixed_fee: fulfilment,
  collection_fee: fulfilment,
  pick_pack: row => `${fulfilment(row)}|${num(row.weight_min, 0)}|${num(row.weight_max, 999999)}`,
  reverse_shipping: row => String(row.weight_slab ?? '').toLowerCase().replace(/ /g, '').replace(/kg/g, '').replace(/–/g, '-'),
};

// Price bands that only touch (0-500 and 500-1000) do not overlap.
function samePrices(scope, a, b) {
  const [aMin, bMin] = [num(a.price_min, 0), num(b.price_min, 0)];
  return scope(a) === scope(b)
    && (aMin === bMin || (aMin < num(b.price_max, 999999) && bMin < num(a.price_max, 999999)));
}

// A later pick & pack row with no weight band prices every weight.
const replaces = (type, next, row) => samePrices(SCOPE[type], row, next)
  || (type === 'pick_pack' && num(next.weight_min, 0) === 0 && num(next.weight_max, 999999) >= 999999
    && samePrices(fulfilment, row, next));

/** Map of replaced row → the date its replacement starts, for one category's rows that are running today. */
export function replacedRows(type, rows) {
  const replaced = new Map();
  for (const row of rows) {
    const later = rows.filter(next => next.start_date && next.start_date > (row.start_date || '')
      && (!row.end_date || row.end_date >= next.start_date)
      && (!next.end_date || (row.end_date && next.end_date >= row.end_date))
      && replaces(type, next, row));
    if (later.length) replaced.set(row, later.map(next => next.start_date).sort()[0]);
  }
  return replaced;
}
