// Read-only connection check for PostgreSQL, Redis and Firebase Storage.
// Prints statuses and non-secret metadata only, never URLs, hosts or keys.
//
//   npm run connections:check            (from backend/)
//
// Env files are resolved the way server.js resolves them: next to the backend,
// the repository root and the working directory.
//
// Exits 1 when a configured service cannot be reached.
import path from 'path';
import { fileURLToPath } from 'url';
import { loadEnvFiles } from '../utils/loadEnv.js';

const backendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
loadEnvFiles([
  path.join(backendDir, '.env'),
  path.join(backendDir, '../.env'),
  path.resolve(process.cwd(), '.env'),
  path.resolve(process.cwd(), 'backend/.env'),
]);

// Imported after the env files are loaded: firebaseAdmin reads them on import.
const { default: pg } = await import('pg');
const { resolvePgConfig } = await import('../db/index.js');
const { createClient } = await import('redis');
const { redisClientOptions, redisConfig, redisErrorCode } = await import('../services/redisClient.js');
const { getStorageBucket } = await import('../utils/firebaseAdmin.js');

const TIMEOUT_MS = 20_000;
let failed = false;

async function check(name, run) {
  const started = Date.now();
  let timer;
  try {
    const detail = await Promise.race([
      run(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })), TIMEOUT_MS);
      }),
    ]);
    if (detail.skipped) console.log(`SKIP ${name} - ${detail.skipped}`);
    else console.log(`OK   ${name} - ${detail} (${Date.now() - started} ms)`);
  } catch (error) {
    failed = true;
    // Driver messages can quote hosts and users; print the code only, except
    // for our own configuration errors.
    const reason = error.code === 'STORAGE_NOT_CONFIGURED' ? error.message : redisErrorCode(error);
    console.log(`FAIL ${name} - ${reason}`);
  } finally {
    clearTimeout(timer);
  }
}

function hostKind(url) {
  const host = new URL(url).hostname;
  if (/^(localhost|127\.|\[?::1)/.test(host)) return 'loopback';
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host) || !host.includes('.')) return 'private';
  return 'public';
}

await check('PostgreSQL (DATABASE_URL)', async () => {
  const config = resolvePgConfig();
  const client = new pg.Client(config);
  await client.connect();
  try {
    await client.query('BEGIN READ ONLY');
    const { rows } = await client.query(
      "SELECT current_setting('server_version') AS version, pg_size_pretty(pg_database_size(current_database())) AS size",
    );
    await client.query('ROLLBACK');
    return `PostgreSQL ${rows[0].version}, ${rows[0].size}, TLS ${config.ssl ? 'on' : 'off'}`;
  } finally {
    await client.end();
  }
});

await check('Redis (REDIS_DATABASE_URL)', async () => {
  const config = redisConfig();
  if (!config.enabled) return { skipped: config.reason };
  const client = createClient(redisClientOptions(config, { connectTimeout: 10_000, reconnectStrategy: false }));
  client.on('error', () => {});
  await client.connect();
  try {
    await client.ping();
    const info = `${await client.info('server')}\n${await client.info('memory')}`;
    const value = key => new RegExp(`^${key}:(.*)$`, 'm').exec(info)?.[1]?.trim() || 'unknown';
    return `Redis ${value('redis_version')}, TLS ${config.tls ? 'on' : 'off'}, ${hostKind(config.url)} host, `
      + `maxmemory ${value('maxmemory_human')}, policy ${value('maxmemory_policy')}`;
  } finally {
    client.destroy();
  }
});

await check('Firebase Storage (FIREBASE_STORAGE)', async () => {
  const bucket = getStorageBucket();
  const [metadata] = await bucket.getMetadata();
  await bucket.getFiles({ maxResults: 1, autoPaginate: false });
  // Neither the Storage rules nor the bucket IAM may let a stranger list files.
  const statuses = await Promise.all([
    `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o?maxResults=1`,
    `https://storage.googleapis.com/storage/v1/b/${bucket.name}/o?maxResults=1`,
  ].map(async url => (await fetch(url)).status));
  if (statuses.some(status => status === 200)) {
    throw Object.assign(new Error('public'), { code: 'BUCKET_IS_PUBLICLY_LISTABLE' });
  }
  return `bucket ${bucket.name}, ${metadata.location}, ${metadata.storageClass}, `
    + `uniform access ${metadata.iamConfiguration?.uniformBucketLevelAccess?.enabled ? 'on' : 'off'}, `
    + `public access prevention ${metadata.iamConfiguration?.publicAccessPrevention || 'unknown'}, `
    + `anonymous listing refused (${statuses.join('/')})`;
});

process.exit(failed ? 1 : 0);
