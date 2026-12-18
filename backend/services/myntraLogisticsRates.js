/**
 * Myntra logistics rate-card normalization (pure; no DB, no I/O).
 *
 * Source of truth for shapes: the portal "Logistics & Other Charges Rate
 * Card" PDF (sample effective 13 April 2026; current listing effective
 * 1 November 2026). Fees are level-based (Level 1, 6-47, ...,
 * "Any Other Level") crossed with zones L/Z/N for reverse and forward
 * logistics — they are NOT weight slabs and must never be encoded as
 * kilograms. Pick & Pack is a single amount per level. The printed
 * collection fee is only a 0-2% range with no stated base or eligibility,
 * so it is recorded as evidence and never priced until verified.
 */

export const MYNTRA_SELLER_IDS = { myntra_vb: '10708', myntra_ej: '45833' };

export const MYNTRA_LOGISTICS_FAMILIES = ['reverse', 'forward', 'pick_pack', 'air', 'recall', 'iwit', 'sjit_incentive'];
const ZONES = ['L', 'Z', 'N'];
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const cleanLabel = (value) => String(value || '')
  .replace(/[\u2010-\u2015\u2212]/g, '-')
  .replace(/\s+/g, ' ')
  .trim();

export function parseLevelLabel(raw) {
  const label = cleanLabel(raw);
  if (/^any other level$/i.test(label)) {
    return { levelLabel: 'Any Other Level', levelMin: null, levelMax: null, isFallback: true };
  }
  const single = /^level\s+(\d+)$/i.exec(label);
  if (single) {
    const n = Number(single[1]);
    return { levelLabel: `Level ${n}`, levelMin: n, levelMax: n, isFallback: false };
  }
  const range = /^level\s+(\d+)\s*-\s*(\d+)$/i.exec(label);
  if (range) {
    const levelMin = Number(range[1]);
    const levelMax = Number(range[2]);
    if (levelMax < levelMin) throw new Error(`Reversed level range: ${label}`);
    return { levelLabel: `Level ${levelMin}-${levelMax}`, levelMin, levelMax, isFallback: false };
  }
  throw new Error(`Unrecognized level label: ${raw}`);
}

function assertSellerAccount(sellerAccount, verifiedSellerId) {
  const expected = MYNTRA_SELLER_IDS[sellerAccount];
  if (!expected) throw new Error(`Unknown Myntra seller account: ${sellerAccount}`);
  if (verifiedSellerId != null && String(verifiedSellerId) !== expected) {
    throw new Error(`Seller ID mismatch for ${sellerAccount}: portal shows ${verifiedSellerId}, account requires ${expected}. Switch accounts and retry.`);
  }
  return expected;
}

function assertDate(value, name, { required = false } = {}) {
  if (value == null || value === '') {
    if (required) throw new Error(`Missing ${name}.`);
    return null;
  }
  const date = String(value).slice(0, 10);
  const parsed = ISO_DATE.test(date) ? new Date(`${date}T00:00:00Z`) : null;
  if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error(`Invalid ${name}: ${value}`);
  }
  return date;
}

const amountOrNull = (value) => {
  if (value == null || String(value).trim() === '' || /^not listed$/i.test(cleanLabel(value))) return null;
  const amount = Number(String(value).replace(/,/g, ''));
  if (!Number.isFinite(amount) || amount < 0) throw new Error(`Invalid fee amount: ${value}`);
  return Number(amount.toFixed(2));
};

/**
 * Normalize parsed logistics tables into rc_myntra_logistics_fee rows.
 * Zone tables (reverse/forward) carry { level, L, Z, N, remarks }; pick &
 * pack carries { level, amount, remarks }. "Not listed" cells produce no
 * row and are reported in `skipped` — missing is never rewritten as zero.
 */
