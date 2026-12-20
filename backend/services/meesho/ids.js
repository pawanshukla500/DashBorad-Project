// Identifier handling. An id is TEXT end to end: an Excel number is accepted only while it is an exactly
// representable integer, and a suborder is never repaired, rounded or joined through a float.

// Indexed / unique-key text is capped so one hostile cell can never exceed PostgreSQL's btree row limit and abort an import.
export const MAX_SUBORDER_LENGTH = 40;
export const MAX_ID_LENGTH = 100;

export const isBlank = v => v === null || v === undefined || (typeof v === 'string' && v.trim() === '');

/** Text of a number cell without exponent (an exact integer expands through BigInt). */
export function plainNumberText(n) {
  const s = String(n);
  return /e/i.test(s) && Number.isInteger(n) ? BigInt(n).toString() : s;
}

/** Trimmed text of any cell, or null when blank. Numbers keep their plain text, booleans their word. */
export function textOf(cell) {
  if (isBlank(cell)) return null;
  if (typeof cell === 'string') return cell.trim();
  if (typeof cell === 'number') return Number.isFinite(cell) ? plainNumberText(cell) : null;
  return String(cell);
}

/**
 * @returns {{ value: string|null, cellType: 'blank'|'string'|'number'|'other', ok: boolean, reason?: string }}
 *   blank is ok with a null value (callers decide whether the id is required);
 *   a number that is not a safe integer (> 2^53, fractional, NaN) is not ok: reason 'unsafe_numeric_id';
 *   text longer than MAX_ID_LENGTH is not ok: reason 'too_long' (callers append the field: 'too_long:<field>').
 */
export function normalizeId(cell) {
  if (isBlank(cell)) return { value: null, cellType: 'blank', ok: true };
  if (typeof cell === 'string') {
    const value = cell.trim();
    return value.length > MAX_ID_LENGTH
      ? { value: null, cellType: 'string', ok: false, reason: 'too_long' }
      : { value, cellType: 'string', ok: true };
  }
  if (typeof cell === 'number') {
    return Number.isSafeInteger(cell)
      ? { value: String(cell), cellType: 'number', ok: true }
      : { value: null, cellType: 'number', ok: false, reason: 'unsafe_numeric_id' };
  }
  return { value: null, cellType: 'other', ok: false, reason: 'invalid_id_type' };
}

const SUBORDER = /^\d+_\d+$/;

/** Suborder numbers are '<digits>_<n>' text. reason: 'missing_suborder' | 'unsafe_numeric_id' | 'invalid_suborder' | 'too_long:suborder_no'. */
export function normalizeSuborder(cell) {
  const id = normalizeId(cell);
  if (id.cellType === 'blank') return { ...id, ok: false, reason: 'missing_suborder' };
  if (!id.ok) return id.reason === 'too_long' ? { ...id, reason: 'too_long:suborder_no' } : id;
  if (id.value.length > MAX_SUBORDER_LENGTH) return { ...id, value: null, ok: false, reason: 'too_long:suborder_no' };
  if (!SUBORDER.test(id.value)) return { ...id, ok: false, reason: 'invalid_suborder' };
  return id;
}

/** The parent order id: the digits before '_'. Grouping only, never a join key. */
export const parentOrderId = suborder => suborder.slice(0, suborder.indexOf('_'));
