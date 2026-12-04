# 0009. Redis token bucket as one Lua script using Redis `TIME`

Status: Accepted

## Context

With several replicas, an in-process rate limiter admits N times the limit. A shared limiter
must not let concurrent requests from different replicas jointly exceed the bucket, and must not
depend on the replicas' clocks agreeing.

## Decision

`RedisRateLimiter` (`limits/redis.ts`):

- Token bucket per tenant, capacity `requestsPerMinute`, refilled continuously at
  `requestsPerMinute / 60 s`. Refill, take and expiry are one Lua script, so Redis serialises
  concurrent requests from any number of replicas.
- The script reads the time with `TIME`. Calling it before a write is safe because Redis
  replicates scripts by their effects (the default since Redis 5 and the only mode since Redis 7),
  so `redis.replicate_commands()` is not needed.
- The key expires when the bucket would be full again, so idle tenants cost no memory.
- Scripts run with `EVALSHA` and fall back to `EVAL` on `NOSCRIPT` (after a restart, failover or
  `SCRIPT FLUSH`), which also caches them again.
- The in-memory store (`InMemoryRateLimiter`, the default) implements the same algorithm for a
  single replica.

## Consequences

- Measured with two gateway processes sharing Redis and a 120 requests/minute budget: 131 requests admitted over 6.1 s against a computed maximum of 132; with the in-memory store the
  same test admits about twice the budget ([performance.md](../performance.md#rate-limiter-and-quota)).
- Replica clock skew does not affect refill.
- Cost: Redis round trips on the hot path (with the quota, up to three script calls per request): +0.2 ms at the median over loopback, and about 41 % less throughput per process at saturation (measured in performance.md), bounded by
  `commandTimeoutMs` (default 100 ms) when Redis is slow.
- Cost: Redis becomes a dependency of every request; what happens when it fails is
  [0010](0010-limits-store-failure-policy.md).
- Cost: a single Redis endpoint; no Cluster or Sentinel support in the connection code.
- The bucket allows a burst of up to `requestsPerMinute` at once; it limits the average rate, not
  instantaneous concurrency.

## Alternatives rejected

- Fixed-window counters (`INCR` + `EXPIRE`): allow twice the limit across a window boundary.
- `WATCH`/`MULTI` transactions: retries under contention, more round trips.
- Gateway clocks in the script arguments: replicas with skewed clocks would disagree on refill.
- A sliding log per request: memory proportional to the request rate.