export function normalizeMyntraLogisticsRows(input = {}) {
  const { sellerAccount, verifiedSellerId, effectiveFrom, effectiveTo, sourceTitle = null,
    sourcePage = null, sourceChecksum = null, reverse = [], forward = [], pickPack = [], conditions = {} } = input;
  assertSellerAccount(sellerAccount, verifiedSellerId);
  const startDate = assertDate(effectiveFrom, 'effectiveFrom');
  const endDate = assertDate(effectiveTo, 'effectiveTo');
  if (startDate && endDate && endDate < startDate) throw new Error('Effective end precedes effective start.');
  const rows = [];
  const skipped = [];
  const seen = new Set();
  const push = (row) => {
    const identity = [row.feeFamily, row.levelLabel, row.zone || ''].join('|');
    if (seen.has(identity)) throw new Error(`Duplicate logistics row: ${identity}`);
    seen.add(identity);
    rows.push(row);
  };
  const zoned = (feeFamily, table) => {
    for (const entry of table || []) {
      const level = parseLevelLabel(entry.level);
      for (const zone of ZONES) {
        const amount = amountOrNull(entry[zone]);
        if (amount === null) {
          skipped.push({ feeFamily, levelLabel: level.levelLabel, zone, reason: 'not_listed' });
          continue;
        }
        push({
          marketplace: 'myntra', sellerAccount, feeFamily, ...level, zone, amount,
          startDate, endDate, sourceTitle, sourcePage, sourceChecksum,
          conditions: entry.remarks || conditions[feeFamily] || null,
        });
      }
    }
  };
  zoned('reverse', reverse);
  zoned('forward', forward);
  for (const entry of pickPack || []) {
    const level = parseLevelLabel(entry.level);
    const amount = amountOrNull(entry.amount);
    if (amount === null) {
      skipped.push({ feeFamily: 'pick_pack', levelLabel: level.levelLabel, zone: null, reason: 'not_listed' });
      continue;
    }
    push({
      marketplace: 'myntra', sellerAccount, feeFamily: 'pick_pack', ...level, zone: null, amount,
      startDate, endDate, sourceTitle, sourcePage, sourceChecksum,
      conditions: entry.remarks || conditions.pickPack || null,
    });
  }
  return { rows, skipped };
}

/**
 * The portal fixed-fee table prints charge bands by order value
 * (0-300, 300-500, ..., >2000) with shared endpoints. The fee engine
 * matches priceMin <= price <= priceMax, first row wins, so bands are
 * stored half-open [min, nextMin): priceMax = nextMin - 0.01, and the
 * open band starts at 2000.01. Boundary inclusivity against the seller
 * CTA stays unverified; the conditions text records that.
 */
export function parseFixedFeeBands(bands, meta = {}) {
  assertSellerAccount(meta.sellerAccount, meta.verifiedSellerId);
  const startDate = assertDate(meta.effectiveFrom, 'effectiveFrom');
  const endDate = assertDate(meta.effectiveTo, 'effectiveTo');
  if (startDate && endDate && endDate < startDate) throw new Error('Effective end precedes effective start.');
  const parsed = (bands || []).map((band) => {
    const label = cleanLabel(band.band ?? band.label);
    const rate = amountOrNull(band.rate ?? band.amount);
    if (rate === null) throw new Error(`Fixed fee band ${label} has no listed fee.`);
    const open = /^>\s*(\d+(?:\.\d+)?)$/.exec(label);
    if (open) return { min: Number(open[1]) + 0.01, printedMin: Number(open[1]), printedMax: null, rate, label };
    const range = /^(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)$/.exec(label);
    if (!range) throw new Error(`Unrecognized fixed fee band: ${band.band}`);
    const printedMin = Number(range[1]);
    const printedMax = Number(range[2]);
    if (printedMax < printedMin) throw new Error(`Reversed fixed fee band: ${label}`);
    return { min: printedMin, printedMin, printedMax, rate, label };
  }).sort((a, b) => a.printedMin - b.printedMin);
  if (!parsed.length) throw new Error('No fixed fee bands to publish.');
  if (parsed[0].printedMin !== 0) throw new Error(`Fixed fee bands must start at 0; first band starts at ${parsed[0].printedMin}.`);
  for (let i = 1; i < parsed.length; i++) {
    if (parsed[i].printedMin === parsed[i - 1].printedMin) throw new Error(`Duplicate fixed fee band starting at ${parsed[i].printedMin}.`);
    const prevMax = parsed[i - 1].printedMax;
    if (prevMax == null) throw new Error(`Open-ended fixed fee band ${parsed[i - 1].label} must be the final band.`);
    if (parsed[i].printedMin < prevMax) {
      throw new Error(`Overlapping fixed fee bands ${parsed[i - 1].label} and ${parsed[i].label}.`);
    }
    if (parsed[i].printedMin > prevMax + 0.01) {
      throw new Error(`Gap between fixed fee bands ${parsed[i - 1].label} and ${parsed[i].label}.`);
    }
  }
  if (parsed[parsed.length - 1].printedMax != null) {
    throw new Error(`Final fixed fee band ${parsed[parsed.length - 1].label} must be open-ended; a closed final band would silently price higher orders.`);
  }
  return parsed.map((band, index) => ({
    category: 'ALL', fulfilmentType: 'ALL',
    priceMin: band.min,
    priceMax: index + 1 < parsed.length ? Number((parsed[index + 1].min - 0.01).toFixed(2)) : 999999,
    rate: band.rate, startDate, endDate,
    conditions: `Source band ${band.label}; bands stored half-open pending CTA boundary verification.`,
  }));
}

