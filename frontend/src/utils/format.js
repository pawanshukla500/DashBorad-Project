// Safe coercion — pg returns NUMERIC as strings, this makes toFixed() safe
export function toNum(v) { return +(v ?? 0) || 0; }

/** Coerce chart row numeric fields — pg returns NUMERIC as strings */
export function normalizeRows(data, fields) {
  return (data || []).map(row => {
    const out = { ...row };
    for (const f of fields) out[f] = toNum(row[f]);
    return out;
  });
}

export function currency(v) {
  const n = parseFloat(v) || 0;
  if (Math.abs(n) >= 10000000) return `₹${(n / 10000000).toFixed(2)}Cr`;
  if (Math.abs(n) >= 100000)   return `₹${(n / 100000).toFixed(2)}L`;
  if (Math.abs(n) >= 1000)     return `₹${(n / 1000).toFixed(1)}K`;
  return `₹${n.toFixed(0)}`;
}

export function currencyFull(v) {
  return `₹${(parseFloat(v) || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function pct(v) { return `${(parseFloat(v) || 0).toFixed(1)}%`; }
// An Amazon waiver rate is what the seller pays: a referral rate, or a share of the standard weight handling fee.
export function waiverPays(feeCode, rate) { return `${Number((Number(rate) * 100).toFixed(2))}%${feeCode === 'commission' ? ' referral' : ' of standard'}`; }

export function num(v) { return (parseInt(v) || 0).toLocaleString('en-IN'); }

export function formatNumber(v, digits = 0, empty = '—') {
  if (v == null || v === '') return empty;
  return new Intl.NumberFormat('en-IN', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(+v || 0);
}

export function currencyCompact(v, empty = '₹0') {
  if (v == null || v === '') return empty;
  const n = +v || 0;
  if (Math.abs(n) >= 10000000) return `₹${(n / 10000000).toFixed(1)}Cr`;
  if (Math.abs(n) >= 100000) return `₹${(n / 100000).toFixed(1)}L`;
  if (Math.abs(n) >= 1000) return `₹${(n / 1000).toFixed(1)}K`;
  return `₹${formatNumber(n)}`;
}

export function currencyRounded(v, empty = '—') {
  return v == null || v === '' ? empty : `₹${formatNumber(v)}`;
}

export function percentageOrDash(v, digits = 1) {
  return v == null || v === '' ? '—' : `${(+v || 0).toFixed(digits)}%`;
}

export function formatDateShort(value) {
  if (!value) return '—';
  return new Date(value).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });
}

const DAY_RANGE = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
/** Two ISO days as one range, e.g. "1–20 Dec 2026". */
export function dateRange(from, to) { return DAY_RANGE.formatRange(new Date(from), new Date(to)); }

/** Upload timestamp with its age, e.g. "02 Dec 2026, 10:30 am (3 h ago)". */
export function formatUploadTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  const minutes = Math.round((Date.now() - date.getTime()) / 60000);
  const ago = minutes < 60 ? `${Math.max(minutes, 0)} min ago`
    : minutes < 48 * 60 ? `${Math.round(minutes / 60)} h ago`
      : `${Math.round(minutes / 1440)} days ago`;
  return `${date.toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })} (${ago})`;
}

export function formatDateFull(value) {
  if (!value) return '—';
  return new Date(value).toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

/** Business day (IST) of a date or instant, as YYYY-MM-DD. Stored Amazon dates are the IST calendar day; an ISO instant shown by its first ten characters is the UTC day, a day early for 00:00-05:30 IST. */
export function istDay(value) {
  const t = value ? new Date(value).getTime() : NaN;
  return Number.isNaN(t) ? '—' : new Date(t + 19_800_000).toISOString().slice(0, 10);
}
