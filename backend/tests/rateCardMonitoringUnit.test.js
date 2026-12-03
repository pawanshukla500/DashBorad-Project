import { describe, it, expect } from 'vitest';
import {
  compileDailyValidationReport, detectExtractionAnomalies, extractionContentHash, PARTIAL_EXTRACTION_MISSING_RATIO,
} from '../services/rateCardDailyValidation.js';
import * as desktopValidation from '../../desktop/rateCardDailyValidation.js';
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

  it('accepts a marketplace-documented date and has nothing to flag when nothing changed', () => {
    const documented = detectExtractionAnomalies({}, [{ ...rsDiff, anomaly: false, diffAmount: 3 }], { currentDate: '2026-11-04', effectiveDate: '2026-11-01' });
    expect(documented.anomalies.map(a => a.type)).not.toContain('effective_date_unverified');
    expect(detectExtractionAnomalies({}, [], { currentDate: '2026-11-04' }).anomalies).toEqual([]);
  });

  it('an explicit non-documented source still requires admin verification', () => {
    const result = detectExtractionAnomalies({}, [{ ...rsDiff, anomaly: false }], { currentDate: '2026-11-04', effectiveDate: '2026-11-04', effectiveDateSource: 'extraction_date' });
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
