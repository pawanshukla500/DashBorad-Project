import { describe, it, expect } from 'vitest';
import {
  compileDailyValidationReport, detectExtractionAnomalies, extractionContentHash, PARTIAL_EXTRACTION_MISSING_RATIO,
} from '../services/rateCardDailyValidation.js';
import * as desktopValidation from '../../desktop/rateCardDailyValidation.js';
import { validateExtractionCompleteness } from '../services/rateCardDailyValidation.js';
import { parsePortalRateSnapshot } from '../../desktop/portalRates.js';
import { normalizeScrapedCards } from '../../desktop/scrapeResults.js';
import { rateFixture } from '../../desktop/tests/fixtures/portalRateFixture.js';
import { adminAlertDedupeKey, alertEventType, anomalyFromDiff, buildAdminAlert, slimAlert } from '../services/rateCardAlerts.js';
import { rateCardAccessGuard } from '../utils/authMiddleware.js';

const card = (category, over = {}) => ({
  marketplace: 'flipkart', category, brand: 'Youthnic', effectiveDate: '2026-11-04',
  commissions: [{ price_min: 0, price_max: 500, rate: 0.12 }, { price_min: 500, price_max: 9999, rate: 0.15 }],
  fixedFees: [{ fulfilment_type: 'FBF', price_min: 0, price_max: 500, rate: 15 }],
  reverseShipping: [{ weight_slab: '0-0.5kg', price_min: 0, price_max: 500, local_fee: 20, zonal_fee: 30, national_fee: 40 }],
  collectionFees: [{ fulfilment_type: 'All', price_min: 0, price_max: 500, prepaid: 0.02, postpaid: 0.02, prepaid_type: 'pct', postpaid_type: 'pct' }],
  pickPackFees: [{ fulfilment_type: 'FBF', weight_min: 0, weight_max: 0.5, price_min: 0, price_max: 500, rate: 15 }],
  ...over,
});
const previousRun = (cards, date = '2026-11-02') => ({ extraction_date: date, rate_cards: cards });
const rsDiff = { table: 'rc_reverse_shipping', type: 'reverse_shipping', category: 'kurta', slab: '0-0.5kg: ₹0 - ₹500', changeType: 'MODIFIED',
  oldRate: 'L:₹20/Z:₹30/N:₹40', newRate: 'L:₹50/Z:₹30/N:₹40', difference: '+₹30.00 (zones)', diffAmount: 30, diffPercent: null, anomaly: true };

describe('effective date provenance', () => {
  it('flags changes whose effective date is only the run date, never silently assuming it', () => {
    const undocumented = detectExtractionAnomalies({}, [rsDiff], { currentDate: '2026-11-04' });
    expect(undocumented.anomalies.map(a => a.type)).toContain('effective_date_unverified');
    expect(undocumented.effectiveDateSource).toBe('unknown');
    expect(undocumented.autoUpdatable).toBe(false);
  });

  it('an observed run date is recorded as such and a rate change is applied automatically', () => {
    const observed = detectExtractionAnomalies({}, [{ ...rsDiff, anomaly: false }], { currentDate: '2026-11-04', effectiveDate: '2026-11-04', effectiveDateSource: 'observed' });
    expect(observed.anomalies.map(a => a.type)).not.toContain('effective_date_unverified');
    expect(observed.requiresAdminApproval).toBe(false);
    expect(observed.autoUpdatable).toBe(true);
  });

  it('accepts a marketplace-documented date and has nothing to flag when nothing changed', () => {
    const documented = detectExtractionAnomalies({}, [{ ...rsDiff, anomaly: false, diffAmount: 3 }], { currentDate: '2026-11-04', effectiveDate: '2026-11-01' });
    expect(documented.anomalies.map(a => a.type)).not.toContain('effective_date_unverified');
    expect(detectExtractionAnomalies({}, [], { currentDate: '2026-11-04' }).anomalies).toEqual([]);
  });

  it('a change with no date at all is held for an administrator', () => {
    const result = detectExtractionAnomalies({}, [{ ...rsDiff, anomaly: false }], { currentDate: '2026-11-04', effectiveDate: '2026-11-04', effectiveDateSource: 'unknown' });
    expect(result.anomalies.map(a => a.type)).toContain('effective_date_unverified');
  });
});

