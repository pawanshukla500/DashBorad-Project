import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

const query = vi.hoisted(() => vi.fn().mockResolvedValue({ rows: [] }));
vi.mock('../db/index.js', () => ({ getPool: () => ({ query }), isDbConfigured: async () => true }));

const { auditMutationMiddleware, sanitizeAuditDetails } = await import('../services/auditLog.js');

describe('audit detail sanitization', () => {
  it('redacts nested secrets and binary payloads while retaining useful context', () => {
    const sanitized = sanitizeAuditDetails({
      requestId: 'req-100',
      fileName: 'settlement.xlsx',
      payload: {
        authorization: 'Bearer secret-token',
        apiKey: 'key-123',
        upload: Buffer.from('spreadsheet-bytes'),
      },
    });

    expect(sanitized).toMatchObject({
      requestId: 'req-100',
      fileName: 'settlement.xlsx',
      payload: {
        authorization: '[redacted]',
        apiKey: '[redacted]',
        upload: '[binary omitted]',
      },
    });
  });

  it('bounds overly large and circular request bodies', () => {
    const cyclic = { note: 'x'.repeat(1_050) };
    cyclic.self = cyclic;
    const sanitized = sanitizeAuditDetails(cyclic);

    expect(sanitized.note).toContain('[truncated 50 characters]');
    expect(sanitized.self).toBe('[circular reference omitted]');
  });
});

describe('audited writes', () => {
  const action = async (statusCode, user) => {
    query.mockClear();
    const res = Object.assign(new EventEmitter(), { statusCode });
    auditMutationMiddleware({ method: 'POST', originalUrl: '/api/charges?x=1', user }, res, () => {});
    res.emit('finish');
    await new Promise(resolve => setTimeout(resolve, 0));
    return query.mock.calls[0]?.[1][3];
  };

  it('records a write, and a refused write by someone who is signed in, but not a failed one', async () => {
    const user = { email: 'API key: Accounting (#7)', role: 'viewer' };
    expect(await action(200, user)).toBe('POST /api/charges');
    expect(await action(403, user)).toBe('DENIED POST /api/charges');
    expect(await action(403, undefined)).toBeUndefined();
    expect(await action(400, user)).toBeUndefined();
  });
});
