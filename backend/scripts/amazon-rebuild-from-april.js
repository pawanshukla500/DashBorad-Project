/**
 * Resets Amazon orders/returns from a cut-off date so the SP-API sync can refetch them.
 *
 *   node scripts/amazon-rebuild-from-april.js --since=2026-04-01                 # dry run: counts only
 *   node scripts/amazon-rebuild-from-april.js --since=2026-04-01 --make-backup=/safe/dir/amazon-pre-reset.ndjson.gz
 *   node scripts/amazon-rebuild-from-april.js --since=2026-04-01 --apply --backup=/safe/dir/amazon-pre-reset.ndjson.gz
 *   node scripts/amazon-rebuild-from-april.js --restore=/safe/dir/amazon-pre-reset.ndjson.gz   # undo
 *   node scripts/amazon-rebuild-from-april.js --restore-enrichment=/safe/dir/amazon-pre-reset.ndjson.gz   # after the refetch
 *
 * --apply refuses without a non-empty backup written in the last 24 h. Settlements are
 * not deleted: the sync replaces them in place. Afterwards run the sync from the status
 * route (POST /api/amazon-sync/run) and compare counts with docs/AMAZON_SPAPI_SYNC.md.
 */
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
for (const p of [path.join(here, '../.env'), path.join(here, '../../.env')]) dotenv.config({ path: p });

const { getPool } = await import('../db/index.js');
const { rebuildAmazonFrom, RebuildRefused } = await import('../services/amazonSpApi/rebuild.js');
const { writeScopedBackup, restoreScopedBackup, restoreOrderEnrichment } = await import('../services/amazonSpApi/backup.js');
const { refreshOrderSettlementTotals } = await import('../services/orderSettlementTotals.js');
const { invalidateReportCache } = await import('../services/reportCache.js');

const args = Object.fromEntries(process.argv.slice(2).map(a => { const [k, ...rest] = a.replace(/^--/, '').split('='); return [k, rest.length ? rest.join('=') : 'true']; })); // a path may contain '='

try {
  if (args.restore) {
    console.log(JSON.stringify(await restoreScopedBackup(getPool(), { file: args.restore }), null, 2));
    await refreshOrderSettlementTotals(getPool()); invalidateReportCache();
    process.exit(0);
  }
  if (args['restore-enrichment']) {
    console.log(JSON.stringify(await restoreOrderEnrichment(getPool(), { file: args['restore-enrichment'] }), null, 2));
    invalidateReportCache();
    process.exit(0);
  }
  if (args['make-backup']) {
    const b = await writeScopedBackup(getPool(), { since: args.since, file: args['make-backup'] });
    console.log(`Backup written: ${b.file} (${b.bytes} bytes)`, b.counts);
  }
  const report = await rebuildAmazonFrom(getPool(), {
    since: args.since,
    apply: args.apply === 'true',
    backupFile: args.backup || args['make-backup'],
    refresh: refreshOrderSettlementTotals,
    invalidate: invalidateReportCache,
  });
  console.log(JSON.stringify(report, null, 2));
  if (!report.apply) console.log('Dry run: nothing was changed. Add --apply with a fresh --backup to proceed.');
  process.exit(0);
} catch (e) {
  console.error(e instanceof RebuildRefused ? `Refused: ${e.message}` : `Failed (nothing was committed): ${e.message}`);
  process.exit(1);
}