describe('partial extraction vs real removal', () => {
  const full = [card('kurta'), card('saree'), card('lehenga')];
  it('treats a run missing a large share of previously validated parameters as incomplete', () => {
    const report = compileDailyValidationReport({ currentCards: [card('kurta')], previousExtractionRecord: previousRun(full), options: { currentDate: '2026-11-04' } });
    expect(report.validationStatus).toBe('incomplete_extraction');
    expect(report.partialExtraction.suspected).toBe(true);
    expect(report.partialExtraction.ratio).toBeGreaterThanOrEqual(PARTIAL_EXTRACTION_MISSING_RATIO);
    expect(report.autoUpdatable).toBe(false);
  });

  it('a category-limited run is compared only on its own categories', () => {
    const report = compileDailyValidationReport({ currentCards: [card('kurta')], previousExtractionRecord: previousRun(full), options: { currentDate: '2026-11-04', scopedRun: true } });
    expect(report.partialExtraction.suspected).toBe(false);
    expect(report.vsPreviousExtraction.missingParameters).toEqual([]);
  });

  it('a brand-limited run does not treat other brands\' commissions in the same category as removed', () => {
    const youthnic = card('kurta', { brand: 'Youthnic' });
    const sangria = card('kurta', { brand: 'Sangria', fixedFees: [], reverseShipping: [], collectionFees: [], pickPackFees: [] });
    const previous = previousRun([youthnic, sangria, card('saree'), card('lehenga')]);
    const scoped = compileDailyValidationReport({ currentCards: [youthnic], previousExtractionRecord: previous, options: { currentDate: '2026-11-04', scopedRun: true, effectiveDate: '2026-11-01' } });
    expect(scoped.vsPreviousExtraction.missingParameters).toEqual([]);
    expect(scoped.partialExtraction.suspected).toBe(false);
    const unscoped = compileDailyValidationReport({ currentCards: [youthnic], previousExtractionRecord: previous, options: { currentDate: '2026-11-04', effectiveDate: '2026-11-01' } });
    expect(unscoped.vsPreviousExtraction.missingParameters.length).toBeGreaterThan(0);
  });

  it('a few vanished slabs are a flagged removal, not an incomplete run', () => {
    const trimmed = card('kurta', { commissions: [{ price_min: 0, price_max: 500, rate: 0.12 }] });
    const report = compileDailyValidationReport({ currentCards: [trimmed, card('saree'), card('lehenga')], previousExtractionRecord: previousRun(full), options: { currentDate: '2026-11-04', effectiveDate: '2026-11-01' } });
    expect(report.partialExtraction.suspected).toBe(false);
    expect(report.anomalies.map(a => a.type)).toContain('missing_parameters_anomaly');
  });
});

describe('content hash identifies a repeat run by its fees only', () => {
  it('ignores volatile card metadata and ordering, but not fee values or run scope', () => {
    const a = [card('kurta'), card('saree')];
    const volatile = [card('saree', { order_count: 99, sample_sku: 'SKU-NEW', effectiveDate: '2026-11-09' }), card('kurta', { order_count: 7 })];
    expect(extractionContentHash(volatile)).toBe(extractionContentHash(a));
    const changed = [card('kurta', { reverseShipping: [{ weight_slab: '0-0.5kg', price_min: 0, price_max: 500, local_fee: 21, zonal_fee: 30, national_fee: 40 }] }), card('saree')];
    expect(extractionContentHash(changed)).not.toBe(extractionContentHash(a));
    expect(extractionContentHash(a, 'scoped')).not.toBe(extractionContentHash(a));
  });

  it('the desktop copy of the validation engine stays in lock-step with the backend', () => {
    const cards = [card('kurta'), card('saree')];
    expect(desktopValidation.extractionContentHash(cards)).toBe(extractionContentHash(cards));
    const options = { currentDate: '2026-11-04', effectiveDate: '2026-11-01' };
    const strip = report => JSON.parse(JSON.stringify({ ...report, timestamp: null }));
    const args = { currentCards: [card('kurta')], previousExtractionRecord: previousRun(cards), options };
    expect(strip(desktopValidation.compileDailyValidationReport(args))).toEqual(strip(compileDailyValidationReport(args)));
  });
});

