/**
 * Desktop Rate Card Daily Extraction, Dual Comparison & Anomaly Detection Engine
 * 
 * Standalone, self-contained implementation for Desktop Worker (ASAR safe).
 * Runs seamlessly in packaged Electron application on Windows and Linux.
 */

import { createHash } from 'node:crypto';
import { getDesktopPool } from './db.js';

// The ASAR package cannot import backend/utils/rateCardRowChecks.js, so this mirrors the errors of its
// checkRateRow (same messages, same NUMERIC column limits). The backend drift test compares both copies.
const ROW_FEE_COLUMNS = {
  commission: [['rate', 100]],
  fixed_fee: [['rate', 100_000_000]],
  pick_pack: [['rate', 100_000_000]],
  reverse_shipping: [['local_fee', 100_000_000], ['zonal_fee', 100_000_000], ['national_fee', 100_000_000]],
  collection_fee: [['prepaid', 100, 'prepaid_type'], ['postpaid', 100, 'postpaid_type']]
};
function checkRateRow(type, input = {}) {
  const row = { ...(input || {}) };
  const errors = [];
  const blank = value => value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
  const toNumber = value => (typeof value === 'number' ? value : typeof value === 'string' ? Number(value.trim()) : NaN);
  // NUMERIC(8,6) rate columns (limit 100) keep 6 decimals; rupee and price columns keep 2.
  const overflows = (value, limit) => Math.abs(Number(value.toFixed(limit === 100 ? 6 : 2))) >= limit;
  const price = key => {
    if (blank(row[key])) return null;
    const value = toNumber(row[key]);
    if (!Number.isFinite(value)) {
      errors.push(`${key} must be a number`);
      return null;
    }
    if (value < 0) errors.push(`${key} must be 0 or more`);
    else if (overflows(value, 10_000_000_000)) errors.push(`${key} must be below ${(10_000_000_000).toLocaleString('en-IN')}`);
    return value;
  };
  const priceMin = price('price_min');
  const priceMax = price('price_max');
  if (priceMin != null && priceMax != null && priceMin > priceMax) errors.push('price_min must be ≤ price_max');
  for (const [key, limit, typeKey] of ROW_FEE_COLUMNS[type] || []) {
    if (typeKey && !blank(row[typeKey])) {
      const rateType = String(row[typeKey]).trim().toLowerCase();
      if (rateType !== 'pct' && rateType !== 'flat') {
        errors.push(`${typeKey} must be "pct" or "flat"`);
        continue;
      }
      row[typeKey] = rateType;
    }
    if (blank(row[key])) continue;
    const value = toNumber(row[key]);
    if (!Number.isFinite(value) || value < 0) {
      errors.push(`${key} must be a non-negative number`);
      continue;
    }
    if (overflows(value, limit)) errors.push(`${key} must be below ${limit.toLocaleString('en-IN')} (the most its column can hold)`);
  }
  return { errors, row };
}

export const ANOMALY_THRESHOLDS = {
  COMMISSION_PERCENT_POINTS: 0.05, // 5 percentage points (e.g. 10% -> 15%)
  COMMISSION_RELATIVE_SHIFT: 0.50, // 50% relative increase or decrease
  FIXED_FEE_ABSOLUTE_RUPEES: 20.0, // ₹20 absolute move
  FIXED_FEE_RELATIVE_SHIFT: 0.50,  // 50% relative move
  REVERSE_SHIPPING_ABSOLUTE_RUPEES: 25.0, // ₹25 move on local, zonal, or national
  PICK_PACK_ABSOLUTE_RUPEES: 10.0, // ₹10 move on warehouse pick & pack
  PICK_PACK_RELATIVE_SHIFT: 0.50,  // 50% relative move
  COLLECTION_FEE_PERCENT_POINTS: 0.02, // 2 percentage points
  COLLECTION_FEE_FLAT_RUPEES: 15.0,    // ₹15 flat move
  SLAB_COUNT_JUMP: 3               // >= 3 slabs added or removed in one vertical
};

/**
 * Returns date string (YYYY-MM-DD) for the calendar day prior to the given ISO date.
 * @param {string} isoDate - Date in YYYY-MM-DD format.
 * @returns {string} Day before date string.
 */
