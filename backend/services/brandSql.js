// The one brand identity used by every brand breakdown, filter list and
// brand filter. The same brand arrives stored under different casing and
// stray whitespace (HERE&NOW vs Here&Now, DIVASTRI vs Divastri), so
// grouping by the raw orders.brand_name split one brand into two lines.
// This mirrors services/categorySql.js: canonicalise at read time and
// never rewrite the stored spelling.
//
//  - brandKeySql(alias) groups and compares: UPPER(REGEXP_REPLACE(...))
//    of the trimmed brand, with blank brands in the 'Unknown' bucket.
//  - brandRawSql(alias) is the trimmed stored spelling, the display
//    candidate. A breakdown displays brandDisplaySql(...) over its
//    per-spelling rows: the most frequent spelling wins, ties broken by
//    spelling, so the label is the data's own spelling, never guessed.
//  - brandKey(value) is the JavaScript mirror of brandKeySql for filter
//    parameters (one ASCII brand alphabet; JS \s also matches a few
//    Unicode spaces PostgreSQL's \s does not, which only widens the
//    match to spellings that cannot exist in the stored data).

export function brandKey(value) {
  return String(value ?? '').trim().replace(/\s+/g, ' ').toUpperCase();
}

export function brandRawSql(alias = 'o') {
  return `COALESCE(NULLIF(BTRIM(${alias}.brand_name), ''), 'Unknown')`;
}

export function brandKeySql(alias = 'o') {
  return `UPPER(REGEXP_REPLACE(BTRIM(${brandRawSql(alias)}), '\\s+', ' ', 'g'))`;
}

export function brandDisplaySql(rawExpr, countExpr) {
  // COLLATE "C" makes the spelling tie-break byte-ordered, so the same
  // data displays the same spelling on every database collation.
  return `(ARRAY_AGG(${rawExpr} ORDER BY ${countExpr} DESC, ${rawExpr} COLLATE "C"))[1]`;
}
