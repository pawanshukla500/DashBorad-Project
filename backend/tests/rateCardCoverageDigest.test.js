import { describe, expect, it } from 'vitest';
import { alertEventType, buildAdminAlert, slimAlert, sweepCoverageDigest } from '../services/rateCardAlerts.js';

function mockPool() {
  const inserts = [];
  return {
    inserts,
    async query(sql, params) {
      if (sql.includes('INSERT INTO rate_card_notification_log')) {
        inserts.push(sql);
        return { rows: [{ id: inserts.length }] };
      }
      if (sql.includes("marketplace <> 'amazon'")) {
        return { rows: [{ marketplace: 'flipkart', account: 'default' }] };
      }
      if (sql.includes('SELECT DISTINCT category FROM orders')) {
        return { rows: [{ category: 'Kurta' }, { category: 'Gown' }, { category: 'Saree' }, { category: 'Shopsy_Fabric' }] };
      }
      if (sql.includes('COUNT(*)')) {
        return { rows: [{ c: sql.includes('rc_collection_fee') ? 0 : 1 }] };
      }
      if (sql.includes('SELECT category, start_date')) {
        if (params?.[0] === 'shopsy') return { rows: [] };
        return sql.includes('rc_pick_pack')
          ? { rows: [
              { category: 'Kurta', start_date: '2026-01-01' },
              { category: 'kurta', start_date: '2026-02-01' },
            ] }
          : { rows: [] };
      }
      if (sql.includes('SELECT DISTINCT category FROM')) {
        if (params?.[0] === 'shopsy') return { rows: [{ category: 'shopsy_fabric' }] };
        // Commission: kurta on the account, gown only on the default fallback
        // account the loader also prices from — gown must NOT be a gap.
        return sql.includes('rc_commission')
          ? { rows: [{ category: 'kurta' }, { category: 'gown' }] }
          : { rows: [{ category: 'kurta' }, { category: 'gown' }, { category: 'saree' }] };
      }
      return { rows: [] };
    },
  };
}

describe('coverage digest sweep', () => {
  it('groups gaps per account, flags overlaps, queues one digest, and runs once per day', async () => {
    const pool = mockPool();
    const anomalies = await sweepCoverageDigest(pool);
    expect(anomalies).toHaveLength(2);
    expect(anomalies[0]).toMatchObject({ type: 'coverage_gap' });
    // Raw basis: 'Saree' sold, only 'sari' rows exist — a real SQL-join gap.
    expect(anomalies[0].reason).toContain('flipkart (default) commission: no active rate for saree');
    expect(anomalies[0].reason).not.toContain('gown');
    expect(anomalies[0].reason).not.toContain('shopsy_fabric');
    expect(anomalies[1]).toMatchObject({ type: 'overlap' });
    expect(anomalies[1].reason).toContain('flipkart (default) pick_pack kurta: 2 open periods overlap');
    // One outbox row per channel (email + whatsapp).
    expect(pool.inserts).toHaveLength(2);
    // Same-day second sweep is a no-op.
    expect(await sweepCoverageDigest(pool)).toEqual([]);
    expect(pool.inserts).toHaveLength(2);
  });

  it('renders digest alerts with their own event type and subject', () => {
    const alert = slimAlert({
      marketplace: 'all', sellerAccount: 'all', extractionDate: '2026-12-12', effectiveDate: '2026-12-12',
      validationStatus: 'coverage_digest', requiresApproval: false, autoApplied: false,
      anomalies: [{ type: 'coverage_gap', severity: 'high', reason: 'flipkart (default) commission: no active rate for gown.' }],
      changes: [],
    });
    expect(alertEventType(alert)).toBe('coverage_digest');
    const message = buildAdminAlert(alert);
    expect(message.subject).toContain('[DIGEST]');
    expect(message.text).toContain('no active rate for gown');
    expect(message.text).toContain('informational, nothing applied');
  });
});