export function dayBefore(isoDate) {
  const d = new Date(isoDate + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/**
 * Safely parses a rate numeric value.
 * Converts null, undefined, empty strings, and non-finite values to null.
 * Preserves finite numeric values.
 * @param {*} val - Value to parse.
 * @returns {number|null} Valid finite number or null.
 */
export function parseRateNumber(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

/**
 * Safely parses and normalizes a numeric value with fallback.
 * @param {*} val - Input value.
 * @param {number} [fallback=0] - Fallback when input is not finite.
 * @returns {number} Normalized number.
 */
function num(val, fallback = 0) {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Normalizes marketplace name to canonical internal identifier.
 * @param {string} mp - Marketplace identifier.
 * @returns {string} Canonical lowercase marketplace name.
 */
export function normalizeMarketplace(mp) {
  const s = String(mp || '').trim().toLowerCase();
  if (s.includes('shopsy')) return 'shopsy';
  if (s.includes('flipkart')) return 'flipkart';
  if (s.includes('myntra')) return s.includes('ej') ? 'myntra_ej' : 'myntra_vb';
  if (s.includes('meesho')) return 'meesho';
  if (s.includes('ajio')) return 'reliance_ajio';
  return s || 'flipkart';
}

// Fee tables a Seller Hub card must carry (pick & pack only when FBF was extracted) and how their price slabs group.
const FEE_TABLES = [
  { field: 'commissions', type: 'commission', group: () => '' },
  { field: 'fixedFees', type: 'fixed_fee', group: row => String(row.fulfilment_type || 'ALL').toUpperCase() },
  { field: 'collectionFees', type: 'collection_fee', group: row => String(row.fulfilment_type || 'ALL').toUpperCase() },
  { field: 'reverseShipping', type: 'reverse_shipping', group: row => String(row.weight_slab || '') },
  { field: 'pickPackFees', type: 'pick_pack', group: row => `${String(row.fulfilment_type || 'FBF').toUpperCase()} ${row.weight_min ?? 0}-${row.weight_max ?? '∞'}kg` }
];
// Consecutive slabs share a bound (0-300, 300-500) or step by ₹1 (0-300, 301-500); a wider jump leaves prices with no fee.
const SLAB_GAP_TOLERANCE = 1;
const rupees = value => (Number.isFinite(value) ? `₹${value}` : 'no upper limit');
const slabBound = (value, open) => (value === null || value === undefined || value === '' ? open : Number(value));

/** Table/format checks of one card: required tables, column ranges, empty, duplicate, overlapping and gapped slabs. */
function checkFeeTables(card, label, errors, warnings) {
  const fbf = card.fulfilment_type === 'FBF' || (Array.isArray(card.fulfilmentModes) && card.fulfilmentModes.includes('FBF'));
  for (const { field, type, group } of FEE_TABLES) {
    const rows = card[field];
    if (!Array.isArray(rows) || rows.length === 0) {
      // Only a Seller Hub page carries every table; published cards split a category (brand commissions, General fees).
      if (card.source === 'seller_portal' && (field !== 'pickPackFees' || fbf)) errors.push(`${label} is missing the required ${field} table.`);
      continue;
    }
    const seen = new Set();
    const slabs = new Map();
    rows.forEach((input, index) => {
      const row = input && typeof input === 'object' ? input : {};
      const where = `${label} ${field} row ${index + 1}`;
      // The store falls back to local_fee when a pick & pack row has no flat rate (normalizeObservationRow).
      const checked = checkRateRow(type, type === 'pick_pack' ? { ...row, rate: row.rate ?? row.local_fee } : row);
      for (const error of checked.errors) errors.push(`${where}: ${error}`);
      if (type === 'collection_fee') {
        for (const key of ['prepaid', 'postpaid']) {
          if ((checked.row[`${key}_type`] || 'pct') === 'pct' && Number(row[key]) > 1) {
            errors.push(`${where}: ${key} ${row[key]} is a percentage above 1 (rates are fractions: 14% = 0.14).`);
          }
        }
      }
      const identity = JSON.stringify(Object.keys(row).sort().map(key => [key, row[key]]));
      if (seen.has(identity)) {
        errors.push(`${where} duplicates an earlier row.`);
        return;
      }
      seen.add(identity);
      const min = slabBound(row.price_min, 0);
      const max = slabBound(row.price_max, Infinity);
      if (Number.isNaN(min) || Number.isNaN(max) || min > max) return; // reported by checkRateRow
      if (min === max) {
        errors.push(`${where}: price slab ${rupees(min)} - ${rupees(max)} is empty (price_min must be below price_max).`);
        return;
      }
      const key = group(row);
      if (!slabs.has(key)) slabs.set(key, []);
      slabs.get(key).push({ min, max });
    });
    for (const [key, list] of slabs) {
      list.sort((a, b) => a.min - b.min || a.max - b.max);
      const name = `${label} ${field}${key ? ` [${key}]` : ''}`;
      let widest = list[0];
      for (const slab of list.slice(1)) {
        if (slab.min < widest.max) {
          errors.push(`${name}: price slabs ${rupees(widest.min)} - ${rupees(widest.max)} and ${rupees(slab.min)} - ${rupees(slab.max)} overlap.`);
        } else if (slab.min - widest.max > SLAB_GAP_TOLERANCE) {
          warnings.push(`${name}: no slab covers prices between ${rupees(widest.max)} and ${rupees(slab.min)}.`);
        }
        if (slab.max > widest.max) widest = slab;
      }
    }
  }
}

/**
 * Validates the completeness and schema integrity of scraped rate cards.
 * @param {Array<object>} scrapedCards - Extracted rate card profiles.
 * @param {object} [options={}] - Validation options.
 * @returns {{valid: boolean, errors: string[], warnings: string[], parametersFound: object}} Validation outcome.
 */
export function validateExtractionCompleteness(scrapedCards, options = {}) {
  const errors = [];
  const warnings = [];
  const parametersFound = {
    totalCards: 0,
    marketplaces: new Set(),
    categories: new Set(),
    brands: new Set(),
    commissionsCount: 0,
    fixedFeesCount: 0,
    reverseShippingCount: 0,
    collectionFeesCount: 0,
    pickPackFeesCount: 0
  };

  if (!Array.isArray(scrapedCards) || scrapedCards.length === 0) {
    return {
      valid: false,
      errors: ['Extraction payload is empty or not an array.'],
      warnings: [],
      parametersFound
    };
  }

  for (let idx = 0; idx < scrapedCards.length; idx++) {
    const card = scrapedCards[idx];
    parametersFound.totalCards++;
    const mp = normalizeMarketplace(card.marketplace);
    parametersFound.marketplaces.add(mp);

    const category = String(card.category || card.vertical || '').trim();
    if (!category) {
      errors.push(`Card #${idx + 1} has no category/vertical specified.`);
    } else {
      parametersFound.categories.add(category);
    }

    const brand = String(card.brand || card.brand_name || 'General').trim();
    parametersFound.brands.add(brand);
    checkFeeTables(card, `Card #${idx + 1} (${category})`, errors, warnings);

    // 1. Commission Validation
    const commissions = card.commissions || [];
    parametersFound.commissionsCount += commissions.length;
    for (const c of commissions) {
      if (c.rate === undefined || c.rate === null || !Number.isFinite(Number(c.rate))) {
        errors.push(`Card #${idx + 1} (${category}) has invalid commission rate: ${c.rate}`);
      } else if (Number(c.rate) < 0 || Number(c.rate) > 1.0) {
        errors.push(`Card #${idx + 1} (${category}) commission rate ${c.rate} is outside valid [0, 1.0] range.`);
      }
      // Shopsy 0% commission invariant
      if (mp === 'shopsy' && Number(c.rate) !== 0) {
        errors.push(`Shopsy rate invariant violation: category ${category} has nonzero commission ${c.rate}. Shopsy commission must be 0.00%.`);
      }
    }

    // 2. Fixed Fee Validation
    const fixedFees = card.fixedFees || [];
    parametersFound.fixedFeesCount += fixedFees.length;
    for (const ff of fixedFees) {
      if (ff.rate === undefined || ff.rate === null || !Number.isFinite(Number(ff.rate)) || Number(ff.rate) < 0) {
        errors.push(`Card #${idx + 1} (${category}) has invalid fixed fee rate: ${ff.rate}`);
      }
    }

    // 3. Reverse Shipping Validation
    const revShipping = card.reverseShipping || [];
    parametersFound.reverseShippingCount += revShipping.length;
    for (const rs of revShipping) {
      if (rs.local_fee === undefined || Number(rs.local_fee) < 0 ||
          rs.zonal_fee === undefined || Number(rs.zonal_fee) < 0 ||
          rs.national_fee === undefined || Number(rs.national_fee) < 0) {
        errors.push(`Card #${idx + 1} (${category}) reverse shipping fees (L/Z/N) contain invalid negative or null values.`);
      }
    }

    // 4. Collection Fees
    const collFees = card.collectionFees || [];
    parametersFound.collectionFeesCount += collFees.length;

    // 5. Pick & Pack Fees
    const ppFees = card.pickPackFees || [];
    parametersFound.pickPackFeesCount += ppFees.length;
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    parametersFound: {
      ...parametersFound,
      marketplaces: [...parametersFound.marketplaces],
      categories: [...parametersFound.categories],
      brands: [...parametersFound.brands]
    }
  };
}

/**
 * Compares current extracted rate cards against a previous extraction snapshot.
 * Detects parameter shifts, new/missing parameters, and multi-day extraction gaps.
 * @param {Array<object>} currentCards - Newly extracted rate cards.
 * @param {object} previousExtractionRecord - Prior validated extraction record from DB.
 * @param {object} [options={}] - Options including currentDate.
 * @returns {object} Comparison results detailing added, removed, modified, and gap metrics.
 */
export function compareWithPreviousExtraction(currentCards, previousExtractionRecord, options = {}) {
  const currentDate = String(options.currentDate || new Date().toISOString().slice(0, 10));
  
  if (!previousExtractionRecord || !Array.isArray(previousExtractionRecord.rate_cards) || previousExtractionRecord.rate_cards.length === 0) {
    return {
      hasPreviousExtraction: false,
      daysElapsed: null,
      skippedDays: [],
      newParameters: [],
      missingParameters: [],
      modifiedParameters: [],
      unchangedParametersCount: 0,
      summaryText: 'First validated extraction on record. No prior extraction snapshot available for comparison.'
    };
  }

  const prevCards = previousExtractionRecord.rate_cards;
  const prevDate = String(previousExtractionRecord.extraction_date || previousExtractionRecord.extracted_at || '').slice(0, 10);
  
  let daysElapsed = 1;
  const skippedDays = [];
  if (prevDate && /^\d{4}-\d{2}-\d{2}$/.test(prevDate)) {
    const dPrev = new Date(prevDate + 'T00:00:00Z');
    const dCurr = new Date(currentDate + 'T00:00:00Z');
    const diffTime = dCurr.getTime() - dPrev.getTime();
    daysElapsed = Math.max(0, Math.round(diffTime / (1000 * 60 * 60 * 24)));
    
    if (daysElapsed > 1) {
      const cursor = new Date(dPrev);
      cursor.setUTCDate(cursor.getUTCDate() + 1);
      while (cursor < dCurr) {
        skippedDays.push(cursor.toISOString().slice(0, 10));
        cursor.setUTCDate(cursor.getUTCDate() + 1);
      }
    }
  }

  

  const currMap = buildSlabMap(currentCards);
  const prevMap = buildSlabMap(prevCards);
  // A run limited to some categories/brands (scopedRun) only owns those: other categories are out of
  // scope, and so are other brands' commissions inside an extracted category.
  if (options.scopedRun) {
    const ownCategories = new Set(currentCards.map(c => String(c.category || c.vertical || '').trim().toLowerCase()));
    const ownBrands = new Set(currentCards.map(c => `${String(c.category || c.vertical || '').trim().toLowerCase()}|${String(c.brand || c.brand_name || 'General').trim().toLowerCase()}`));
    for (const [key, item] of prevMap) {
      if (!ownCategories.has(item.category) || (item.type === 'commission' && !ownBrands.has(`${item.category}|${item.brand}`))) prevMap.delete(key);
    }
  }

  const newParameters = [];
  const missingParameters = [];
  const modifiedParameters = [];
  let unchangedCount = 0;

  for (const [key, currItem] of currMap.entries()) {
    if (!prevMap.has(key)) {
      newParameters.push({
        key,
        ...currItem,
        changeType: 'ADDED',
        reason: `New parameter/slab introduced compared to last extraction (${prevDate})`
      });
    } else {
      const prevItem = prevMap.get(key);
      let isDifferent = false;
      let diffDesc = '';
      let diffAmount = 0;
      let diffPercent = 0;

      if (currItem.type === 'commission') {
        const delta = currItem.rate - prevItem.rate;
        if (Math.abs(delta) > 0.0001) {
          isDifferent = true;
          diffAmount = delta;
          diffPercent = prevItem.rate !== 0 ? (delta / prevItem.rate) * 100 : 0;
          diffDesc = `Commission rate shifted from ${(prevItem.rate * 100).toFixed(2)}% to ${(currItem.rate * 100).toFixed(2)}%`;
        }
      } else if (currItem.type === 'fixed_fee' || currItem.type === 'pick_pack') {
        const delta = currItem.rate - prevItem.rate;
        if (Math.abs(delta) > 0.01) {
          isDifferent = true;
          diffAmount = delta;
          diffPercent = prevItem.rate !== 0 ? (delta / prevItem.rate) * 100 : 0;
          diffDesc = `Fee shifted from ₹${prevItem.rate.toFixed(2)} to ₹${currItem.rate.toFixed(2)}`;
        }
      } else if (currItem.type === 'reverse_shipping') {
        const lDelta = currItem.local_fee - prevItem.local_fee;
        const zDelta = currItem.zonal_fee - prevItem.zonal_fee;
        const nDelta = currItem.national_fee - prevItem.national_fee;
        if (Math.abs(lDelta) > 0.01 || Math.abs(zDelta) > 0.01 || Math.abs(nDelta) > 0.01) {
          isDifferent = true;
          diffAmount = Math.max(Math.abs(lDelta), Math.abs(zDelta), Math.abs(nDelta));
          diffDesc = `Reverse shipping shifted: Local (₹${prevItem.local_fee} → ₹${currItem.local_fee}), Zonal (₹${prevItem.zonal_fee} → ₹${currItem.zonal_fee}), National (₹${prevItem.national_fee} → ₹${currItem.national_fee})`;
        }
      } else if (currItem.type === 'collection_fee') {
        if (Math.abs(currItem.prepaid - prevItem.prepaid) > 0.0001 || Math.abs(currItem.postpaid - prevItem.postpaid) > 0.0001) {
          isDifferent = true;
          diffDesc = `Collection fee shifted: Prepaid (${prevItem.prepaid} → ${currItem.prepaid}), Postpaid (${prevItem.postpaid} → ${currItem.postpaid})`;
        }
      }

      if (isDifferent) {
        modifiedParameters.push({
          key,
          ...currItem,
          previousRate: prevItem.rate ?? null,
          newRate: currItem.rate ?? null,
          diffAmount,
          diffPercent,
          changeType: 'MODIFIED',
          reason: diffDesc
        });
      } else {
        unchangedCount++;
      }
    }
  }

  for (const [key, prevItem] of prevMap.entries()) {
    if (!currMap.has(key)) {
      missingParameters.push({
        key,
        ...prevItem,
        changeType: 'REMOVED',
        reason: `Parameter/slab existed on ${prevDate} but was not found in current extraction`
      });
    }
  }

  const gapText = skippedDays.length > 0 
    ? `⚠️ ${skippedDays.length} extraction day(s) skipped between ${prevDate} and ${currentDate} (${skippedDays.join(', ')}). Comparison bridges the multi-day gap.`
    : `Daily extraction cadence continuous (last validated: ${prevDate}).`;

  return {
    hasPreviousExtraction: true,
    previousDate: prevDate,
    currentDate,
    daysElapsed,
    skippedDays,
    gapText,
    newParameters,
    missingParameters,
    modifiedParameters,
    unchangedParametersCount: unchangedCount,
    partialExtraction: detectPartialExtraction(prevMap, missingParameters),
    hasChanges: (newParameters.length + missingParameters.length + modifiedParameters.length) > 0
  };
}

export function buildSlabMap(cards) {
  const map = new Map();
  for (const card of cards) {
    const mp = normalizeMarketplace(card.marketplace);
    const cat = String(card.category || card.vertical || '').trim().toLowerCase();
    const br = String(card.brand || card.brand_name || 'General').trim().toLowerCase();

    for (const c of card.commissions || []) {
      const key = `${mp}|commission|${cat}|${br}|₹${c.price_min}-₹${c.price_max}`;
      map.set(key, { type: 'commission', marketplace: mp, category: cat, brand: br, slab: `₹${c.price_min}-₹${c.price_max}`, rate: num(c.rate), data: c });
    }
    for (const ff of card.fixedFees || []) {
      const fType = ff.fulfilment_type || 'All';
      const key = `${mp}|fixed_fee|${cat}|${fType}|₹${ff.price_min}-₹${ff.price_max}`;
      map.set(key, { type: 'fixed_fee', marketplace: mp, category: cat, brand: 'General', slab: `${fType}: ₹${ff.price_min}-₹${ff.price_max}`, rate: num(ff.rate), data: ff });
    }
    for (const rs of card.reverseShipping || []) {
      const key = `${mp}|reverse_shipping|${cat}|${rs.weight_slab}|₹${rs.price_min}-₹${rs.price_max}`;
      map.set(key, { type: 'reverse_shipping', marketplace: mp, category: cat, brand: 'General', slab: `${rs.weight_slab}: ₹${rs.price_min}-₹${rs.price_max}`,
        local_fee: num(rs.local_fee), zonal_fee: num(rs.zonal_fee), national_fee: num(rs.national_fee), data: rs });
    }
    for (const cf of card.collectionFees || []) {
      const fType = cf.fulfilment_type || 'All';
      const key = `${mp}|collection_fee|${cat}|${fType}|₹${cf.price_min}-₹${cf.price_max}`;
      map.set(key, { type: 'collection_fee', marketplace: mp, category: cat, brand: 'General', slab: `${fType}: ₹${cf.price_min}-₹${cf.price_max}`,
        prepaid: num(cf.prepaid), postpaid: num(cf.postpaid), prepaid_type: cf.prepaid_type, postpaid_type: cf.postpaid_type, data: cf });
    }
    for (const pp of card.pickPackFees || []) {
      const fType = pp.fulfilment_type || 'FBF';
      const key = `${mp}|pick_pack|${cat}|${fType}|${pp.weight_min}-${pp.weight_max}|₹${pp.price_min}-₹${pp.price_max}`;
      map.set(key, { type: 'pick_pack', marketplace: mp, category: cat, brand: 'General', slab: `${fType}: ${pp.weight_min}-${pp.weight_max}kg · ₹${pp.price_min}-₹${pp.price_max}`,
        rate: num(pp.rate ?? pp.local_fee), data: pp });
    }
  }
  return map;
}

/** Fee-relevant content only (no order counts, sample SKUs, timestamps): identical fees = identical hash. */
export function extractionContentHash(cards, discriminator = '') {
  const entries = [...buildSlabMap(cards || [])].map(([key, { data, ...values }]) => [key, values])
    .sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
  return createHash('sha256').update(JSON.stringify([entries, discriminator])).digest('hex');
}

/** Share of previously validated parameters that vanish at which a run is treated as incomplete, not as removals. */
export const PARTIAL_EXTRACTION_MISSING_RATIO = 0.3;

function detectPartialExtraction(prevMap, missingParameters) {
  if (prevMap.size < 5 || !missingParameters.length) return { suspected: false };
  const ratio = missingParameters.length / prevMap.size;
  if (ratio < PARTIAL_EXTRACTION_MISSING_RATIO) return { suspected: false, ratio };
  return {
    suspected: true,
    ratio,
    reason: `${missingParameters.length} of ${prevMap.size} (${(ratio * 100).toFixed(0)}%) previously validated fee parameters are missing from this run. This looks like an incomplete or mis-parsed extraction, not a marketplace change; nothing was updated.`
  };
}

/**
 * Scans changes from both comparisons (vs previous extraction and vs active DB)
 * and flags anomalies according to defined financial and structural thresholds.
 * @param {object} vsPrevious - Result from compareWithPreviousExtraction.
 * @param {Array<object>} vsDbChanges - Diffs from compareScrapedRatesWithActive.
 * @param {object} [options={}] - Options including marketplace, effectiveDate, currentDate.
 * @returns {object} Flagged anomalies and auto-update qualification.
 */
// Integrity failures hold a run for an administrator. Rate changes, however large, are applied and alerted.
const INTEGRITY_HOLD_TYPES = new Set(['missing_parameters_anomaly', 'unexpected_fee_family', 'effective_date_unverified']);

export function detectExtractionAnomalies(vsPrevious, vsDbChanges = [], options = {}) {
  const anomalies = [];
  const today = options.currentDate || new Date().toISOString().slice(0, 10);
  const effectiveDate = options.effectiveDate || today;

  let futureEffectiveDateFlag = false;
  if (effectiveDate > today) {
    futureEffectiveDateFlag = true;
    anomalies.push({
      type: 'future_effective_date',
      severity: 'medium',
      reason: `Documented effective date (${effectiveDate}) is in the future. Requires administrator scheduling verification before auto-publishing.`,
      effectiveDate
    });
  }

  // One report per diff, and one per grouped change: a band that also breaches a threshold is not reported again.
  const alreadyReported = c => (c.anomalyGroup ? anomalies.some(a => a.groupKey === c.anomalyGroup) : anomalies.some(a => a.item === c));
  for (const c of vsDbChanges) {
    const type = c.type || (
      c.table === 'rc_commission' ? 'commission' :
      c.table === 'rc_fixed_fee' ? 'fixed_fee' :
      c.table === 'rc_collection_fee' ? 'collection_fee' :
      c.table === 'rc_reverse_shipping' ? 'reverse_shipping' :
      c.table
    );
    const oldRate = parseRateNumber(c.oldRate);
    const newRate = parseRateNumber(c.newRate);

    // A grouped change (rateCardEffectiveChanges.js) is reported once, not once per band.
    if (c.anomaly && !alreadyReported(c)) {
      anomalies.push({
        type: `${type || 'rate'}_anomaly`,
        severity: 'high',
        item: c,
        groupKey: c.anomalyGroup,
        reason: c.anomalyReason || c.details || `Fee shifted beyond expected threshold in ${c.table || type}.`
      });
    }

    if (type === 'commission') {
      if (typeof oldRate === 'number' && typeof newRate === 'number') {
        const delta = Math.abs(newRate - oldRate);
        const rel = oldRate > 0 ? (delta / oldRate) : 1;
        if (delta >= ANOMALY_THRESHOLDS.COMMISSION_PERCENT_POINTS || (oldRate > 0 && rel >= ANOMALY_THRESHOLDS.COMMISSION_RELATIVE_SHIFT)) {
          if (!alreadyReported(c)) anomalies.push({
            type: 'commission_anomaly',
            severity: 'high',
            item: c,
            reason: `Commission shifted by ${(delta * 100).toFixed(2)} pp (${(rel * 100).toFixed(1)}% relative change). Exceeds anomaly threshold.`
          });
          c.anomaly = true;
          c.anomalyType = 'commission_shift';
        }
      } else if (oldRate == null && typeof newRate === 'number' && newRate >= 0.25) {
        if (!alreadyReported(c)) anomalies.push({
          type: 'commission_high_initial',
          severity: 'medium',
          item: c,
          reason: `High initial commission rate ${(newRate * 100).toFixed(1)}% on new category. Requires margin review.`
        });
        c.anomaly = true;
        c.anomalyType = 'high_initial_rate';
      }
    } else if (type === 'fixed_fee') {
      if (typeof oldRate === 'number' && typeof newRate === 'number') {
        const delta = Math.abs(newRate - oldRate);
        const rel = oldRate > 0 ? (delta / oldRate) : 1;
        if (delta >= ANOMALY_THRESHOLDS.FIXED_FEE_ABSOLUTE_RUPEES || (oldRate > 0 && rel >= ANOMALY_THRESHOLDS.FIXED_FEE_RELATIVE_SHIFT)) {
          if (!alreadyReported(c)) anomalies.push({
            type: 'fixed_fee_anomaly',
            severity: 'high',
            item: c,
            reason: `Fixed closing fee shifted by ₹${delta.toFixed(2)} (${(rel * 100).toFixed(1)}%). Exceeds anomaly threshold.`
          });
          c.anomaly = true;
          c.anomalyType = 'fixed_fee_shift';
        }
      }
    } else if (type === 'reverse_shipping') {
      if (c.oldFees && c.newFees) {
        const lDelta = Math.abs(c.newFees.local - c.oldFees.local);
        const zDelta = Math.abs(c.newFees.zonal - c.oldFees.zonal);
        const nDelta = Math.abs(c.newFees.national - c.oldFees.national);
        const maxDelta = Math.max(lDelta, zDelta, nDelta);
        if (maxDelta >= ANOMALY_THRESHOLDS.REVERSE_SHIPPING_ABSOLUTE_RUPEES) {
          if (!alreadyReported(c)) anomalies.push({
            type: 'reverse_shipping_anomaly',
            severity: 'high',
            item: c,
            reason: `Reverse shipping fee shifted by up to ₹${maxDelta.toFixed(2)}. Exceeds ₹25 anomaly threshold.`
          });
          c.anomaly = true;
          c.anomalyType = 'reverse_shipping_shift';
        }
      }
    } else if (type === 'pick_pack') {
      const oldVal = parseFloat(String(c.oldRate || '').replace(/[^\d.]/g, ''));
      const newVal = parseFloat(String(c.newRate || '').replace(/[^\d.]/g, ''));
      if (Number.isFinite(oldVal) && Number.isFinite(newVal)) {
        const delta = Math.abs(newVal - oldVal);
        if (delta >= ANOMALY_THRESHOLDS.PICK_PACK_ABSOLUTE_RUPEES || (oldVal > 0 && delta / oldVal >= ANOMALY_THRESHOLDS.PICK_PACK_RELATIVE_SHIFT)) {
          if (!alreadyReported(c)) anomalies.push({
            type: 'pick_pack_anomaly',
            severity: 'high',
            item: c,
            reason: `FBF pick & pack fee shifted by ₹${delta.toFixed(2)}. Exceeds anomaly threshold.`
          });
          c.anomaly = true;
          c.anomalyType = 'pick_pack_shift';
        }
      }
    }
  }

  if (vsPrevious?.missingParameters?.length > 0) {
    anomalies.push({
      type: 'missing_parameters_anomaly',
      severity: 'high',
      count: vsPrevious.missingParameters.length,
      reason: `${vsPrevious.missingParameters.length} fee parameter(s) present in previous validated extraction disappeared in today's extraction. Potential extraction failure or parameter deprecation.`
    });
  }

  // The marketplace's own effective date is the only date a version may start on.
  // Without it the run date is a guess, so an admin must confirm before versioning.
  const effectiveDateSource = options.effectiveDateSource || (options.effectiveDate ? 'documented' : 'unknown');
  if (vsDbChanges.length > 0 && effectiveDateSource === 'unknown') {
    anomalies.push({
      type: 'effective_date_unverified',
      severity: 'medium',
      reason: `The marketplace did not document when these fee changes take effect (${effectiveDate} is only the run date). An administrator must verify the effective date before a new rate card version is created.`,
      effectiveDate
    });
  }

  const requiresAdminApproval = anomalies.some(a => INTEGRITY_HOLD_TYPES.has(a.type));
  const autoUpdatable = !requiresAdminApproval && !futureEffectiveDateFlag;

  return {
    anomalies,
    anomalyCount: anomalies.length,
    futureEffectiveDateFlag,
    effectiveDateSource,
    requiresAdminApproval,
    autoUpdatable
  };
}

/**
 * Compiles a comprehensive daily validation report combining completeness,
 * comparison against last validated extraction (gap-aware), and active DB validation.
 * @param {object} params - Input parameters.
 * @returns {object} Full daily validation report.
 */
export function compileDailyValidationReport({
  currentCards,
  previousExtractionRecord,
  activeDbChanges = [],
  options = {}
}) {
  const completeness = validateExtractionCompleteness(currentCards, options);
  const vsPrevious = compareWithPreviousExtraction(currentCards, previousExtractionRecord, options);
  const anomalyScan = detectExtractionAnomalies(vsPrevious, activeDbChanges, options);

  let validationStatus = 'clean';
  if (!completeness.valid || vsPrevious.partialExtraction?.suspected) {
    validationStatus = 'incomplete_extraction';
  } else if (anomalyScan.anomalyCount > 0) {
    validationStatus = 'anomalies_detected';
  } else if (activeDbChanges.length > 0 || vsPrevious.hasChanges) {
    validationStatus = 'verified_changes_confirmed';
  } else {
    validationStatus = 'no_changes';
  }

  const requiresAdminApproval = validationStatus === 'incomplete_extraction' ||
    anomalyScan.requiresAdminApproval ||
    anomalyScan.futureEffectiveDateFlag;

  const autoUpdatable = (validationStatus === 'verified_changes_confirmed' || validationStatus === 'anomalies_detected') && !requiresAdminApproval;

  return {
    timestamp: new Date().toISOString(),
    marketplace: options.marketplace || 'flipkart',
    sellerAccount: options.sellerAccount || 'default',
    extractionDate: options.currentDate || new Date().toISOString().slice(0, 10),
    effectiveDate: options.effectiveDate || options.currentDate || new Date().toISOString().slice(0, 10),
    validationStatus,
    requiresAdminApproval,
    autoUpdatable,
    effectiveDateSource: anomalyScan.effectiveDateSource,
    partialExtraction: vsPrevious.partialExtraction || { suspected: false },
    completeness,
    vsPreviousExtraction: vsPrevious,
    vsActiveDatabase: {
      hasChanges: activeDbChanges.length > 0,
      diffsCount: activeDbChanges.length,
      diffs: activeDbChanges
    },
    anomalies: anomalyScan.anomalies,
    anomalyCount: anomalyScan.anomalyCount,
    summary: {
      totalCardsExtracted: currentCards.length,
      newParametersCount: vsPrevious.newParameters?.length || 0,
      missingParametersCount: vsPrevious.missingParameters?.length || 0,
      modifiedParametersCount: vsPrevious.modifiedParameters?.length || 0,
      dbChangesCount: activeDbChanges.length,
      anomaliesCount: anomalyScan.anomalyCount,
      daysSinceLastExtraction: vsPrevious.daysElapsed,
      skippedDaysCount: vsPrevious.skippedDays?.length || 0
    }
  };
}

/**
 * Queries the last successfully validated extraction from PostgreSQL.
 * @param {import('pg').Pool|null} [pool=null] - Optional pool instance.
 * @param {object} [options={}] - Query options.
 * @returns {Promise<object|null>} Prior extraction snapshot.
 */
export async function getLastValidatedExtraction(pool = null, { marketplace = 'flipkart', sellerAccount = 'default', beforeDate = null } = {}) {
  const p = pool || getDesktopPool();
  try {
    let query = `
      SELECT id, marketplace, seller_account, extraction_date, extracted_at,
             status, source, rate_cards, parameters_summary, dual_comparison, anomalies, version_id
      FROM rate_card_extractions
      WHERE marketplace = $1 
        AND (seller_account = $2 OR ($2 = 'default' AND (seller_account IS NULL OR seller_account = 'default')))
        AND status IN ('validated', 'published')
        AND COALESCE(parameters_summary->>'scopedRun', 'false') <> 'true'  -- a category-limited run is not a full baseline
    `;
    const params = [marketplace, sellerAccount];
    if (beforeDate) {
      params.push(beforeDate);
      query += ` AND extraction_date < $3::date`;
    }
    query += ` ORDER BY extraction_date DESC, id DESC LIMIT 1;`;

    const res = await p.query(query, params);
    return res.rows[0] || null;
  } catch (err) {
    if (err.code === '42P01') return null;
    throw err;
  }
}

/**
 * Saves an extraction run to `rate_card_extractions`. Idempotent: the same fees
 * on the same day are one row (`duplicate: true` when it already existed).
 * Falls back to the pre-monitoring columns on a database that has not applied
 * `2026.12.ratecard-monitoring-1` yet. `strict` rethrows instead of warning.
 */
export async function saveRateCardExtraction(pool = null, record = {}, { strict = false } = {}) {
  const p = pool || getDesktopPool();
  const rateCards = record.rateCards || [];
  const marketplace = record.marketplace || 'flipkart';
  const sellerAccount = record.sellerAccount || 'default';
  const extractionDate = record.extractionDate || new Date().toISOString().slice(0, 10);
  const contentHash = record.contentHash
    || extractionContentHash(rateCards, rateCards.length ? '' : `${record.status || ''}|${record.errorMessage || ''}`);
  const base = [
    marketplace, sellerAccount, extractionDate, record.status || 'staged', record.source || 'desktop_worker',
    JSON.stringify(rateCards), JSON.stringify(record.parametersSummary || {}), JSON.stringify(record.dualComparison || {}),
    JSON.stringify(record.anomalies || []), record.versionId || null, record.errorMessage || null
  ];
  try {
    const res = await p.query(`
      INSERT INTO rate_card_extractions (
        marketplace, seller_account, extraction_date, extracted_at, status, source, rate_cards,
        parameters_summary, dual_comparison, anomalies, version_id, error_message, created_at,
        content_hash, effective_date, effective_date_source, plan_fingerprint, approval_status, decision_log
      ) VALUES ($1, $2, $3::date, NOW(), $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9::jsonb, $10, $11, NOW(),
        $12, $13::date, $14, $15, $16, $17::jsonb)
      ON CONFLICT (marketplace, seller_account, extraction_date, content_hash) WHERE content_hash IS NOT NULL DO NOTHING
      RETURNING id, marketplace, seller_account, extraction_date, status, created_at;
    `, [...base, contentHash, record.effectiveDate || null, record.effectiveDateSource || null,
      record.planFingerprint || null, record.approvalStatus || null, JSON.stringify(record.decisionLog || [])]);
    if (res.rows[0]) return res.rows[0];
    const existing = await p.query(
      `SELECT id, marketplace, seller_account, extraction_date, status, created_at FROM rate_card_extractions
        WHERE marketplace = $1 AND seller_account = $2 AND extraction_date = $3::date AND content_hash = $4`,
      [marketplace, sellerAccount, extractionDate, contentHash]);
    // A repeat run still ran: bump extracted_at so the missed-run alert sees it.
    if (existing.rows[0]?.id != null) await p.query('UPDATE rate_card_extractions SET extracted_at = NOW() WHERE id = $1', [existing.rows[0].id]).catch(() => {});
    return { ...existing.rows[0], duplicate: true };
  } catch (err) {
    // 42703 undefined column / 42P10 no matching unique index: monitoring migration not applied yet.
    if (err.code === '42703' || err.code === '42P10') {
      try {
        const legacy = await p.query(`
          INSERT INTO rate_card_extractions (marketplace, seller_account, extraction_date, extracted_at, status, source,
            rate_cards, parameters_summary, dual_comparison, anomalies, version_id, error_message, created_at)
          VALUES ($1, $2, $3::date, NOW(), $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9::jsonb, $10, $11, NOW())
          RETURNING id, marketplace, seller_account, extraction_date, status, created_at;
        `, base);
        return legacy.rows[0];
      } catch (legacyErr) {
        if (strict) throw legacyErr;
        console.warn('[rateCardDailyValidation] saveRateCardExtraction warning:', legacyErr.message);
        return null;
      }
    }
    if (strict) throw err;
    console.warn('[rateCardDailyValidation] saveRateCardExtraction warning:', err.message);
    return null;
  }
}
