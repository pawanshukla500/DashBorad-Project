/**
 * SP-API credentials come from the backend environment only:
 * LWA_CLIENT_ID, LWA_CLIENT_SECRET, SP_API_REFRESH_TOKEN.
 * They stay in process memory. Access tokens are minted by the client and are
 * never written to disk, the database, logs, or API responses.
 */
const ENV_NAMES = Object.freeze({
  clientId: 'LWA_CLIENT_ID',
  clientSecret: 'LWA_CLIENT_SECRET',
  refreshToken: 'SP_API_REFRESH_TOKEN',
});

export class SecretsError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SecretsError';
  }
}

export function createCredentialProvider({ env = process.env } = {}) {
  return async function getCredentials() {
    const out = {};
    for (const [key, name] of Object.entries(ENV_NAMES)) {
      const value = String(env[name] || '').trim();
      if (!value) throw new SecretsError(`${name} is not set`);
      out[key] = value;
    }
    return out;
  };
}
