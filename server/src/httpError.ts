/**
 * An error that knows its HTTP answer. Any engine or route can throw one;
 * /api/rpc and the JSON error handler answer it as `{ error, code, retryable }`
 * with its real status. Before this every engine failure left /api/rpc as a
 * 502, so a client could not tell "that thread is gone" from "retry in a
 * second" from "the upstream broke", and retried all of them alike.
 *
 *   400 invalid     — the request itself is wrong; retrying cannot help
 *   403 forbidden   — not allowed here (workspace boundary, ownership)
 *   404 not_found   — unknown thread or resource
 *   409 conflict    — busy or in the wrong state right now
 *   503 unavailable — draining for a deploy, or an upstream that is down
 *   502 upstream    — an upstream answered with a failure
 */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly retryable: boolean,
    message?: string,
    options?: { cause?: unknown },
  ) {
    super(message ?? code.replace(/_/g, ' '), options);
    this.name = 'HttpError';
  }
}

export type ErrorBody = { error: string; code: string; retryable: boolean };

/**
 * The status and body for any thrown value. Anything that is not an
 * HttpError is an upstream failure we know nothing more about: 502, and not
 * retryable, since a turn may already have started.
 */
export function errorResponse(error: unknown): { status: number; body: ErrorBody } {
  if (error instanceof HttpError) {
    return { status: error.status, body: { error: error.message, code: error.code, retryable: error.retryable } };
  }
  // body-parser and friends tag client errors with a status of their own.
  const status = Number((error as { status?: unknown; statusCode?: unknown })?.status ?? (error as { statusCode?: unknown })?.statusCode);
  if (Number.isInteger(status) && status >= 400 && status < 500) {
    const type = (error as { type?: unknown })?.type;
    return {
      status,
      body: {
        error: status === 413 ? 'Request body too large.' : (error as Error)?.message || 'Invalid request.',
        code: status === 413 ? 'too_large' : typeof type === 'string' ? type.replace(/[.]/g, '_') : 'invalid',
        retryable: false,
      },
    };
  }
  return {
    status: 502,
    body: { error: (error as Error)?.message || String(error), code: 'upstream_error', retryable: false },
  };
}
