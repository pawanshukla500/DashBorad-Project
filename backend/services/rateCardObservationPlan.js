import { createHash } from 'node:crypto';
import { normalizeMarketplaceCategory } from './rateCard.js';
import { canonicalPriceCeiling, flagEffectiveChanges } from './rateCardEffectiveChanges.js';
// Explicit rc_* contract. Identifiers below are constants, never request data.
export const rateDiffFingerprint = (diffs, effectiveDate) => createHash('sha256').update(JSON.stringify({
  effectiveDate: effectiveDate || null,
  diffs: diffs.map(d => {
  const descriptor = RATE_TABLES.find(t => t.table === d.table);
  return [d.table, d.category, d.changeType, d.nextPeriodStart || null,
    d.oldRow ? [d.oldRow.id, String(d.oldRow.start_date), String(d.oldRow.end_date), normalizeObservationRow(descriptor, d.oldRow)] : null,
    d.newRow ? normalizeObservationRow(descriptor, d.newRow) : null];
  }).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
})).digest('hex');
export const RATE_TABLES = [
  { table: 'rc_commission', field: 'commissions', keys: ['brand_name', 'price_min', 'price_max'], values: ['rate'] },
  { table: 'rc_fixed_fee', field: 'fixedFees', keys: ['fulfilment_type', 'price_min', 'price_max'], values: ['rate'] },
  { table: 'rc_collection_fee', field: 'collectionFees', keys: ['fulfilment_type', 'price_min', 'price_max'], values: ['prepaid', 'postpaid', 'prepaid_type', 'postpaid_type'] },
  { table: 'rc_reverse_shipping', field: 'reverseShipping', keys: ['weight_slab', 'price_min', 'price_max'], values: ['local_fee', 'zonal_fee', 'national_fee', 'weight_min', 'weight_max', 'base_weight', 'increment_weight', 'local_additional_fee', 'zonal_additional_fee', 'national_additional_fee'] },
  { table: 'rc_pick_pack', field: 'pickPackFees', keys: ['fulfilment_type', 'weight_min', 'weight_max', 'price_min', 'price_max'], values: ['price_scope', 'rate', 'local_fee', 'zonal_fee', 'national_fee', 'base_weight', 'increment_weight', 'local_additional_fee', 'zonal_additional_fee', 'national_additional_fee'] }
];

const brand = value => !String(value || '').trim() || ['general', 'all brands'].includes(String(value).trim().toLowerCase()) ? null : String(value).trim();
// Open-ended ceilings are one band: the portal sends 10000000, older rows store 999999.
const keyValue = (key, value) => (key === 'brand_name' && value ? value.toLowerCase() : key === 'price_max' && Number(value) === 999999 ? 10000000 : value);
const categoryKey = (value, marketplace) => normalizeMarketplaceCategory(value, marketplace);
const mode = value => String(value || 'ALL').toUpperCase().replace(/[ -]/g, '_');
const decimal = (value, name, precision) => {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean' || !Number.isFinite(Number(value)) || Number(value) < 0) {
    throw new Error(`Invalid ${name}; no rates were changed.`);
  }
  return Number(Number(value).toFixed(precision));
};

