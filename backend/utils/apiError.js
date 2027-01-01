const MULTIPART_LIMIT_CODES = new Set([
  'LIMIT_FILE_SIZE', 'LIMIT_FILE_COUNT', 'LIMIT_PART_COUNT',
  'LIMIT_FIELD_COUNT', 'LIMIT_FIELD_KEY', 'LIMIT_FIELD_VALUE',
]);

/**
 * Translate framework-level failures into the same small JSON shape used by
 * application routes. Route handlers retain their own user-facing validation
 * messages; this function only handles errors that bypass a route handler.
 */
export function publicApiError(error) {
  if (error?.code === 'DB_UNAVAILABLE') {
    return {
      status: 503,
      body: {
        error: 'Database connection is temporarily unavailable. Please retry shortly.',
        code: 'DB_UNAVAILABLE',
      },
    };
  }
  if (error?.type === 'entity.too.large' || MULTIPART_LIMIT_CODES.has(error?.code)) {
    return {
      status: 413,
      body: { error: 'Request payload exceeds the allowed size.', code: 'PAYLOAD_TOO_LARGE' },
    };
  }
  if (error?.type === 'entity.parse.failed' || (error instanceof SyntaxError && error?.status === 400 && 'body' in error)) {
    return {
      status: 400,
      body: { error: 'Request body must contain valid JSON.', code: 'INVALID_JSON' },
    };
  }
  if (error?.code === 'LIMIT_UNEXPECTED_FILE') {
    return {
      status: 400,
      body: { error: 'Unexpected upload field or file.', code: 'MULTIPART_INVALID' },
    };
  }
  // PostgreSQL refused a value it was given (not a date, not a number, out of range, a NUL character).
  if (['22007', '22008', '22P02', '22003', '22021', '22P05'].includes(error?.code)) {
    return {
      status: 400,
      body: { error: 'One of the values sent is not valid. Dates must be YYYY-MM-DD and numbers must be plain numbers.', code: 'INVALID_VALUE' },
    };
  }
  if (error?.status === 400 && error?.isPublic && typeof error?.message === 'string') {
    return {
      status: 400,
      body: { error: error.message, code: error.code || 'BAD_REQUEST' },
    };
  }
  return {
    status: 500,
    body: { error: 'The service could not complete this request. Please retry shortly.', code: 'INTERNAL_ERROR' },
  };
}

/**
 * Answer a failed route handler. An error our own code gave a status keeps its message; anything else is a driver or
 * runtime error whose text can name tables, hosts or files, so it is logged here and the caller gets publicApiError's.
 */
export function sendApiError(res, error, extra = {}) {
  const known = publicApiError(error);
  const own = error?.status ?? error?.statusCode;
  if (known.status === 500 && own >= 400 && own < 600) {
    return res.status(own).json({ ...extra, error: error.message });
  }
  if (known.status >= 500) console.error(`[api] ${res.req?.method} ${res.req?.baseUrl || ''}${res.req?.path || ''} failed:`, error);
  return res.status(known.status).json({ ...extra, ...known.body });
}
