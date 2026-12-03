export interface RateLimitInfo {
  /** Requests per minute. */
  limit: number;
  /** Whole requests left. */
  remaining: number;
  /** Seconds until the bucket is full again. */
  resetSeconds: number;
}

/** What the gateway reported about a successful response, beyond its body. */
export interface ResponseMeta {
  status: number;
  headers: Headers;
  requestId: string | undefined;
  /** W3C trace id, when the gateway has tracing enabled. */
  traceId: string | undefined;
  /** Provider that served a chat completion (`x-gateway-provider`). */
  provider: string | undefined;
  /** Provider model that served a chat completion (`x-gateway-upstream-model`). */
  upstreamModel: string | undefined;
  /** Upstream attempts the gateway made, retries and fallback included (`x-gateway-attempts`). */
  upstreamAttempts: number | undefined;
  /** HTTP attempts this client made, retries included. */
  attempts: number;
  /** Absent when the gateway admitted the request without a reachable limit store. */
  rateLimit: RateLimitInfo | undefined;
}

export function optionalInt(value: string | null): number | undefined {
  if (value === null || !/^\d+$/.test(value.trim())) return undefined;
  return Number(value);
}

function optionalString(value: string | null): string | undefined {
  return value ?? undefined;
}

export function readMeta(status: number, headers: Headers, attempts: number): ResponseMeta {
  const limit = optionalInt(headers.get('x-ratelimit-limit'));
  const remaining = optionalInt(headers.get('x-ratelimit-remaining'));
  const resetSeconds = optionalInt(headers.get('x-ratelimit-reset'));
  return {
    status,
    headers,
    requestId: optionalString(headers.get('x-request-id')),
    traceId: optionalString(headers.get('x-trace-id')),
    provider: optionalString(headers.get('x-gateway-provider')),
    upstreamModel: optionalString(headers.get('x-gateway-upstream-model')),
    upstreamAttempts: optionalInt(headers.get('x-gateway-attempts')),
    attempts,
    rateLimit:
      limit === undefined || remaining === undefined || resetSeconds === undefined
        ? undefined
        : { limit, remaining, resetSeconds },
  };
}