function normalizeObservationIdentity(descriptor, row, observation = {}) {
  row = { ...row };
  const result = { category: categoryKey(observation.vertical || observation.category || row.category, observation.marketplace || row.marketplace) };
  if (typeof result.category !== 'string' || !result.category.trim()) throw new Error('Missing category.');
  result.price_min = decimal(row.price_min, 'price_min', 2);
  result.price_max = decimal(row.price_max, 'price_max', 2);
  if (result.price_max < result.price_min) throw new Error('Reversed price range.');
  if (descriptor.table === 'rc_commission') result.brand_name = brand(row.brand_name || observation.brand || observation.brand_name);
  if (descriptor.keys.includes('fulfilment_type')) result.fulfilment_type = mode(row.fulfilment_type);
  if (descriptor.table === 'rc_reverse_shipping') {
    if (!row.weight_slab) throw new Error('Missing reverse-shipping weight slab.');
    const weights = [...String(row.weight_slab).matchAll(/(\d+(?:\.\d+)?)\s*(kilograms?|kgs?|kg|grams?|gms?|gm|g)?/gi)];
    if (!weights.length) throw new Error('Invalid reverse-shipping weight slab.');
    const explicitUnit = weights.some(match => match[2]);
    const inheritedUnit = weights.find(match => match[2])?.[2] || 'kg';
    const parsedWeights = weights.map(match => {
      const unit = (match[2] || inheritedUnit).toLowerCase();
      const weight = Number(match[1]);
      return unit.startsWith('g') ? weight / 1000 : weight;
    });
    row.weight_min = explicitUnit ? parsedWeights[0] : (row.weight_min ?? parsedWeights[0]);
    row.weight_max = explicitUnit ? parsedWeights.at(-1) : (row.weight_max ?? parsedWeights.at(-1));
    result.weight_slab = `${decimal(row.weight_min, 'weight_min', 3)}kg-${decimal(row.weight_max, 'weight_max', 3)}kg`;
  }
  if (descriptor.table === 'rc_pick_pack') {
    row.weight_min ??= 0; row.weight_max ??= 999999;
    result.weight_min = decimal(row.weight_min, 'weight_min', 3);
    result.weight_max = decimal(row.weight_max, 'weight_max', 3);
  }
  return { row, identity: result };
}

export function normalizeObservationRow(descriptor, row, observation = {}) {
  if (row && row.price_max !== undefined && row.price_max !== null) row = { ...row, price_max: canonicalPriceCeiling(row.price_max) };
  const normalized = normalizeObservationIdentity(descriptor, row, observation);
  row = normalized.row;
  const result = normalized.identity;
  if (descriptor.table === 'rc_pick_pack') {
    row.price_scope ??= 'range';
    row.rate ??= row.local_fee;
    row.local_fee ??= row.rate; row.zonal_fee ??= row.rate; row.national_fee ??= row.rate;
  }
  if (['rc_reverse_shipping','rc_pick_pack'].includes(descriptor.table)) {
    // Legacy records describe flat fees. Missing new model columns on those
    // stored records mean no incremental component, never missing scraped data.
    const legacy = !observation.vertical && !observation.category;
    for (const key of ['base_weight','increment_weight','local_additional_fee','zonal_additional_fee','national_additional_fee']) {
      if (legacy) row[key] ??= key === 'base_weight' ? row.weight_min : 0;
    }
  }
  for (const key of descriptor.values) {
    if (key === 'price_scope') {
      if (!['all','range'].includes(row[key])) throw new Error('Invalid price scope.');
      result[key] = row[key];
    } else if (key.endsWith('_type')) {
      if (!['pct', 'flat'].includes(row[key])) throw new Error(`Invalid ${key}.`);
      result[key] = row[key];
    } else {
      const percentage = descriptor.table === 'rc_commission' || (key === 'prepaid' && row.prepaid_type === 'pct') || (key === 'postpaid' && row.postpaid_type === 'pct');
      result[key] = decimal(row[key], key, percentage ? 6 : /weight/.test(key) ? 3 : 2);
      if (percentage && result[key] > 1) throw new Error(`${key} must be a fraction between zero and one.`);
    }
  }
  return result;
}

