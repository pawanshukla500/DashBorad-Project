import { describe, expect, it } from 'vitest';
import { decisionContentHash, extractionContentHash, repeatRunOf } from '../services/rateCardDailyValidation.js';
import { parsePortalRateSnapshot } from '../../desktop/portalRates.js';
import { normalizeScrapedCards } from '../../desktop/scrapeResults.js';
import { rateFixture } from '../../desktop/tests/fixtures/portalRateFixture.js';

const cards = normalizeScrapedCards(['FBF', 'NON_FBF'].map(fulfilment => parsePortalRateSnapshot(rateFixture(fulfilment), {
  vertical: 'kurta', marketplace: 'flipkart', fulfilment, effectiveDate: '2026-12-07', portalVertical: 'kurta' })));
const RULE = 'full|rule-3';
const prior = (plan, content = decisionContentHash(cards, RULE, plan)) => ({ id: 1, status: 'published', content_hash: content, plan_fingerprint: plan });

describe('a repeat of the same fees is the same run only while the active card decides it the same way', () => {
  it('matches the run decided against the same comparison', () => {
    expect(repeatRunOf([prior('P1')], { cards, discriminator: RULE, planFingerprint: 'P1', planHasChanges: true })).toMatchObject({ id: 1 });
  });

  it('is a new decision once the active card has changed since that run', () => {
    expect(repeatRunOf([prior('P1')], { cards, discriminator: RULE, planFingerprint: 'P2', planHasChanges: true })).toBeNull();
  });

  it('a repeat with nothing left to change matches the run that applied the change', () => {
    expect(repeatRunOf([prior('P1')], { cards, discriminator: RULE, planFingerprint: 'P0', planHasChanges: false })).toMatchObject({ id: 1 });
  });

  it('a run decided under an older rule does not identify a repeat', () => {
    const older = prior('', extractionContentHash(cards, 'full|rule-2'));
    expect(repeatRunOf([older], { cards, discriminator: RULE, planFingerprint: 'P0', planHasChanges: false })).toBeNull();
  });
});
