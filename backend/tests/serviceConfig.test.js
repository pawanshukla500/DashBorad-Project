import { describe, expect, it } from 'vitest';
import { redisCall, redisClientOptions, redisConfig, redisErrorCode } from '../services/redisClient.js';
import { storageBucketName } from '../utils/firebaseAdmin.js';

const BUCKET = 'payment-reco-dashbord.firebasestorage.app';

describe('redisConfig', () => {
  it('stays off without a usable URL and never echoes it', () => {
    expect(redisConfig({}).enabled).toBe(false);
    expect(redisConfig({ REDIS_DATABASE_URL: 'redis://u:p@h:1', REDIS_CACHE_ENABLED: 'false' }).enabled).toBe(false);
    for (const url of ['not a url s3cret', 'http://u:s3cret@host:1']) {
      const config = redisConfig({ REDIS_DATABASE_URL: url });
      expect(config.enabled).toBe(false);
      expect(config.reason).not.toContain('s3cret');
    }
  });

  it('pins a private CA on rediss:// and separates environments', () => {
    const config = redisConfig({ REDIS_DATABASE_URL: 'rediss://u:p@10.0.0.1:6380', REDIS_TLS_CA: 'line1\\nline2', NODE_ENV: 'production' });
    expect(config).toMatchObject({ enabled: true, tls: true, namespace: 'reconcentral:production' });
    expect(redisClientOptions(config).socket).toEqual({ tls: true, ca: 'line1\nline2' });
    expect(redisClientOptions(redisConfig({ REDIS_DATABASE_URL: 'redis://h:1' })).socket).toEqual({});
  });

  it('reports only an error code', () => {
    expect(redisErrorCode(new Error('WRONGPASS invalid username-password pair'))).toBe('WRONGPASS');
    expect(redisErrorCode(Object.assign(new Error('connect to 10.1.2.3 failed'), { code: 'ECONNREFUSED' }))).toBe('ECONNREFUSED');
  });

  it('answers with the fallback when Redis is not configured', async () => {
    await expect(redisCall(() => { throw new Error('unreachable'); }, 'db')).resolves.toBe('db');
  });
});

describe('storageBucketName', () => {
  const project = 'payment-reco-dashbord';

  it('accepts the bare bucket of the service account project', () => {
    expect(storageBucketName({ FIREBASE_STORAGE: BUCKET }, project)).toBe(BUCKET);
  });

  it.each([
    ['missing', ''],
    ['a gs:// URI', `gs://${BUCKET}`],
    ['another project', 'payment-reco-dashboard.firebasestorage.app'],
    ['a look-alike suffix', 'payment-reco-dashbord.example.invalid'],
  ])('refuses %s', (_label, value) => {
    expect(() => storageBucketName({ FIREBASE_STORAGE: value }, project)).toThrow(/FIREBASE_STORAGE/);
  });
});