describe('table and format checks of extracted rows (both copies)', () => {
  // Every case runs through the backend and the desktop copy, which must agree word for word.
  const check = cards => {
    const backend = validateExtractionCompleteness(cards);
    expect(desktopValidation.validateExtractionCompleteness(cards)).toEqual(backend);
    return backend;
  };
  const errorsFor = over => check([card('kurta', over)]).errors;
  const realCards = () => normalizeScrapedCards(['kurta', 'saree'].flatMap(vertical => ['FBF', 'NON_FBF'].map(fulfilment =>
    parsePortalRateSnapshot(rateFixture(fulfilment), { vertical, marketplace: 'flipkart', fulfilment, effectiveDate: '2026-10-30', portalVertical: vertical }))));

  it('passes real Seller Hub extractions (open-ended ₹10,000,000 and all-price pick & pack slabs) with no errors or warnings', () => {
    expect(check(realCards())).toMatchObject({ valid: true, errors: [], warnings: [] });
  });

  it('rejects an empty or inverted price slab', () => {
    expect(errorsFor({ commissions: [{ price_min: 500, price_max: 500, rate: 0.12 }] })).toEqual([expect.stringMatching(/commissions row 1: price slab ₹500 - ₹500 is empty/)]);
    expect(errorsFor({ fixedFees: [{ fulfilment_type: 'FBF', price_min: 900, price_max: 100, rate: 15 }] })).toEqual(['Card #1 (kurta) fixedFees row 1: price_min must be ≤ price_max']);
  });

  it('allows an open-ended top slab', () => {
    expect(errorsFor({ commissions: [{ price_min: 0, price_max: 500, rate: 0.12 }, { price_min: 500, price_max: null, rate: 0.15 }] })).toEqual([]);
  });

  it('rejects overlapping slabs within a group, but not across groups', () => {
    expect(errorsFor({ commissions: [{ price_min: 0, price_max: 1000, rate: 0.12 }, { price_min: 300, price_max: 400, rate: 0.15 }, { price_min: 1000, price_max: 2000, rate: 0.1 }] }))
      .toEqual(['Card #1 (kurta) commissions: price slabs ₹0 - ₹1000 and ₹300 - ₹400 overlap.']);
    const fixed = (fulfilment_type, rate) => ({ fulfilment_type, price_min: 0, price_max: 500, rate });
    expect(errorsFor({ fixedFees: [fixed('FBF', 15), fixed('NON_FBF', 12)] })).toEqual([]);
    expect(errorsFor({ fixedFees: [fixed('FBF', 15), fixed('FBF', 12)] })).toEqual(['Card #1 (kurta) fixedFees [FBF]: price slabs ₹0 - ₹500 and ₹0 - ₹500 overlap.']);
    const rs = weight_slab => ({ weight_slab, price_min: 0, price_max: 500, local_fee: 20, zonal_fee: 30, national_fee: 40 });
    expect(errorsFor({ reverseShipping: [rs('0-0.5kg'), rs('0.5-1kg')] })).toEqual([]);
    const pp = (weight_min, weight_max, price_min, price_max) => ({ fulfilment_type: 'FBF', weight_min, weight_max, price_min, price_max, rate: 15 });
    expect(errorsFor({ pickPackFees: [pp(0, 0.5, 0, 500), pp(0.5, 1, 0, 500)] })).toEqual([]);
    expect(errorsFor({ pickPackFees: [pp(0, 0.5, 0, 500), pp(0, 0.5, 400, 900)] })).toEqual([expect.stringMatching(/pickPackFees \[FBF 0-0.5kg\]: .* overlap/)]);
  });

  it('rejects an exact duplicate row once, without also calling it an overlap', () => {
    const row = { fulfilment_type: 'All', price_min: 0, price_max: 500, prepaid: 0.02, postpaid: 10, prepaid_type: 'pct', postpaid_type: 'flat' };
    expect(errorsFor({ collectionFees: [row, { ...row }] })).toEqual(['Card #1 (kurta) collectionFees row 2 duplicates an earlier row.']);
  });

  it('rejects values outside the database columns: negatives, overflow, and percentages above 1', () => {
    expect(errorsFor({ fixedFees: [{ fulfilment_type: 'FBF', price_min: 0, price_max: 500, rate: -1 }] })).toContain('Card #1 (kurta) fixedFees row 1: rate must be a non-negative number');
    expect(errorsFor({ commissions: [{ price_min: -5, price_max: 1e11, rate: 0.12 }] })).toEqual([
      'Card #1 (kurta) commissions row 1: price_min must be 0 or more', expect.stringMatching(/commissions row 1: price_max must be below/)]);
    expect(errorsFor({ collectionFees: [{ price_min: 0, price_max: 500, prepaid: 2, postpaid: 120, prepaid_type: 'pct', postpaid_type: 'flat' }] })).toEqual([
      expect.stringMatching(/postpaid must be below 100 \(the most its column can hold\)/), expect.stringMatching(/prepaid 2 is a percentage above 1/)]);
    expect(errorsFor({ reverseShipping: [{ weight_slab: '0-0.5kg', price_min: 0, price_max: 500, local_fee: 'abc', zonal_fee: 30, national_fee: 40 }] }))
      .toContain('Card #1 (kurta) reverseShipping row 1: local_fee must be a non-negative number');
  });

  it('rejects a collection fee type other than pct or flat', () => {
    expect(errorsFor({ collectionFees: [{ price_min: 0, price_max: 500, prepaid: 0.02, postpaid: 0.02, prepaid_type: 'PERCENT', postpaid_type: 'pct' }] }))
      .toEqual(['Card #1 (kurta) collectionFees row 1: prepaid_type must be "pct" or "flat"']);
  });

  it('requires every fee table on a Seller Hub card, and pick & pack only when FBF was extracted', () => {
    const portal = over => errorsFor({ source: 'seller_portal', ...over });
    expect(portal({ fixedFees: [], reverseShipping: undefined })).toEqual([
      'Card #1 (kurta) is missing the required fixedFees table.', 'Card #1 (kurta) is missing the required reverseShipping table.']);
    expect(portal({ pickPackFees: [] })).toEqual([]);
    expect(portal({ pickPackFees: [], fulfilmentModes: ['FBF', 'NON_FBF'] })).toEqual(['Card #1 (kurta) is missing the required pickPackFees table.']);
  });

  it('accepts published cards that split one category across a brand commissions card and a General fees card', () => {
    // Shape of desktop/rateCardService.js buildBrandRateCardSet: commissions per brand, other fees on 'General'.
    const published = { source: 'published_database', fixedFees: [], collectionFees: [], reverseShipping: [], pickPackFees: [] };
    const { commissions, fixedFees, collectionFees, reverseShipping } = card('kurta');
    expect(check([
      card('kurta', { ...published, brand: 'All brands', commissions }),
      card('kurta', { ...published, brand: 'General', commissions: [], fixedFees, collectionFees, reverseShipping }),
    ])).toMatchObject({ valid: true, errors: [] });
    // Row checks still apply to every card.
    expect(errorsFor({ ...published, commissions: [{ price_min: 0, price_max: 500, rate: 0.12 }, { price_min: 0, price_max: 500, rate: 0.12 }] }))
      .toEqual(['Card #1 (kurta) commissions row 2 duplicates an earlier row.']);
  });

  it('warns about a gap between slabs, but not a shared bound or a ₹1 step; warnings never invalidate', () => {
    const result = check([card('kurta', { commissions: [{ price_min: 0, price_max: 300, rate: 0.1 }, { price_min: 301, price_max: 500, rate: 0.1 }, { price_min: 500, price_max: 800, rate: 0.1 }, { price_min: 1000, price_max: 2000, rate: 0.1 }] })]);
    expect(result).toMatchObject({ valid: true, errors: [], warnings: ['Card #1 (kurta) commissions: no slab covers prices between ₹800 and ₹1000.'] });
    expect(compileDailyValidationReport({ currentCards: [card('kurta', { commissions: [{ price_min: 0, price_max: 300, rate: 0.1 }, { price_min: 1000, price_max: 2000, rate: 0.1 }] })], previousExtractionRecord: null })
      .completeness.warnings).toHaveLength(1);
  });

  it('a card with overlapping slabs makes the whole report an incomplete extraction', () => {
    const report = compileDailyValidationReport({ currentCards: [card('kurta', { commissions: [{ price_min: 0, price_max: 600, rate: 0.12 }, { price_min: 500, price_max: 999, rate: 0.15 }] })],
      previousExtractionRecord: null, options: { currentDate: '2026-11-04', effectiveDate: '2026-11-01' } });
    expect(report.validationStatus).toBe('incomplete_extraction');
    expect(report.requiresAdminApproval).toBe(true);
  });
});

