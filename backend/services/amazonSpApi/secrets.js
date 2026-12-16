/**
 * SP-API credentials. Production reads them from Google Secret Manager into
 * memory only (never written to disk, never logged, never put back in
 * process.env). The existing env names (LWA_CLIENT_ID, LWA_CLIENT_SECRET,
 * SP_API_REFRESH_TOKEN) are kept as the secret-name mapping and as the
 * development fallback.
 *
 *   GCP_PROJECT_ID                 project that owns the secrets
 *   AMAZON_SPAPI_SECRET_PREFIX     default "amazon-spapi"; secrets are
 *                                  <prefix>-lwa-client-id, <prefix>-lwa-client-secret,
 *                                  <prefix>-refresh-token
 *   AMAZON_SPAPI_SECRET_VERSION    default "latest"; pin a number to avoid
 *                                  picking up a bad rotation silently
 *   GOOGLE_APPLICATION_CREDENTIALS service-account key file (0600) used to authenticate
 */
export const SECRET_SUFFIX = Object.freeze({
  clientId: 'lwa-client-id',
  clientSecret: 'lwa-client-secret',
  refreshToken: 'refresh-token',
});
const ENV_NAMES = Object.freeze({
  clientId: 'LWA_CLIENT_ID',
  clientSecret: 'LWA_CLIENT_SECRET',
  refreshToken: 'SP_API_REFRESH_TOKEN',
});
const CACHE_MS = 10 * 60_000; // rotations take effect within 10 minutes, with no restart

export class SecretsError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SecretsError';
  }
}

async function defaultClientFactory() {
  const { SecretManagerServiceClient } = await import('@google-cloud/secret-manager');
  return new SecretManagerServiceClient();
}

export function secretNames(env = process.env) {
  const prefix = (env.AMAZON_SPAPI_SECRET_PREFIX || 'amazon-spapi').trim();
  return Object.fromEntries(Object.entries(SECRET_SUFFIX).map(([key, suffix]) => [key, `${prefix}-${suffix}`]));
}

/**
 * Returns an async `getCredentials()`. Source is Secret Manager when
 * GCP_PROJECT_ID is set, otherwise the env variables, which production refuses
 * unless AMAZON_SPAPI_ALLOW_ENV=true (the migration window before the secrets
 * are pushed). Fails closed: an unreachable Secret Manager is an error, never
 * a silent fallback to env.
 */
export function createCredentialProvider({ env = process.env, clientFactory = defaultClientFactory, now = () => Date.now() } = {}) {
  let cached = null;
  let client = null;

  async function fromSecretManager(project) {
    client ||= await clientFactory();
    const version = (env.AMAZON_SPAPI_SECRET_VERSION || 'latest').trim();
    const names = secretNames(env);
    const out = {};
    for (const [key, name] of Object.entries(names)) {
      let response;
      try {
        [response] = await client.accessSecretVersion({ name: `projects/${project}/secrets/${name}/versions/${version}` });
      } catch (error) {
        // error.message can embed the resource name only; never the payload.
        throw new SecretsError(`Secret Manager could not read secret "${name}" (${error.code ?? 'error'}); the Amazon sync fails closed`);
      }
      const value = response?.payload?.data?.toString('utf8').trim();
      if (!value) throw new SecretsError(`Secret "${name}" is empty`);
      out[key] = value;
    }
    return out;
  }

  function fromEnv() {
    if (env.NODE_ENV === 'production' && !/^(1|true|yes)$/i.test(String(env.AMAZON_SPAPI_ALLOW_ENV || ''))) {
      throw new SecretsError('GCP_PROJECT_ID is not set: production reads SP-API credentials from Google Secret Manager only');
    }
    const out = {};
    for (const [key, name] of Object.entries(ENV_NAMES)) {
      const value = String(env[name] || '').trim();
      if (!value) throw new SecretsError(`${name} is not set`);
      out[key] = value;
    }
    return out;
  }

  return async function getCredentials() {
    if (cached && cached.expiresAt > now()) return cached.value;
    const project = String(env.GCP_PROJECT_ID || '').trim();
    const value = project ? await fromSecretManager(project) : fromEnv();
    cached = { value, expiresAt: now() + CACHE_MS };
    return value;
  };
}
