import type { Clock } from '../domain/index.js';

export interface RateLimitDecision {
  allowed: boolean;
  /** Bucket capacity: requests per minute. */
  limit: number;
  /** Whole requests still available right now. */
  remaining: number;
  /** Milliseconds until the bucket is full again. */
  resetMs: number;
  /** Milliseconds until the next request would be allowed; 0 when allowed. */
  retryAfterMs: number;
  /** Set when the limit store failed and the request was admitted by the fail-open policy. */
  degraded?: boolean;
}

/** Asynchronous so a shared (e.g. Redis-backed) implementation can replace the in-memory one. */
export interface RateLimiter {
  /** Takes one request from `key`'s budget of `requestsPerMinute`, if available. */
  consume(key: string, requestsPerMinute: number): Promise<RateLimitDecision>;
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

/**
 * Token bucket per key: capacity `requestsPerMinute`, refilled continuously at
 * `requestsPerMinute / 60s`, so short bursts up to the limit are allowed.
 */
export class InMemoryRateLimiter implements RateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(private readonly clock: Clock) {}

  consume(key: string, requestsPerMinute: number): Promise<RateLimitDecision> {
    const now = this.clock.now();
    const capacity = requestsPerMinute;
    const refillPerMs = requestsPerMinute / 60_000;

    const bucket = this.buckets.get(key) ?? { tokens: capacity, updatedAt: now };
    const elapsed = Math.max(0, now - bucket.updatedAt);
    bucket.tokens = Math.min(capacity, bucket.tokens + elapsed * refillPerMs);
    bucket.updatedAt = now;

    const allowed = bucket.tokens >= 1;
    if (allowed) bucket.tokens -= 1;
    this.buckets.set(key, bucket);

    return Promise.resolve({
      allowed,
      limit: capacity,
      remaining: Math.floor(bucket.tokens),
      resetMs: Math.ceil((capacity - bucket.tokens) / refillPerMs),
      retryAfterMs: allowed ? 0 : Math.ceil((1 - bucket.tokens) / refillPerMs),
    });
  }
}