describe('admin alerts', () => {
  const base = { marketplace: 'flipkart', sellerAccount: 'default', extractionDate: '2026-11-04', effectiveDate: '2026-11-01', effectiveDateSource: 'documented',
    validationStatus: 'anomalies_detected', anomalies: [anomalyFromDiff(rsDiff)], changes: [rsDiff], requiresApproval: true, previousVersionName: 'rc-flipkart-v1', proposedVersionName: 'Pending approval' };

  it('names marketplace, run date, fee/slab, old/new, absolute and percentage difference, effective date, version and approval status', () => {
    const percent = { ...rsDiff, oldRate: 0.12, newRate: 0.18, diffAmount: 0.06, diffPercent: 50, type: 'commission', table: 'rc_commission', slab: '₹0 - ₹500' };
    const alert = slimAlert({ ...base, changes: [rsDiff, percent] });
    const { subject, text, html, eventType } = buildAdminAlert(alert);
    expect(eventType).toBe('rate_anomaly_detected');
    expect(subject).toContain('FLIPKART');
    for (const needle of ['L:₹20/Z:₹30/N:₹40', 'L:₹50/Z:₹30/N:₹40', '0-0.5kg', '+30.00', '+50.00%', '2026-11-04', '2026-11-01', 'rc-flipkart-v1', 'Requires administrator approval']) {
      expect(html + text).toContain(needle);
    }
  });

  it('summarises the estimated 30-day impact (total and top 3 changes) and the validation warnings', () => {
    const items = [
      { type: 'commission', category: 'kurta', slab: '₹0 - ₹500', basis: 'orders', ordersLast30Days: 120, estimatedMonthlyImpact: 1200 },
      { type: 'fixed_fee', category: 'kurta', slab: '₹0 - ₹500', basis: 'orders', ordersLast30Days: 120, estimatedMonthlyImpact: -240 },
      { type: 'reverse_shipping', category: 'kurta', slab: '0kg-0.5kg: ₹0 - ₹500', basis: 'returns', ordersLast30Days: 4, estimatedMonthlyImpact: 116 },
      { type: 'collection_fee', category: 'kurta', slab: '₹0 - ₹500', basis: 'orders', ordersLast30Days: 120, estimatedMonthlyImpact: 12 },
    ];
    const alert = slimAlert({ ...base, impact: { available: true, windowDays: 30, totalEstimatedMonthlyImpact: 1088, items },
      validationWarnings: ['Card #1 (kurta) commissions: no slab covers prices between ₹800 and ₹1000.'] });
    expect(alert.impact.top.map(t => t.type)).toEqual(['commission', 'fixed_fee', 'reverse_shipping']);
    const { text, html } = buildAdminAlert(alert);
    for (const out of [text, html]) {
      expect(out).toContain('Estimated impact (last 30 days of orders)');
      expect(out).toContain('+₹1,088.00/month');
      expect(out).toContain('commission kurta [₹0 - ₹500]: +₹1,200.00/month on 120 orders');
      expect(out).toContain('−₹240.00/month');
      expect(out).toContain('4 returns (local fee, estimate)');
      expect(out).not.toContain('collection_fee kurta');
      expect(out).toContain('Validation warnings (1)');
      expect(out).toContain('no slab covers prices between ₹800 and ₹1000');
    }
    // The pipeline stores at most 50 warnings; the alert shows the real total it passes.
    const capped = slimAlert({ ...base, validationWarnings: Array.from({ length: 50 }, (_, i) => `gap ${i}`), warningCount: 73 });
    expect(capped.warningCount).toBe(73);
    expect(buildAdminAlert(capped).text).toContain('Validation warnings (73)');
    // No analysis (or a failed one) adds nothing.
    expect(buildAdminAlert(slimAlert({ ...base, impact: { available: false } })).text).not.toContain('Estimated impact');
    // The impact summary is derived from the change list: it never makes the same change look new.
    expect(adminAlertDedupeKey(alert, 'email')).toBe(adminAlertDedupeKey(slimAlert(base), 'email'));
  });

  it('says plainly when the effective date is not documented and escapes markup', () => {
    const alert = slimAlert({ ...base, effectiveDateSource: 'unknown', anomalies: [{ type: 'x', reason: '<script>alert(1)</script>' }] });
    const { html, text } = buildAdminAlert(alert);
    expect(text).toContain('not documented');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('classifies failures, anomalies, pending changes and applied changes', () => {
    expect(alertEventType(slimAlert({ ...base, error: 'login expired', anomalies: [] }))).toBe('extraction_failed');
    expect(alertEventType(slimAlert(base))).toBe('rate_anomaly_detected');
    expect(alertEventType(slimAlert({ ...base, anomalies: [] }))).toBe('rate_card_pending_approval');
    expect(alertEventType(slimAlert({ ...base, anomalies: [], autoApplied: true }))).toBe('rate_card_updated');
  });

  it('deduplicates the same change across days and unverified dates, but not a different change, channel or failure day', () => {
    const key = (data, channel = 'email') => adminAlertDedupeKey(slimAlert(data), channel);
    const unverified = { ...base, effectiveDateSource: 'unknown', effectiveDate: '2026-11-04' };
    expect(key({ ...unverified, effectiveDate: '2026-11-05', extractionDate: '2026-11-05' })).toBe(key(unverified));
    expect(key({ ...base, extractionDate: '2026-11-09' })).toBe(key(base));
    expect(key(base, 'whatsapp')).not.toBe(key(base));
    expect(key({ ...base, changes: [{ ...rsDiff, newRate: 'L:₹60/Z:₹30/N:₹40' }] })).not.toBe(key(base));
    const failure = { ...base, anomalies: [], changes: [], error: 'login expired' };
    expect(key({ ...failure, extractionDate: '2026-11-05' })).not.toBe(key(failure));
    expect(key(failure)).toBe(key(failure));
  });
});

describe('access control', () => {
  const run = (method, path, role) => {
    const req = { method, path, user: { role } };
    let status = 200;
    const res = { status(code) { status = code; return this; }, json() { return this; } };
    rateCardAccessGuard(req, res, () => {});
    return status;
  };
  it('only admins may process, approve, reject, roll back or retry; anyone may read the audit trail', () => {
    for (const path of ['/daily-validation/process', '/daily-validation/12/approve', '/daily-validation/12/reject', '/notifications/retry', '/versions/3/rollback']) {
      expect(run('POST', path, 'operator')).toBe(403);
      expect(run('POST', path, 'viewer')).toBe(403);
    }
    expect(run('GET', '/daily-validation/runs', 'viewer')).toBe(200);
  });
});
