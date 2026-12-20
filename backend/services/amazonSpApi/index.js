import { createSpApiClient, DEFAULT_ENDPOINT } from './client.js';
import { createCredentialProvider } from './secrets.js';
import { createSyncEngine } from './sync.js';
import { invalidateReportCache } from '../reportCache.js';
import { invalidateAmazonReconciliationCache } from '../amazonReconciliationCache.js';

let engine = null;

/** Process-wide sync engine (one token cache, one throttle state). Credentials are read lazily on first use. */
export function getAmazonSyncEngine(pool, env = process.env) {
  engine ||= createSyncEngine({
    pool,
    env,
    client: createSpApiClient({
      getCredentials: createCredentialProvider({ env }),
      endpoint: env.SP_API_ENDPOINT || DEFAULT_ENDPOINT,
      ...(env.MARKETPLACE_ID ? { marketplaceId: env.MARKETPLACE_ID } : {}),
    }),
    invalidate: () => { invalidateReportCache(); invalidateAmazonReconciliationCache(); },
  });
  return engine;
}
