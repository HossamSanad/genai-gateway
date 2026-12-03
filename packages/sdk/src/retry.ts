import type { RandomSource } from './clock.js';

export interface RetryOptions {
  /** Backoff before retry `n` (from 0) is `random() * min(maxDelayMs, baseDelayMs * 2^n)`. Default 500. */
  baseDelayMs?: number;
  /** Default 8000. */
  maxDelayMs?: number;
  /**
   * A `retry-after` longer than this is not waited for: the error is thrown at once, carrying
   * `retryAfterMs` (e.g. `quota_exceeded` until the next UTC midnight). Default 60000.
   */
  maxRetryAfterMs?: number;
}

export type RetryPolicy = Required<RetryOptions>;

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  baseDelayMs: 500,
  maxDelayMs: 8_000,
  maxRetryAfterMs: 60_000,
};

/**
 * Statuses retried before any response data was used. 429 and 503 tell the client to come back
 * (with `retry-after` from the gateway); 502 and 504 mean every upstream target failed, and the
 * gateway charges nothing for an upstream failure without output. 408 comes from Node's HTTP
 * server when the request was not received in time, i.e. before the gateway handled it.
 */
const RETRYABLE_STATUSES = new Set([408, 429, 502, 503, 504]);

export function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUSES.has(status);
}

const IMF_FIXDATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/** `retry-after-ms`, else `retry-after` as delta-seconds or an HTTP-date, in milliseconds. */
export function parseRetryAfter(headers: Headers, now: number): number | undefined {
  const ms = headers.get('retry-after-ms');
  if (ms !== null && /^\d+(\.\d+)?$/.test(ms.trim())) return Number(ms);
  const value = headers.get('retry-after')?.trim();
  if (value === undefined || value === '') return undefined;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  // Date.parse accepts almost anything (even "-1"); only the IMF-fixdate HTTP servers send counts.
  if (!IMF_FIXDATE.test(value)) return undefined;
  return Math.max(0, Date.parse(value) - now);
}

/**
 * Delay before retry `retry` (from 0): full jitter, raised to `retry-after`. Undefined when the
 * server asks for a wait longer than the policy allows, i.e. the request must not be retried.
 */
export function retryDelay(
  retry: number,
  policy: RetryPolicy,
  random: RandomSource,
  retryAfterMs: number | undefined,
): number | undefined {
  if (retryAfterMs !== undefined && retryAfterMs > policy.maxRetryAfterMs) return undefined;
  const jittered = random() * Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** retry);
  return Math.max(jittered, retryAfterMs ?? 0);
}