/**
 * Pick the Charges-and-Policies document whose stated effective interval
 * covers the business date. Upload date alone never selects. Documents
 * with unknown effective dates are excluded; overlaps and future-only
 * lists are rejected instead of guessed.
 */
export function selectApplicableLogisticsDoc(docs, businessDate) {
  const date = assertDate(businessDate, 'businessDate', { required: true });
  const usable = [];
  for (const doc of docs || []) {
    const from = assertDate(doc.effectiveFrom, 'effectiveFrom');
    const to = assertDate(doc.effectiveTo, 'effectiveTo');
    if (!from) continue;
    if (from <= date && (!to || date <= to)) usable.push({ ...doc, effectiveFrom: from, effectiveTo: to });
  }
  if (usable.length === 0) throw new Error(`No applicable Myntra logistics document covers ${date}.`);
  if (usable.length > 1) {
    throw new Error(`Ambiguous Myntra logistics documents cover ${date}: ${usable.map(d => d.title || d.effectiveFrom).join('; ')}`);
  }
  return usable[0];
}

const LEVEL_LABEL = String.raw`(?:Any\s+Other\s+Level|\d+(?:\s*[-–—]\s*\d+)?)`;
const ZONE_VALUE = String.raw`(?:Not\s+listed|-?[\d,]+(?:\.\d+)?)`;
const ZONED_LINE = new RegExp(`^(?:Level\\s+)?(${LEVEL_LABEL})\\s+(${ZONE_VALUE})\\s+(${ZONE_VALUE})\\s+(${ZONE_VALUE})\\s*(.*)$`, 'i');
const SINGLE_LINE = new RegExp(`^(?:Level\\s+)?(${LEVEL_LABEL})\\s+(Not\\s+listed|[\\d,]+(?:\\.\\d+)?)\\s*(.*)$`, 'i');
const BAND_LINE = /^(>?)\s*(\d+(?:\.\d+)?)(?:\s*[-–—]\s*(\d+(?:\.\d+)?))?\s+(\d+(?:\.\d+)?)\s*$/;
const COLLECTION_LINE = /collection fee\s*[-–—:]\s*(\d+(?:\.\d+)?)\s*[-–—]\s*(\d+(?:\.\d+)?)\s*%/i;

/**
 * Parse the logistics PDF's extracted text into the table shapes consumed
 * by normalizeMyntraLogisticsRows / parseFixedFeeBands. Section-aware:
 * level lines are attributed to the most recent Reverse / Forward /
 * Pick & Pack heading. Unmatched level lines inside a known section are
 * counted in `unparsedLevelLines` so callers can block an incomplete
 * extraction instead of publishing a partial one.
 */
export function parseLogisticsPdfText(text) {
  const result = { reverse: [], forward: [], pickPack: [], fixedFeeBands: [], collectionRange: null, unparsedLevelLines: 0 };
  let section = null;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const collection = COLLECTION_LINE.exec(line);
    if (collection) {
      result.collectionRange = {
        minPct: Number(collection[1]) / 100,
        maxPct: Number(collection[2]) / 100,
        raw: line,
      };
    }
    if (/forward logistic/i.test(line)) { section = 'forward'; continue; }
    if (/reverse logistics/i.test(line)) { section = 'reverse'; continue; }
    if (/pick\s*&\s*pack/i.test(line)) { section = 'pick_pack'; continue; }
    if (/^fixed fee\b/i.test(line)) { section = 'fixed'; continue; }
    if (/^collection fee\b/i.test(line)) { section = 'collection'; continue; }
    if (/^(level|any other level)\b/i.test(line)) {
      if (!['reverse', 'forward', 'pick_pack'].includes(section)) {
        result.unparsedLevelLines++;
        continue;
      }
      if (section === 'pick_pack') {
        const m = SINGLE_LINE.exec(line);
        if (!m) { result.unparsedLevelLines++; continue; }
        result.pickPack.push({ level: /^any/i.test(m[1]) ? m[1] : `Level ${m[1]}`, amount: /^not\s+listed$/i.test(m[2]) ? 'Not listed' : m[2], remarks: m[3].trim() || null });
      } else if (section === 'reverse' || section === 'forward') {
        const m = ZONED_LINE.exec(line);
        if (!m) { result.unparsedLevelLines++; continue; }
        result[section].push({ level: /^any/i.test(m[1]) ? m[1] : `Level ${m[1]}`, L: m[2], Z: m[3], N: m[4], remarks: m[5].trim() || null });
      }
      continue;
    }
    if (section === 'fixed') {
      const m = BAND_LINE.exec(line);
      if (m && m[1] !== '>' && m[3] == null) {
        result.unparsedLevelLines++;
      } else if (m) {
        result.fixedFeeBands.push({
          band: m[1] === '>' ? `>${m[2]}` : `${m[2]}-${m[3]}`,
          rate: m[4],
        });
      }
    }
  }
  return result;
}

