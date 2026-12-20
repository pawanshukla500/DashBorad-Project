// Header validation. Columns are matched by POSITION (the payment sheet repeats header names), and the
// text is compared after normalizeHeader so the known spelling variants of Meesho's own exports match.

export function normalizeHeader(s) {
  return String(s ?? '').slice(0, 200) // a heading is short; bounds the whitespace regexes
    .normalize('NFKC') // NBSP -> space
    .replace(/[\u200b\ufeff]/g, '')
    .toLowerCase()
    .replace(/commision/g, 'commission')
    .replace(/\./g, '') // "Incl." == "Incl"
    .replace(/\binc\b/g, 'incl') // "(inc Gst)" == "(Incl. GST)"
    .replace(/\s*([()])\s*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 0 -> 'A', 25 -> 'Z', 26 -> 'AA' (the Excel column letter). */
export function columnLetter(i) {
  let n = i + 1;
  let out = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    out = String.fromCharCode(65 + r) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

const blankCell = v => v === null || v === undefined || String(v).trim() === '';

/** @returns {{ ok: boolean, mismatches: {column: string, expected: string, found: string|null}[], extra: string[] }} */
export function matchHeaders(row, expected) {
  const cells = Array.isArray(row) ? row : [];
  const mismatches = [];
  expected.forEach((want, i) => {
    if (normalizeHeader(cells[i]) !== normalizeHeader(want)) {
      mismatches.push({ column: columnLetter(i), expected: want, found: blankCell(cells[i]) ? null : String(cells[i]).trim() });
    }
  });
  const extra = cells.slice(expected.length).filter(c => !blankCell(c)).map(c => String(c).trim());
  return { ok: mismatches.length === 0, mismatches, extra };
}

export const HEADER_SCAN_ROWS = 20;

const namesOf = (canonical, aliases) => [canonical, ...(aliases?.[canonical] ?? [])];

/** True when `cell` is the canonical heading or one of its aliases. */
export function headerMatches(cell, canonical, aliases) {
  const got = normalizeHeader(cell);
  return namesOf(canonical, aliases).some(name => normalizeHeader(name) === got);
}

/**
 * Maps each canonical heading to the first column whose text is that heading or an alias.
 * Extra columns are ignored. @returns {{ indexByHeader: Record<string, number>, missing: string[], extra: string[] }}
 */
export function mapNamedHeaders(row, canonical, aliases = {}) {
  const cells = Array.isArray(row) ? row : [];
  const indexByHeader = {};
  const used = new Set();
  for (const header of canonical) {
    const idx = cells.findIndex((cell, i) => !used.has(i) && headerMatches(cell, header, aliases));
    if (idx >= 0) {
      indexByHeader[header] = idx;
      used.add(idx);
    }
  }
  const missing = canonical.filter(header => indexByHeader[header] === undefined);
  const extra = cells.filter((cell, i) => !used.has(i) && !blankCell(cell)).map(cell => String(cell).trim());
  return { indexByHeader, missing, extra };
}

/**
 * Finds a header row by column name (order does not matter) among the first `scan` rows, then rewrites the
 * sheet so every data row is in canonical column order. Physical row indexes stay the same.
 * @returns {{ ok: boolean, index: number, rows: unknown[][], missing: string[], extra: string[] }}
 */
export function alignNamedHeaders(rows, canonical, aliases = {}, { scan = HEADER_SCAN_ROWS, required = canonical } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  let best = { ok: false, index: 0, rows: list, missing: [...required], extra: [], score: -1 };
  for (let i = 0; i < Math.min(scan, list.length); i++) {
    const mapped = mapNamedHeaders(list[i], canonical, aliases);
    const missingRequired = required.filter(header => mapped.indexByHeader[header] === undefined);
    const score = required.length - missingRequired.length;
    if (missingRequired.length === 0) {
      const headerCells = Array.isArray(list[i]) ? list[i] : [];
      const used = new Set(Object.values(mapped.indexByHeader));
      const extraIdx = headerCells.map((_, col) => col).filter(col => !used.has(col) && !blankCell(headerCells[col]));
      const rewritten = list.map((row, rowIndex) => {
        if (rowIndex < i) return row;
        const source = Array.isArray(row) ? row : [];
        const canonicalCells = rowIndex === i
          ? [...canonical]
          : canonical.map(header => {
            const col = mapped.indexByHeader[header];
            return col === undefined ? null : (source[col] ?? null);
          });
        return [...canonicalCells, ...extraIdx.map(col => source[col] ?? null)];
      });
      return { ok: true, index: i, rows: rewritten, missing: mapped.missing, extra: mapped.extra };
    }
    if (score > best.score) best = { ok: false, index: i, rows: list, missing: missingRequired, extra: mapped.extra, score };
  }
  return best;
}

/** True when any of the first `scan` rows contains every required heading (or an alias). */
export function sheetHasNamedHeaders(rows, required, aliases = {}, scan = HEADER_SCAN_ROWS) {
  return alignNamedHeaders(rows, required, aliases, { scan, required }).ok;
}

/**
 * Finds the header row among the first `scan` rows (an exact match wins; otherwise the closest row is reported
 * so the error names the real columns). @returns {{ index: number } & ReturnType<typeof matchHeaders>}
 */
export function findHeaderRow(rows, expected, scan = HEADER_SCAN_ROWS) {
  let best = null;
  for (let i = 0; i < Math.min(scan, rows.length); i++) {
    const m = matchHeaders(rows[i], expected);
    if (m.ok) return { index: i, ...m };
    if (!best || m.mismatches.length < best.mismatches.length) best = { index: i, ...m };
  }
  return best ?? { index: 0, ...matchHeaders([], expected) };
}

/** Actionable blocking message for a header mismatch. */
export function headerError(label, match, firstRow = 1) {
  const shown = match.mismatches.slice(0, 8)
    .map(m => `column ${m.column} should be "${m.expected}" but is ${m.found === null ? 'empty' : `"${m.found}"`}`)
    .join('; ');
  const more = match.mismatches.length > 8 ? `; and ${match.mismatches.length - 8} more` : '';
  return `${label}: this is not the expected export (${match.mismatches.length} column heading(s) differ, header row ${match.index + firstRow}): ${shown}${more}. Upload the file exactly as downloaded from the Meesho portal.`;
}
