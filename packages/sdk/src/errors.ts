/**
 * Every error code of the gateway's error envelope, with its HTTP status and envelope `type`
 * (docs/architecture.md, "Errors").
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

export type GatewayErrorCode = keyof typeof ERROR_CODES;
export type GatewayErrorType = (typeof ERROR_CODES)[GatewayErrorCode]['type'];

export function isGatewayErrorCode(value: unknown): value is GatewayErrorCode {
  return typeof value === 'string' && Object.hasOwn(ERROR_CODES, value);
}

/** Base class of every error the client throws. */
export class GatewayError extends Error {
  override readonly name: string = 'GatewayError';
}

export interface GatewayApiErrorInit {
  status: number;
  code: GatewayErrorCode | undefined;
  message: string;
  requestId: string | undefined;
  traceId: string | undefined;
  retryAfterMs: number | undefined;
  upstreamAttempts: number | undefined;
  headers: Headers;
  attempts: number;
  inStream: boolean;
}

/** The gateway answered with an error (its error envelope), or sent one as the last stream event. */
export class GatewayApiError extends GatewayError {
  override readonly name: string = 'GatewayApiError';
  /** HTTP status. For an error inside a stream (`inStream`), the status the code maps to. */
  readonly status: number;
  /** Stable machine-readable code; undefined when the response carried no gateway envelope. */
  readonly code: GatewayErrorCode | undefined;
  readonly type: GatewayErrorType | undefined;
  readonly requestId: string | undefined;
  readonly traceId: string | undefined;
  /** From `retry-after`, for 429 and `limits_unavailable`. */
  readonly retryAfterMs: number | undefined;
  /** Upstream attempts the gateway made (`x-gateway-attempts`), for upstream errors. */
  readonly upstreamAttempts: number | undefined;
  readonly headers: Headers;
  /** HTTP attempts this client made, retries included. */
  readonly attempts: number;
  /** The error arrived as an SSE event after the stream had started. */
  readonly inStream: boolean;

  constructor(init: GatewayApiErrorInit) {
    super(init.message);
    this.status = init.status;
    this.code = init.code;
    this.type = init.code === undefined ? undefined : ERROR_CODES[init.code].type;
    this.requestId = init.requestId;
    this.traceId = init.traceId;
    this.retryAfterMs = init.retryAfterMs;
    this.upstreamAttempts = init.upstreamAttempts;
    this.headers = init.headers;
    this.attempts = init.attempts;
    this.inStream = init.inStream;
  }
}

/** No response was received: connection refused or reset, DNS failure, or the body was cut off. */
export class GatewayConnectionError extends GatewayError {
  override readonly name: string = 'GatewayConnectionError';

  constructor(
    message: string,
    readonly attempts: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** `timeoutMs` elapsed: before the response (or its body) arrived, or between two stream chunks. */
export class GatewayTimeoutError extends GatewayError {
  override readonly name: string = 'GatewayTimeoutError';

  constructor(
    readonly timeoutMs: number,
    readonly attempts: number,
  ) {
    super(`The request timed out after ${timeoutMs} ms.`);
  }
}

/** The caller aborted the request (its `signal`, or `stream.abort()`). `cause` is the abort reason. */
export class GatewayAbortError extends GatewayError {
  override readonly name: string = 'GatewayAbortError';

  constructor(options?: ErrorOptions) {
    super('The request was aborted.', options);
  }
}

/** The gateway's response broke the protocol: malformed JSON, a stream without `[DONE]`, ... */
export class GatewayProtocolError extends GatewayError {
  override readonly name: string = 'GatewayProtocolError';
}
