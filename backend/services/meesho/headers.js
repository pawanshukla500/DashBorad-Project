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

/**
 * Finds the header row among the first `scan` rows (an exact match wins; otherwise the closest row is reported
 * so the error names the real columns). @returns {{ index: number } & ReturnType<typeof matchHeaders>}
 */
export function findHeaderRow(rows, expected, scan = 5) {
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
