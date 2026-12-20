// Strict date parsing for the Meesho exports. No Date object and no time zone is used anywhere, so the
// result never depends on the machine's TZ: Excel serials are converted with integer calendar arithmetic and
// text is read as written (the Meesho exports carry the IST wall clock).

const SERIAL_MIN = 36526; // 2000-01-01
const SERIAL_MAX = 73415; // 2100-12-31
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const pad2 = n => String(n).padStart(2, '0');
const isLeap = y => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

function validYmd(y, m, d) {
  return y >= 2000 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= (m === 2 && isLeap(y) ? 29 : MONTH_DAYS[m - 1]);
}
function validHms(h, mi, s) {
  return h < 24 && mi < 60 && s < 60;
}

/**
 * Excel 1900 date system (serials after 1900-03-01, so the 1900 leap-year quirk does not matter).
 * @returns {{ date: string, time: string|null }|null} time is null for a whole-day serial.
 */
export function serialToDate(serial) {
  if (typeof serial !== 'number' || !Number.isFinite(serial) || serial < SERIAL_MIN || serial >= SERIAL_MAX + 1) return null;
  const total = Math.round(serial * 86400); // whole seconds, so 46239.99999999 carries into the next day
  const days = Math.floor(total / 86400);
  const secs = total - days * 86400;
  // Howard Hinnant's civil-from-days; serial 25569 is 1970-01-01.
  const z = days - 25569 + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  const y = yoe + era * 400 + (m <= 2 ? 1 : 0);
  const time = Number.isInteger(serial)
    ? null
    : `${pad2(Math.floor(secs / 3600))}:${pad2(Math.floor(secs / 60) % 60)}:${pad2(secs % 60)}`;
  return { date: `${y}-${pad2(m)}-${pad2(d)}`, time };
}

const ISO = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const DAY_FIRST = /^(\d{1,2})([-/])(\d{1,2})\2(\d{4})$/;

/**
 * Accepted: an Excel serial number in 36526..73415; 'YYYY-MM-DD'; 'YYYY-MM-DD HH:MM:SS'; ISO
 * 'YYYY-MM-DDTHH:MM:SS(.sss)(Z|+hh:mm)' (the calendar date and clock time are taken AS WRITTEN, a zone suffix is
 * ignored, never shifted); and Indian day-first 'DD-MM-YYYY' / 'DD/MM/YYYY' (always day first, never US order).
 * Anything else (a bare numeric string, two-digit years, impossible dates, Date objects) is null: never guess.
 * @returns {{ date: string, time: string|null }|null}
 */
export function parseSourceDate(cell) {
  if (typeof cell === 'number') return serialToDate(cell);
  if (typeof cell !== 'string') return null;
  const text = cell.trim();
  let m = ISO.exec(text);
  if (m) {
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (!validYmd(y, mo, d)) return null;
    if (m[4] === undefined) return { date: `${m[1]}-${m[2]}-${m[3]}`, time: null };
    if (!validHms(Number(m[4]), Number(m[5]), Number(m[6]))) return null;
    return { date: `${m[1]}-${m[2]}-${m[3]}`, time: `${m[4]}:${m[5]}:${m[6]}` };
  }
  m = DAY_FIRST.exec(text);
  if (m) {
    const [d, mo, y] = [Number(m[1]), Number(m[3]), Number(m[4])];
    if (!validYmd(y, mo, d)) return null;
    return { date: `${y}-${pad2(mo)}-${pad2(d)}`, time: null };
  }
  return null;
}