export function validateRateObservations(observations, { marketplace, sellerAccount, complete = false, expectedVerticals = [] } = {}) {
  if (!Array.isArray(observations) || !observations.length) throw new Error('Non-empty rate observations are required.');
  const categories = new Set();
  const identities = new Map();
  for (const observation of observations) {
    if (observation.marketplace && observation.marketplace !== marketplace) throw new Error('Mixed marketplace observations are not allowed.');
    const observedAccount = observation.seller_account ?? observation.sellerAccount;
    if (sellerAccount != null && observedAccount != null &&
        (String(observedAccount).trim() || 'default') !== (String(sellerAccount).trim() || 'default')) {
      const error = new Error('Observation seller account does not match the worker job account.');
      error.code = 'SELLER_ACCOUNT_MISMATCH';
      throw error;
    }
    const category = categoryKey(observation.vertical || observation.category, marketplace);
    categories.add(category);
    if (complete && (observation.source !== 'seller_portal' ||
        !['FBF', 'NON_FBF'].every(m => observation.fulfilmentModes?.includes(m)))) {
      throw new Error('A complete Seller Hub extraction for both fulfilment modes is required.');
    }
    if (complete) {
      const evidence = Array.isArray(observation.portalEvidence) ? observation.portalEvidence : [];
      const responseHasRows = family => Boolean(family?.slabs?.asp?.length || family?.slabs?.shippingSlab?.length);
      for (const fulfilment of ['FBF', 'NON_FBF']) {
        const response = evidence.find(item => item?.fulfilment === fulfilment);
        if (!response) throw new Error('Missing ' + fulfilment + ' Seller Hub response evidence; extraction is incomplete.');
        for (const family of ['platformFee', 'closingFee', 'collectionFee', 'reverseShippingFee']) {
          if (!responseHasRows(response.fees?.[family])) {
            throw new Error('Missing ' + family + ' response evidence for ' + fulfilment + '; extraction is incomplete.');
          }
        }
        if (fulfilment === 'FBF' && !responseHasRows(response.fees?.pickAndPackFee)) {
          throw new Error('Missing FBF pick-and-pack response evidence; extraction is incomplete.');
        }
      }
    }
    for (const descriptor of RATE_TABLES) {
      const rows = observation[descriptor.field] || [];
      const required = complete;
      if (!Array.isArray(rows) || (required && !rows.length)) throw new Error(`Missing ${descriptor.field}; incomplete extractions cannot be published.`);
      for (const row of rows) {
        const normalized = normalizeObservationRow(descriptor, row, observation);
        if (complete && marketplace === 'shopsy' && descriptor.table === 'rc_commission' && normalized.rate !== 0) {
          throw new Error('Unexpected nonzero Shopsy commission; review the portal response before publication.');
        }
        const identity = JSON.stringify([descriptor.table, normalized.category, ...descriptor.keys.map(k => keyValue(k, normalized[k]))]);
        if (identities.has(identity)) {
          const previous = identities.get(identity);
          if (descriptor.table === 'rc_commission' || previous.owner === observation || previous.value !== JSON.stringify(normalized)) {
            throw new Error(`Duplicate or conflicting ${descriptor.field} identity; review the extraction.`);
          }
        } else identities.set(identity, { owner: observation, value: JSON.stringify(normalized) });
      }
    }
  }
  for (const category of expectedVerticals) if (!categories.has(categoryKey(category, marketplace))) throw new Error(`Missing configured category: ${category}.`);
}

export const rateRowIdentity = (descriptor, row) => JSON.stringify([row.category, ...descriptor.keys.map(k => keyValue(k, row[k]))]);
const identity = rateRowIdentity;
const value = (descriptor, row) => JSON.stringify(descriptor.values.map(k => row[k]));
const scope = (descriptor, row, marketplace) => JSON.stringify([categoryKey(row.category, marketplace), descriptor.table === 'rc_commission' ? keyValue('brand_name', row.brand_name) : null]);
const rawScope = (descriptor, row, marketplace) => JSON.stringify([
  categoryKey(row.category, marketplace || row.marketplace),
  descriptor.table === 'rc_commission' ? keyValue('brand_name', brand(row.brand_name)) : null
]);
const dateOnly = value => value instanceof Date ? value.toISOString().slice(0, 10) : String(value || '').slice(0, 10);
const display = (descriptor, row) => !row ? null : descriptor.table === 'rc_collection_fee'
  ? `Prepaid: ${row.prepaid} ${row.prepaid_type}, Postpaid: ${row.postpaid} ${row.postpaid_type}`
  : descriptor.table === 'rc_reverse_shipping' ? `L:₹${row.local_fee}/Z:₹${row.zonal_fee}/N:₹${row.national_fee}` : row.rate;

