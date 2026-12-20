// Exact decimal handling for Meesho money. Amounts are canonical decimal STRINGS (plain notation, no
// exponent, at most 8 decimals, no trailing zeros, "-0" never) so nothing is ever a float; residual
// arithmetic runs in BigInt at scale 1e-8 (matches NUMERIC(20,8)).

export const SCALE = 8;
const MAX_INT_DIGITS = 12; // NUMERIC(20,8)

const PLAIN = /^([+-]?)(\d*)(?:\.(\d*))?$/;
// Comma grouping only when it is unmistakably thousands (1,234.50) or Indian lakh grouping (1,23,456.00).
const GROUPED = /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})+,\d{3})(?:\.\d*)?$/;

/**
 * @param {unknown} raw number, text, or blank
 * @returns {{ value: string|null, error?: string, rounded?: boolean }}
 *   blank/null -> { value: null }; garbage, NaN, Infinity, exponent text, > 12 integer digits -> error (value null);
 *   more than 8 decimals -> rounded half away from zero to 8 decimals with rounded: true (only when digits were dropped).
 */
export function parseDecimal(raw) {
  if (raw === null || raw === undefined) return { value: null };
  let text;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return { value: null, error: 'not_finite' };
    text = String(raw);
    if (/e/i.test(text)) text = raw.toFixed(12); // tiny float noise such as 3.5e-14; >= 1e21 stays exponent text and fails below
  } else if (typeof raw === 'string') {
    text = raw.trim();
    if (text === '') return { value: null };
    if (GROUPED.test(text)) text = text.replace(/,/g, '');
  } else {
    return { value: null, error: 'invalid_type' };
  }
  const m = PLAIN.exec(text);
  if (!m || (m[2] === '' && !m[3])) return { value: null, error: 'invalid_decimal' };

  let int = m[2].replace(/^0+(?=\d)/, '') || '0';
  let frac = m[3] || '';
  let rounded = false;
  if (frac.length > SCALE) {
    const dropped = frac.slice(SCALE);
    rounded = /[1-9]/.test(dropped);
    frac = frac.slice(0, SCALE);
    if (dropped.charCodeAt(0) >= 53) { // first dropped digit >= 5: round the magnitude up (half away from zero)
      const u = (BigInt(int + frac) + 1n).toString().padStart(SCALE + 1, '0');
      int = u.slice(0, -SCALE);
      frac = u.slice(-SCALE);
    }
  }
  frac = frac.replace(/0+$/, '');
  if (int.length > MAX_INT_DIGITS) return { value: null, error: 'out_of_range' };
  const negative = m[1] === '-' && (int !== '0' || frac !== '');
  const value = `${negative ? '-' : ''}${int}${frac ? `.${frac}` : ''}`;
  return rounded ? { value, rounded: true } : { value };
}

/** Canonical decimal string -> BigInt scaled by 1e8. Throws on anything that is not a plain decimal with <= 8 decimals. */
export function toUnits(text) {
  if (typeof text !== 'string' || !/^-?\d+(?:\.\d{1,8})?$/.test(text)) {
    throw new RangeError(`toUnits expects a plain decimal string with at most 8 decimals, got ${JSON.stringify(text)}`);
  }
  const negative = text.charCodeAt(0) === 45;
  const body = negative ? text.slice(1) : text;
  const dot = body.indexOf('.');
  const int = dot < 0 ? body : body.slice(0, dot);
  const frac = dot < 0 ? '' : body.slice(dot + 1);
  const units = BigInt(int + frac.padEnd(SCALE, '0'));
  return negative ? -units : units;
}

/** BigInt scaled by 1e8 -> canonical decimal string. */
export function fromUnits(units) {
  const negative = units < 0n;
  const s = (negative ? -units : units).toString().padStart(SCALE + 1, '0');
  const frac = s.slice(-SCALE).replace(/0+$/, '');
  return `${negative ? '-' : ''}${s.slice(0, -SCALE)}${frac ? `.${frac}` : ''}`;
}

/** One cent in scaled units: the per-row residual tolerance. */
export const TOLERANCE_UNITS = 1_000_000n; // 0.01
