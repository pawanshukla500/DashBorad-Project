/**
 * Seed one captured Myntra logistics rate card into rc_myntra_logistics_fee.
 *
 * Capture first (signed-in portal session per account), then run:
 *   node scripts/seed_myntra_logistics.js --account myntra_vb --seller-id 10708 \
 *     --from 2026-04-13 [--to 2026-10-31] [--dry-run] <card.pdf|card.txt>
 * PDF text is extracted with pdf-parse (same library as statement.js) and
 * parsed by parseLogisticsPdfText; a capture with unparsed level lines is
 * refused outright so a partial extraction never seeds silently. The write
 * itself is seedMyntraLogisticsToDb (seller-ID verified, append-only,
 * 409 + rollback on period overlap). --dry-run normalizes and prints the
 * rows/skips without touching the database.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MYNTRA_SELLER_IDS, parseLogisticsPdfText } from '../services/myntraLogisticsRates.js';

export function checksumFor(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function parseSeedArgs(argv) {
  const args = { file: null, account: null, sellerId: null, from: null, to: null, sourceTitle: 'Logistics & Other Charges Rate Card', dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => { i += 1; if (i >= argv.length) throw new Error(`Missing value for ${arg}.`); return argv[i]; };
    if (arg === '--account') args.account = value();
    else if (arg === '--seller-id') args.sellerId = value();
    else if (arg === '--from') args.from = value();
    else if (arg === '--to') args.to = value();
    else if (arg === '--source-title') args.sourceTitle = value();
    else if (arg === '--dry-run') args.dryRun = true;
    else if (arg.startsWith('--')) throw new Error(`Unknown flag: ${arg}.`);
    else if (args.file) throw new Error(`Unexpected extra argument: ${arg}.`);
    else args.file = arg;
  }
  if (!args.account) throw new Error('--account is required (myntra_vb | myntra_ej).');
  if (!args.sellerId) throw new Error('--seller-id is required (the seller ID shown in the signed-in portal).');
  if (!args.from) throw new Error('--from is required (effective-from date, YYYY-MM-DD).');
  if (!args.file) throw new Error('A capture file (.pdf or .txt) is required.');
  const expectedSellerId = MYNTRA_SELLER_IDS[args.account];
  if (!expectedSellerId) throw new Error(`--account must be one of: ${Object.keys(MYNTRA_SELLER_IDS).join(', ')}.`);
  if (String(args.sellerId) !== expectedSellerId) {
    throw new Error(`Seller ID mismatch for ${args.account}: portal shows ${args.sellerId}, account requires ${expectedSellerId}. Switch accounts and retry.`);
  }
  return args;
}

export function buildSeedInput(text, meta) {
  const parsed = parseLogisticsPdfText(text);
  return {
    input: {
      ...meta,
      reverse: parsed.reverse,
      forward: parsed.forward,
      pickPack: parsed.pickPack,
      air: parsed.air,
      recall: parsed.recall,
      iwit: parsed.iwit,
      sjitIncentive: parsed.sjitIncentive,
    },
    unparsedLevelLines: parsed.unparsedLevelLines,
  };
}

async function extractCaptureText(file, bytes) {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.txt') return bytes.toString('utf8');
  if (ext === '.pdf') {
    const { default: pdfParse } = await import('pdf-parse/lib/pdf-parse.js');
    const parsed = await pdfParse(bytes);
    return parsed.text;
  }
  throw new Error(`Unsupported capture file type "${ext || '(none)'}": provide the portal PDF or its extracted .txt.`);
}

async function main() {
  const args = parseSeedArgs(process.argv.slice(2));
  const bytes = await readFile(args.file);
  const text = await extractCaptureText(args.file, bytes);
  const meta = {
    sellerAccount: args.account,
    verifiedSellerId: args.sellerId,
    effectiveFrom: args.from,
    effectiveTo: args.to,
    sourceTitle: args.sourceTitle,
    sourcePage: null,
    sourceChecksum: checksumFor(bytes),
  };
  const { input, unparsedLevelLines } = buildSeedInput(text, meta);
  if (unparsedLevelLines > 0) {
    throw new Error(`Refusing to seed a partial capture: ${unparsedLevelLines} level line(s) could not be parsed. Fix the extraction (or capture) and retry.`);
  }
  if (!input.reverse.length && !input.forward.length && !input.pickPack.length && !input.air.length && !input.recall.length && !input.iwit.length && !input.sjitIncentive.length) {
    throw new Error('No logistics tables were found in the capture; nothing was seeded.');
  }

  if (args.dryRun) {
    const { normalizeMyntraLogisticsRows } = await import('../services/myntraLogisticsRates.js');
    const { rows, skipped } = normalizeMyntraLogisticsRows(input);
    console.log(JSON.stringify({
      dryRun: true,
      sellerAccount: args.account,
      rows: rows.length,
      skipped,
      sample: rows.slice(0, 3),
    }, null, 2));
    return;
  }

  // No dotenv here: db/index.js already resolves the .env cascade, and
  // testsNeverLoadDotenv forbids test-imported scripts from loading .env.
  const { seedMyntraLogisticsToDb } = await import('../services/rateCard.js');
  const result = await seedMyntraLogisticsToDb(input);
  console.log(JSON.stringify({ ok: true, ...result }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`seed_myntra_logistics: ${error.message}`);
    process.exit(1);
  });
}