function calculateDiffMetrics(descriptor, changeType, oldRate, newRate, next, previousRow, newRow) {
  let diffAmount = null;
  let diffPercent = null;
  let difference = '—';
  let financialImpact = 'neutral';
  let recommendation = '';

  const numOld = (oldRate !== null && oldRate !== undefined && !isNaN(Number(oldRate))) ? Number(oldRate) : null;
  const numNew = (newRate !== null && newRate !== undefined && !isNaN(Number(newRate))) ? Number(newRate) : null;

  if (changeType === 'ADDED') {
    financialImpact = 'new_fee_introduced';
    if (numNew !== null) {
      if (descriptor.table === 'rc_commission') {
        difference = `+${(numNew * 100).toFixed(2)}%`;
        diffPercent = Number((numNew * 100).toFixed(2));
        recommendation = `Newly introduced commission rate of ${(numNew * 100).toFixed(2)}% on ${next.category}. Factor into pricing models.`;
      } else {
        difference = `+₹${numNew.toFixed(2)}`;
        diffAmount = numNew;
        recommendation = `Newly introduced ${descriptor.field} of ₹${numNew.toFixed(2)} on ${next.category}. Verify margin impact.`;
      }
    } else {
      difference = 'New fee slab';
      recommendation = `Newly introduced ${descriptor.field} for ${next.category}. Review fulfillment terms.`;
    }
  } else if (changeType === 'REMOVED') {
    financialImpact = 'fee_removed';
    if (numOld !== null) {
      if (descriptor.table === 'rc_commission') {
        difference = `-${(numOld * 100).toFixed(2)}%`;
        diffPercent = Number((-numOld * 100).toFixed(2));
        recommendation = `Commission rate of ${(numOld * 100).toFixed(2)}% removed on ${next.category}. Positive margin impact.`;
      } else {
        difference = `-₹${numOld.toFixed(2)}`;
        diffAmount = -numOld;
        recommendation = `Fee of ₹${numOld.toFixed(2)} removed on ${next.category}. Cost eliminated.`;
      }
    } else {
      difference = 'Removed';
      recommendation = `Fee slab removed on ${next.category}. Cost eliminated.`;
    }
  } else if (changeType === 'MODIFIED') {
    if (numOld !== null && numNew !== null) {
      const delta = numNew - numOld;
      const pctChange = numOld !== 0 ? (delta / numOld) * 100 : 0;
      diffAmount = Number(delta.toFixed(4));
      diffPercent = Number(pctChange.toFixed(2));

      if (descriptor.table === 'rc_commission') {
        const pp = delta * 100;
        const sign = pp > 0 ? '+' : '';
        difference = `${sign}${pp.toFixed(2)} pp (${sign}${pctChange.toFixed(1)}%)`;
        if (delta > 0) {
          financialImpact = 'cost_increase';
          recommendation = `Commission increased by ${difference} on ${next.category}. Review retail ASP to protect net margins.`;
        } else if (delta < 0) {
          financialImpact = 'cost_decrease';
          recommendation = `Commission reduced by ${difference} on ${next.category}. Direct positive impact on net realization.`;
        } else {
          difference = '0.00%';
          recommendation = 'Commission rate unchanged.';
        }
      } else {
        const sign = delta > 0 ? '+' : '';
        difference = `${sign}₹${delta.toFixed(2)} (${sign}${pctChange.toFixed(1)}%)`;
        if (delta > 0) {
          financialImpact = 'cost_increase';
          recommendation = `${descriptor.field} increased by ${difference} on ${next.category}. Will increase deductions per order.`;
        } else if (delta < 0) {
          financialImpact = 'cost_decrease';
          recommendation = `${descriptor.field} decreased by ${difference} on ${next.category}. Will reduce fulfillment deductions.`;
        } else {
          difference = '₹0.00';
          recommendation = 'Fee rate unchanged.';
        }
      }
    } else if (descriptor.table === 'rc_reverse_shipping' && previousRow && newRow) {
      const oldSum = (Number(previousRow.local_fee) || 0) + (Number(previousRow.zonal_fee) || 0) + (Number(previousRow.national_fee) || 0);
      const newSum = (Number(newRow.local_fee) || 0) + (Number(newRow.zonal_fee) || 0) + (Number(newRow.national_fee) || 0);
      const delta = newSum - oldSum;
      diffAmount = Number(delta.toFixed(2));
      const sign = delta > 0 ? '+' : '';
      difference = `${sign}₹${delta.toFixed(2)} (zones)`;
      if (delta > 0) {
        financialImpact = 'cost_increase';
        recommendation = `Reverse shipping fees increased (${difference}) on ${next.category}. Will increase deductions per return.`;
      } else if (delta < 0) {
        financialImpact = 'cost_decrease';
        recommendation = `Reverse shipping fees decreased (${difference}) on ${next.category}. Will reduce deductions per return.`;
      } else {
        difference = '₹0.00';
        financialImpact = 'neutral';
        recommendation = `Reverse shipping fee structure unchanged on ${next.category}.`;
      }
    } else if (descriptor.table === 'rc_collection_fee' && previousRow && newRow) {
      const preDelta = (Number(newRow.prepaid) || 0) - (Number(previousRow.prepaid) || 0);
      const postDelta = (Number(newRow.postpaid) || 0) - (Number(previousRow.postpaid) || 0);
      const totalDelta = preDelta + postDelta;
      difference = `Prepaid: ${preDelta > 0 ? '+' : ''}${preDelta}, Postpaid: ${postDelta > 0 ? '+' : ''}${postDelta}`;
      if (preDelta > 0 || postDelta > 0) {
        financialImpact = totalDelta >= 0 ? 'cost_increase' : 'neutral';
        recommendation = `Collection fees increased on ${next.category}. Will increase payment deductions.`;
      } else if (preDelta < 0 || postDelta < 0) {
        financialImpact = 'cost_decrease';
        recommendation = `Collection fees reduced on ${next.category}. Will reduce payment deductions.`;
      } else {
        difference = 'Unchanged';
        financialImpact = 'neutral';
        recommendation = `Collection fees unchanged on ${next.category}.`;
      }
    } else {
      difference = 'Modified';
      financialImpact = 'neutral';
      recommendation = `Rates or tiers modified for ${next.category}. Review slab structure carefully.`;
    }
  }

  return { diffAmount, diffPercent, difference, financialImpact, recommendation };
}

