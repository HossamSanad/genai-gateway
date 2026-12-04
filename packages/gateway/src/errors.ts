/**
 * Every error that reaches a client is a GatewayError with a stable `code`. Anything else is
 * reported as `internal_error` with a generic message. This module imports nothing from the app.
 */

export const ERROR_CODES = {
  validation_failed: { status: 400, type: 'invalid_request_error' },
  template_error: { status: 400, type: 'invalid_request_error' },
  content_filtered: { status: 400, type: 'invalid_request_error' },
  invalid_api_key: { status: 401, type: 'authentication_error' },
  model_not_allowed: { status: 403, type: 'permission_error' },
  model_not_found: { status: 404, type: 'invalid_request_error' },
  not_found: { status: 404, type: 'invalid_request_error' },
  payload_too_large: { status: 413, type: 'invalid_request_error' },
  rate_limit_exceeded: { status: 429, type: 'rate_limit_error' },
  quota_exceeded: { status: 429, type: 'rate_limit_error' },
  upstream_error: { status: 502, type: 'upstream_error' },
  upstream_unavailable: { status: 503, type: 'upstream_error' },
  upstream_timeout: { status: 504, type: 'upstream_error' },
  limits_unavailable: { status: 503, type: 'api_error' },
  shutting_down: { status: 503, type: 'api_error' },
  internal_error: { status: 500, type: 'api_error' },
} as const satisfies Record<string, { status: number; type: string }>;

/** nginx's "client closed request": recorded in logs and metrics, never seen by a client. */
export const CLIENT_CLOSED_STATUS = 499;

export type ErrorCode = keyof typeof ERROR_CODES;
export type ErrorType = (typeof ERROR_CODES)[ErrorCode]['type'];

export interface ErrorEnvelope {
  error: {
    type: ErrorType;
    code: ErrorCode;
    message: string;
    request_id: string;
  };
}

export interface GatewayErrorOptions {
  /** Extra response headers, e.g. `retry-after` or `x-gateway-attempts`. */
  headers?: Record<string, string>;
  cause?: unknown;
}

export class GatewayError extends Error {
  readonly code: ErrorCode;
  readonly headers: Readonly<Record<string, string>>;

  constructor(code: ErrorCode, message: string, options: GatewayErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'GatewayError';
    this.code = code;
    this.headers = options.headers ?? {};
  }

  get status(): number {
    return ERROR_CODES[this.code].status;
  }

  get type(): ErrorType {
    return ERROR_CODES[this.code].type;
  }

  toEnvelope(requestId: string): ErrorEnvelope {
    return {
      error: { type: this.type, code: this.code, message: this.message, request_id: requestId },
    };
  }
}

export function internalError(cause?: unknown): GatewayError {
  return new GatewayError('internal_error', 'An internal error occurred.', { cause });
}

export const UPSTREAM_ERROR_KINDS = [
  'timeout',
  'network',
  'rate_limited',
  'server',
  'auth',
  'not_found',
  'client',
] as const;

export type UpstreamErrorKind = (typeof UPSTREAM_ERROR_KINDS)[number];

export interface UpstreamErrorOptions {
  /** Upstream HTTP status, when there was a response. */
  status?: number;
  /** Parsed upstream `retry-after`, in milliseconds. */
  retryAfterMs?: number;
  cause?: unknown;
}

/**
 * Thrown by provider adapters. The message is for operator logs only and must not contain
 * prompt or completion content; it is never sent to the client.
 */
export class UpstreamError extends Error {
  readonly kind: UpstreamErrorKind;
  readonly status: number | undefined;
  readonly retryAfterMs: number | undefined;

  constructor(kind: UpstreamErrorKind, message: string, options: UpstreamErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'UpstreamError';
    this.kind = kind;
    this.status = options.status;
    this.retryAfterMs = options.retryAfterMs;
  }

  /**
   * Whether the same target may be tried again. `auth` (the provider rejected the gateway's
   * credential) and `not_found` (the provider does not know the model) fail the same way on every
   * retry, and `client` errors are caused by the request itself.
   */
  get retryable(): boolean {
    return this.kind !== 'client' && this.kind !== 'auth' && this.kind !== 'not_found';
  }

  /**
   * Whether the next target may be tried. `auth` and `not_found` are specific to one target's
   * configuration, so another target can still serve the request; a `client` error would fail
   * identically everywhere.
   */
  get fallbackEligible(): boolean {
    return this.kind !== 'client';
  }

  /**
   * Whether the failure says something about the target's health, i.e. counts towards opening
   * its circuit. A `client` error is caused by the request, not the target.
   */
  get countsAgainstTarget(): boolean {
    return this.kind !== 'client';
  }
}

/** Maps an upstream HTTP status to an error kind, per the adapter contract. */
export function upstreamKindForStatus(status: number): UpstreamErrorKind {
  if (status === 401 || status === 403) return 'auth';
  if (status === 404) return 'not_found';
  if (status === 408) return 'timeout';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'server';
  return 'client';
}
