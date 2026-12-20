// Recognize a Meesho order, return or payment workbook from sheet names and header text.
import { sheetHasNamedHeaders } from './headers.js';
import { ORDER_HEADER_ALIASES, ORDER_REQUIRED_HEADERS } from './orderParser.js';
import { RETURN_HEADER_ALIASES, RETURN_REQUIRED_HEADERS } from './returnParser.js';

const sheetKey = name => String(name ?? '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();

const PAYMENT_REQUIRED = ['Sub Order No', 'Transaction ID', 'Final Settlement Amount'];
const PAYMENT_ALIASES = {
  'Sub Order No': ['Suborder Number', 'Sub Order Number'],
  'Transaction ID': ['Transaction Id'],
  'Final Settlement Amount': ['Settlement Amount'],
};

function sheetsOf(input) {
  if (!input || typeof input !== 'object') return [];
  if (Array.isArray(input)) return [['Sheet1', input]];
  return Object.entries(input);
}

/**
 * @param {Record<string, unknown[][]>|unknown[][]} sheetsByName
 * @returns {'orders'|'returns'|'payment'|null}
 */
export function detectMeeshoKind(sheetsByName) {
  const sheets = sheetsOf(sheetsByName);
  if (!sheets.length) return null;
  const keys = sheets.map(([name]) => sheetKey(name));
  if (keys.includes('order payments') || sheets.some(([, rows]) => sheetHasNamedHeaders(rows, PAYMENT_REQUIRED, PAYMENT_ALIASES))) {
    return 'payment';
  }
  if (sheets.some(([, rows]) => sheetHasNamedHeaders(rows, ORDER_REQUIRED_HEADERS, ORDER_HEADER_ALIASES))) return 'orders';
  if (sheets.some(([, rows]) => sheetHasNamedHeaders(rows, RETURN_REQUIRED_HEADERS, RETURN_HEADER_ALIASES))) return 'returns';
  return null;
}
