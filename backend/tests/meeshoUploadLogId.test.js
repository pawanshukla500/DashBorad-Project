import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MEESHO_UPLOAD_LOG_ID_VERSION } from '../db/meeshoSchema.js';

const schema = fs.readFileSync(new URL('../db/meeshoSchema.js', import.meta.url), 'utf8');
const initDb = fs.readFileSync(new URL('../db/initDb.js', import.meta.url), 'utf8');

describe('Meesho upload log id width', () => {
  it('stores upload_log.id as BIGINT and migrates the live INT column', () => {
    expect(MEESHO_UPLOAD_LOG_ID_VERSION).toBe('2026.12.meesho-upload-log-id-1');
    expect(schema).toContain('upload_log_id  BIGINT');
    expect(schema).toContain('ALTER TABLE meesho_import_jobs ALTER COLUMN upload_log_id TYPE BIGINT');
    expect(initDb).toContain('MEESHO_UPLOAD_LOG_ID_VERSION');
    expect(initDb).toContain('widenUploadLogIds');
  });
});
