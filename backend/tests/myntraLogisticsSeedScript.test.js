import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildSeedInput, checksumFor, parseSeedArgs } from '../scripts/seed_myntra_logistics.js';

// The CLI is the capture-to-seed glue: captured PDF/text -> parser ->
// verified seed writer. These tests pin its pure pieces (args, checksum,
// parse gating); the writer itself is covered by myntraLogisticsSeed.test.js
// and the PostgreSQL schema suite.
const CLEAN_TEXT = [
  'Reverse Logistics',
  'Level 1 106 127 182 10',
  'Pick & Pack',
  'Level 1 17',
  'Forward Logistic (Only applicable for M-Now Orders)',
  'Level 1 48 48 48',
].join('\n');

describe('seed_myntra_logistics CLI', () => {
  it('parses required flags, optional period end and dry-run', () => {
    expect(parseSeedArgs(['--account', 'myntra_vb', '--seller-id', '10708', '--from', '2026-04-13', '--dry-run', 'card.pdf']))
      .toMatchObject({ file: 'card.pdf', account: 'myntra_vb', sellerId: '10708', from: '2026-04-13', to: null, dryRun: true });
    expect(parseSeedArgs(['--account', 'myntra_ej', '--seller-id', '45833', '--from', '2026-04-13', '--to', '2026-10-31', 'card.txt']).to)
      .toBe('2026-10-31');
  });

  it('refuses to run without the account, seller id, start date or file', () => {
    expect(() => parseSeedArgs(['--seller-id', '10708', '--from', '2026-04-13', 'card.pdf'])).toThrow(/--account/);
    expect(() => parseSeedArgs(['--account', 'myntra_vb', '--from', '2026-04-13', 'card.pdf'])).toThrow(/--seller-id/);
    expect(() => parseSeedArgs(['--account', 'myntra_vb', '--seller-id', '10708', 'card.pdf'])).toThrow(/--from/);
    expect(() => parseSeedArgs(['--account', 'myntra_vb', '--seller-id', '10708', '--from', '2026-04-13'])).toThrow(/file/);
  });

  it('builds the seed input from parsed capture text and counts the tables', () => {
    const meta = {
      sellerAccount: 'myntra_vb', verifiedSellerId: '10708',
      effectiveFrom: '2026-04-13', effectiveTo: null,
      sourceTitle: 'Logistics & Other Charges Rate Card', sourcePage: null, sourceChecksum: 'abc123',
    };
    const { input, unparsedLevelLines } = buildSeedInput(CLEAN_TEXT, meta);
    expect(unparsedLevelLines).toBe(0);
    expect(input).toMatchObject({ sellerAccount: 'myntra_vb', verifiedSellerId: '10708', effectiveFrom: '2026-04-13', sourceChecksum: 'abc123' });
    expect(input.reverse).toEqual([{ level: 'Level 1', L: '106', Z: '127', N: '182', remarks: '10' }]);
    expect(input.forward).toHaveLength(1);
    expect(input.pickPack).toEqual([{ level: 'Level 1', amount: '17', remarks: null }]);
  });

  it('surfaces unparsed level lines so a partial extraction never seeds silently', () => {
    const broken = ['Reverse Logistics', 'Level 1 106 127 182', 'Level broken row'].join('\n');
    const { unparsedLevelLines } = buildSeedInput(broken, { sellerAccount: 'myntra_vb', verifiedSellerId: '10708', effectiveFrom: '2026-04-13' });
    expect(unparsedLevelLines).toBe(1);
  });

  it('checksums the capture file bytes for provenance', () => {
    const bytes = Buffer.from('capture-bytes');
    expect(checksumFor(bytes)).toBe(createHash('sha256').update(bytes).digest('hex'));
  });
});
