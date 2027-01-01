import { describe, expect, it, vi } from 'vitest';
import { publicApiError, sendApiError } from '../utils/apiError.js';
import { DatabaseUnavailableError } from '../db/index.js';

describe('framework API error responses', () => {
  it('returns a retryable service-unavailable response for database outages', () => {
    expect(publicApiError(new DatabaseUnavailableError(new Error('socket closed')))).toEqual({
      status: 503,
      body: {
        error: 'Database connection is temporarily unavailable. Please retry shortly.',
        code: 'DB_UNAVAILABLE',
      },
    });
  });

  it('does not turn oversized uploads into an HTML error page', () => {
    expect(publicApiError({ code: 'LIMIT_FILE_SIZE' })).toEqual({
      status: 413,
      body: { error: 'Request payload exceeds the allowed size.', code: 'PAYLOAD_TOO_LARGE' },
    });
  });

  it('returns a clear JSON validation error for malformed request JSON', () => {
    const error = new SyntaxError('Unexpected token');
    error.status = 400;
    error.type = 'entity.parse.failed';
    error.body = '{bad json';
    expect(publicApiError(error)).toEqual({
      status: 400,
      body: { error: 'Request body must contain valid JSON.', code: 'INVALID_JSON' },
    });
  });

  it('does not expose unhandled internal errors', () => {
    expect(publicApiError(new Error('database password: secret'))).toEqual({
      status: 500,
      body: { error: 'The service could not complete this request. Please retry shortly.', code: 'INTERNAL_ERROR' },
    });
  });

  it('exposes safe public validation errors with status 400', () => {
    const error = new Error('Unsupported file type ".exe". Only spreadsheet files are permitted.');
    error.status = 400;
    error.isPublic = true;
    error.code = 'INVALID_FILE_TYPE';
    expect(publicApiError(error)).toEqual({
      status: 400,
      body: {
        error: 'Unsupported file type ".exe". Only spreadsheet files are permitted.',
        code: 'INVALID_FILE_TYPE',
      },
    });
  });
});

describe('sendApiError', () => {
  const answer = (error, extra) => {
    const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
    sendApiError(res, error, extra);
    return [res.code, res.body];
  };

  it('keeps the message of an error our own code gave a status', () => {
    expect(answer(Object.assign(new Error('Unknown portal.'), { status: 404 }))).toEqual([404, { error: 'Unknown portal.' }]);
  });

  it('names the problem, not the query, when PostgreSQL refuses a value', () => {
    for (const code of ['22007', '22021']) {
      const [status, body] = answer(Object.assign(new Error('invalid input syntax for type date: "x"'), { code }));
      expect([status, body.code]).toEqual([400, 'INVALID_VALUE']);
    }
  });

  it('logs a driver error and answers without its text', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const [status, body] = answer(new Error('relation "secret_table" does not exist'), { success: false });
    expect([status, body.success, body.code]).toEqual([500, false, 'INTERNAL_ERROR']);
    expect(JSON.stringify(body)).not.toContain('secret_table');
    expect(log).toHaveBeenCalledOnce();
    log.mockRestore();
  });
});
