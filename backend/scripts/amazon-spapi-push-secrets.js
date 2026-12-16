/**
 * Copies the Amazon SP-API credentials from the current environment (LWA_CLIENT_ID,
 * LWA_CLIENT_SECRET, SP_API_REFRESH_TOKEN) into Google Secret Manager as new secret
 * versions. Needs GCP_PROJECT_ID and Application Default Credentials with
 * roles/secretmanager.admin (or secretVersionAdder + secrets create).
 * Dry run by default; pass --apply to write. It prints secret NAMES only, never values.
 *
 *   node scripts/amazon-spapi-push-secrets.js            # shows what would be written
 *   node scripts/amazon-spapi-push-secrets.js --apply
 */
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SecretManagerServiceClient } from '@google-cloud/secret-manager';

const here = path.dirname(fileURLToPath(import.meta.url));
for (const p of [path.join(here, '../.env'), path.join(here, '../../.env')]) dotenv.config({ path: p });

const apply = process.argv.includes('--apply');
const project = process.env.GCP_PROJECT_ID;
const prefix = process.env.AMAZON_SPAPI_SECRET_PREFIX || 'amazon-spapi';
const SOURCES = [
  ['lwa-client-id', 'LWA_CLIENT_ID'],
  ['lwa-client-secret', 'LWA_CLIENT_SECRET'],
  ['refresh-token', 'SP_API_REFRESH_TOKEN'],
];

if (!project) { console.error('GCP_PROJECT_ID is not set.'); process.exit(1); }
const missing = SOURCES.filter(([, env]) => !process.env[env]).map(([, env]) => env);
if (missing.length) { console.error(`Missing in the environment: ${missing.join(', ')}`); process.exit(1); }

const client = new SecretManagerServiceClient();
for (const [suffix, env] of SOURCES) {
  const id = `${prefix}-${suffix}`;
  const parent = `projects/${project}`;
  console.log(`${apply ? 'writing ' : 'would write'} ${parent}/secrets/${id}  (from ${env})`);
  if (!apply) continue;
  try {
    await client.createSecret({ parent, secretId: id, secret: { replication: { automatic: {} } } });
  } catch (e) {
    if (e.code !== 6) throw new Error(`createSecret ${id}: ${e.message}`); // 6 = ALREADY_EXISTS
  }
  await client.addSecretVersion({ parent: `${parent}/secrets/${id}`, payload: { data: Buffer.from(process.env[env], 'utf8') } });
}
console.log(apply ? 'Done. Remove the three variables from every .env and shell history.' : 'Dry run only. Re-run with --apply.');
