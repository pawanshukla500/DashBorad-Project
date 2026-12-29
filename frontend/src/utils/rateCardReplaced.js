// Mirrors the server's rule (backend/routes/rateCard.js, sameScopeSql and coversSql): a later period
// replaces an earlier row only when it prices all the same orders and runs at least as long.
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

// A later pick & pack row with no weight band prices every weight.
const sameOrders = (type, next, row) => SCOPE[type](next) === SCOPE[type](row)
  || (type === 'pick_pack' && num(next.weight_min, 0) === 0 && num(next.weight_max, 999999) >= 999999
    && fulfilment(next) === fulfilment(row));

// Together the later rows cover the row's whole price band. 999999 and above is no upper limit; a rupee
// below each floor joins 0-500 to 501-1000.
function covers(later, row) {
  const cap = value => Math.min(value, 999999);
  const bands = later
    .map(next => [cap(num(next.price_min, 0)) - 1, cap(num(next.price_max, 999999))])
    .sort((a, b) => a[0] - b[0]);
  let reach = cap(num(row.price_min, 0));
  for (const [from, to] of bands) {
    if (from > reach) break;
    reach = Math.max(reach, to);
  }
  return reach >= cap(num(row.price_max, 999999));
}

/** Map of replaced row → the date its replacement starts, for one category's rows that are running today. */
export function replacedRows(type, rows) {
  const replaced = new Map();
  for (const row of rows) {
    const later = rows.filter(next => next.start_date && next.start_date > (row.start_date || '')
      && (!row.end_date || row.end_date >= next.start_date)
      && (!next.end_date || (row.end_date && next.end_date >= row.end_date))
      && sameOrders(type, next, row));
    const day = [...new Set(later.map(next => next.start_date))].sort()
      .find(start => covers(later.filter(next => next.start_date === start), row));
    if (day) replaced.set(row, day);
  }
  return replaced;
}