export async function planRateCardChanges(client, observations, { marketplace, sellerAccount, effectiveDate }) {
  validateRateObservations(observations, { marketplace, sellerAccount });
  const diffs = [];
  let unchanged = 0;
  for (const descriptor of RATE_TABLES) {
    const incoming = [...new Map(observations.flatMap(o => (o[descriptor.field] || []).map(row => normalizeObservationRow(descriptor, row, o))).map(row => [identity(descriptor, row), row])).values()];
    if (!incoming.length) continue;
    const scopes = new Set(incoming.map(row => scope(descriptor, row, marketplace)));
    const result = await client.query(`SELECT * FROM ${descriptor.table}
      WHERE marketplace = $1 AND COALESCE(NULLIF(TRIM(seller_account), ''), 'default') = $2
        AND (start_date IS NULL OR start_date <= $3) AND (end_date IS NULL OR end_date >= $3)`, [marketplace, sellerAccount, effectiveDate]);
    const existing = new Map();
    for (const raw of result.rows) {
      // Filter irrelevant legacy records before normalizing fields that may be
      // absent on an unrelated category or brand.
      if (!scopes.has(rawScope(descriptor, raw, marketplace))) continue;
      const row = normalizeObservationRow(descriptor, raw, { marketplace });
      const key = identity(descriptor, row);
      if (existing.has(key)) throw new Error(`Duplicate active ${descriptor.table} rows for ${row.category}. Publication requires database review.`);
      existing.set(key, { raw, row });
    }
    const push = (changeType, previous, row) => {
      const next = row || previous.row;
      const oldRate = display(descriptor, previous?.row), newRate = display(descriptor, row);
      const numOld = (oldRate !== null && oldRate !== undefined && !isNaN(Number(oldRate))) ? Number(oldRate) : null;
      const numNew = (newRate !== null && newRate !== undefined && !isNaN(Number(newRate))) ? Number(newRate) : null;
      const delta = (numOld !== null && numNew !== null) ? Math.abs(numOld - numNew) : 0;
      const metrics = calculateDiffMetrics(descriptor, changeType, oldRate, newRate, next, previous?.row, row);
      
      let isAnomaly = false;
      if (delta > 0) {
        if (descriptor.table === 'rc_commission') {
          isAnomaly = delta >= 0.05 || (numOld > 0 && delta / numOld >= 0.5);
        } else if (descriptor.table === 'rc_fixed_fee') {
          isAnomaly = delta >= 20 || (numOld > 0 && delta / numOld >= 0.5);
        } else {
          isAnomaly = Boolean(numOld && numOld > 0 && delta / numOld >= 0.5);
        }
      } else if (descriptor.table === 'rc_reverse_shipping' && previous?.row && row) {
        const lDelta = Math.abs((Number(row.local_fee) || 0) - (Number(previous.row.local_fee) || 0));
        const zDelta = Math.abs((Number(row.zonal_fee) || 0) - (Number(previous.row.zonal_fee) || 0));
        const nDelta = Math.abs((Number(row.national_fee) || 0) - (Number(previous.row.national_fee) || 0));
        if (Math.max(lDelta, zDelta, nDelta) >= 25) {
          isAnomaly = true;
        }
      } else if (changeType === 'ADDED') {
        if (descriptor.table === 'rc_commission' && numNew !== null && numNew >= 0.25) {
          isAnomaly = true;
        } else if (descriptor.table === 'rc_fixed_fee' && numNew !== null && numNew >= 50) {
          isAnomaly = true;
        }
      }

      diffs.push({ table: descriptor.table, category: next.category, brand_name: next.brand_name || null,
        fulfilment_type: next.fulfilment_type || null,
        slab: descriptor.table === 'rc_reverse_shipping' ? `${next.weight_slab}: ₹${next.price_min} - ₹${next.price_max}` : `₹${next.price_min} - ₹${next.price_max}`,
        changeType, oldRate, newRate,
        diffAmount: metrics.diffAmount,
        diffPercent: metrics.diffPercent,
        difference: metrics.difference,
        financialImpact: metrics.financialImpact,
        recommendation: metrics.recommendation,
        anomaly: isAnomaly,
        oldRow: previous?.raw || null, newRow: row || null, details: `${changeType}: ${descriptor.field} for ${next.category}` });
    };
    for (const row of incoming) {
      const key = identity(descriptor, row), previous = existing.get(key);
      if (!previous) push('ADDED', null, row);
      else if (value(descriptor, row) !== value(descriptor, previous.row)) push('MODIFIED', previous, row);
      else unchanged++;
      existing.delete(key);
    }
    for (const previous of existing.values()) push('REMOVED', previous, null);

    const changedRows = diffs.filter(diff => diff.table === descriptor.table && diff.newRow);
    if (changedRows.length) {
      const future = await client.query(`SELECT * FROM ${descriptor.table}
        WHERE marketplace = $1 AND COALESCE(NULLIF(TRIM(seller_account), ''), 'default') = $2
          AND start_date > $3`, [marketplace, sellerAccount, effectiveDate]);
      const priceKeys = ['price_min', 'price_max'];
      const dimKeys = descriptor.keys.filter(key => !priceKeys.includes(key));
      for (const diff of changedRows) {
        const targetScope = scope(descriptor, diff.newRow, marketplace);
        // A retroactive row must also stop before a later period whose slab overlaps
        // its price range, even when that slab is keyed differently (a 501-800 band
        // inserted for 1 Nov must not stay open beside a 9 Dec 0-10000000 slab).
        const nextPeriod = (future.rows || []).filter(raw => {
          if (!(dateOnly(raw.start_date) > effectiveDate) || rawScope(descriptor, raw, marketplace) !== targetScope) return false;
          const futureRow = normalizeObservationIdentity(descriptor, raw, { marketplace }).identity;
          return dimKeys.every(key => keyValue(key, futureRow[key]) === keyValue(key, diff.newRow[key])) &&
            Number(futureRow.price_min) <= Number(diff.newRow.price_max) &&
            Number(diff.newRow.price_min) <= Number(futureRow.price_max);
        }).map(raw => dateOnly(raw.start_date)).sort()[0] || null;
        diff.nextPeriodStart = nextPeriod;
      }
    }
  }
  flagEffectiveChanges(diffs, { canonicalCategory: value => categoryKey(value, marketplace) });
  return { hasChanges: diffs.length > 0, diffCount: diffs.length, effectiveDate, diffs, fingerprint: rateDiffFingerprint(diffs, effectiveDate),
    summary: { added: diffs.filter(d => d.changeType === 'ADDED').length,
      modified: diffs.filter(d => d.changeType === 'MODIFIED').length,
      removed: diffs.filter(d => d.changeType === 'REMOVED').length, unchanged,
      anomalies: diffs.filter(d => d.anomaly).length,
      costIncreases: diffs.filter(d => d.financialImpact === 'cost_increase').length,
      costDecreases: diffs.filter(d => d.financialImpact === 'cost_decrease').length,
      totalChecked: diffs.length + unchanged } };
}
