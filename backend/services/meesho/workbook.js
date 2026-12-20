// Pick every relevant sheet of an orders / returns workbook: skip empty and summary sheets, keep physical rows.
import { alignNamedHeaders, sheetHasNamedHeaders } from './headers.js';
import { scanSheet, singleSheetResult, workbookResult, isSheetMap } from './common.js';

const SKIP_NAME = /^(summary|disclaimer|notes?|cover|index|readme)$/i;

export function prepareNamedRows(rows, canonical, aliases, required) {
  const aligned = alignNamedHeaders(rows, canonical, aliases, { required });
  return aligned.ok ? aligned : { ...aligned, rows };
}

export function parseNamedSheet({ sheet, label, headers, aliases, required, rows, firstRow, build, omit }) {
  const prepared = prepareNamedRows(rows, headers, aliases, required);
  return scanSheet({
    sheet, label, headers, rows: prepared.ok ? prepared.rows : rows, firstRow, build, omit,
  });
}

/**
 * @param {unknown[][]|Record<string, unknown[][]>} input rows of one sheet, or every sheet of a workbook
 */
export function parseNamedWorkbook({
  dataset, defaultSheet, label, headers, aliases, required, periodField, build, omit, input, firstRow = 1,
}) {
  if (!isSheetMap(input)) {
    const sheet = parseNamedSheet({
      sheet: defaultSheet, label, headers, aliases, required, rows: input, firstRow, build, omit,
    });
    return singleSheetResult(dataset, defaultSheet, sheet, periodField);
  }

  const names = Object.keys(input);
  const sheets = {};
  const blocking = [];
  const used = [];
  for (const name of names) {
    const rows = input[name];
    const empty = !Array.isArray(rows) || rows.every(r => !Array.isArray(r) || r.every(c => c === null || c === undefined || String(c).trim() === ''));
    if (empty || SKIP_NAME.test(String(name).trim()) || !sheetHasNamedHeaders(rows, required, aliases)) {
      sheets[name] = {
        status: empty ? 'empty' : 'unknown', headerRow: null, dataRows: 0, rows: [], rejects: [],
        warnings: empty ? [] : [{ code: 'skipped_sheet', message: `The sheet "${name}" is not a ${dataset} data sheet and was skipped.`, count: 1, rows: [], values: [] }],
        skipped: { blank: 0, legend: 0, sentinel: 0 },
      };
      continue;
    }
    const { blocking: problem, ...sheet } = parseNamedSheet({
      sheet: name, label: `${label}, sheet "${name}"`, headers, aliases, required, rows, firstRow, build, omit,
    });
    sheets[name] = sheet;
    used.push(name);
    if (problem) blocking.push(problem);
  }

  if (!used.length) {
    blocking.push(`${label}: this is not the expected export (no sheet has the expected columns; found: ${names.join(', ') || 'no sheets'}). Upload the file exactly as downloaded from the Meesho portal.`);
  }
  return workbookResult(dataset, sheets, periodField, blocking, { usedSheets: used, skippedSheets: names.filter(n => !used.includes(n)) });
}