/**
 * Expected logistics fee for one order line. Returns an explicit unpriced
 * reason instead of inventing inputs: a missing level, a missing zone, an
 * unknown effective period, an unlisted level, or an unverified amount
 * never price as zero. The printed "Any Other Level" row prices only as
 * a fallback when the source lists it.
 */
export function expectedLogisticsFee(rows, { feeFamily, level, zone, date, quantity = 1 } = {}) {
  const unpriced = (reason) => ({ expected: null, status: 'unpriced', reason });
  const lvl = Number(level);
  if (!Number.isInteger(lvl) || lvl <= 0) return unpriced('level_missing');
  const onDate = date ? String(date).slice(0, 10) : null;
  if (!onDate) return unpriced('date_missing');
  const parsedDate = ISO_DATE.test(onDate) ? new Date(`${onDate}T00:00:00Z`) : null;
  if (!parsedDate || Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== onDate) {
    return unpriced('date_invalid');
  }
  const zoned = feeFamily === 'reverse' || feeFamily === 'forward' || feeFamily === 'air' || feeFamily === 'recall' || feeFamily === 'iwit' || feeFamily === 'sjit_incentive';
  const z = zone ? String(zone).toUpperCase() : null;
  if (zoned && !ZONES.includes(z)) return unpriced('zone_missing');
  const qty = Math.max(1, Math.trunc(Number(quantity)) || 1);
  const applicable = (rows || []).filter(r => r.feeFamily === feeFamily
    && r.startDate && (!onDate || (String(r.startDate).slice(0, 10) <= onDate && (!r.endDate || String(r.endDate).slice(0, 10) >= onDate))));
  const zoneMatches = r => (zoned ? r.zone === z : r.zone == null);
  // Overlapping periods can exist across documents (a newer card listing
  // beside the one it supersedes). The latest effective start wins, so
  // pricing is deterministic instead of depending on loader row order;
  // the identity+period unique index prevents same-period duplicates.
  const byLatestStart = (a, b) => String(b.startDate).localeCompare(String(a.startDate));
  const exactRows = applicable.filter(r => !r.isFallback && r.levelMin != null && lvl >= r.levelMin && lvl <= r.levelMax && zoneMatches(r)).sort(byLatestStart);
  const exact = exactRows[0];
  // Two exact rows at the latest start with different amounts are
  // ambiguous input (the DB unique index prevents this in storage);
  // never let loader order decide the price.
  if (exact && exactRows[1] && String(exactRows[1].startDate) === String(exact.startDate)
    && exactRows[1].amount !== exact.amount) {
    return unpriced('ambiguous_rule');
  }
  const fallbackRows = applicable.filter(r => r.isFallback && r.levelMin == null && r.levelMax == null && zoneMatches(r)).sort(byLatestStart);
  const fallback = fallbackRows[0];
  // Same ambiguity rule as exact rows: two fallback rows at the latest
  // start with different amounts never price by loader row order.
  if (!exact && fallback && fallbackRows[1] && String(fallbackRows[1].startDate) === String(fallback.startDate)
    && fallbackRows[1].amount !== fallback.amount) {
    return unpriced('ambiguous_rule');
  }
  const row = exact || fallback;
  if (!row) return unpriced(applicable.length ? 'level_not_listed' : 'no_rule');
  if (row.amount == null) return unpriced('amount_unverified');
  return {
    expected: Number((Number(row.amount) * qty).toFixed(2)),
    status: 'priced',
    ...(fallback && !exact ? { reason: 'any_other_level_fallback' } : {}),
    levelLabel: row.levelLabel,
  };
}
