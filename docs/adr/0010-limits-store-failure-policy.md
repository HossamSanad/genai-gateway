# 0010. Fail-open by default when the limits store fails

Status: Accepted

## Context

With `limits.store: redis`, every request needs Redis for its rate-limit decision and its quota
reservation. When Redis is unreachable or slow, the gateway must either admit requests without
the check (fail open) or refuse them (fail closed). The right answer differs between a capacity
guard and a spending cap.

## Decision

`GuardedRateLimiter` and `GuardedQuotaStore` (`limits/guarded.ts`), configured by
`limits.onStoreError`, separately per limit:

- Redis commands fail at once instead of queueing while disconnected
  (`enableOfflineQueue: false`, `maxRetriesPerRequest: 0`), and each has a timeout
  (`commandTimeoutMs`, default 100 ms), so a sick Redis costs a request at most that long.
- `rateLimit: fail-open` (default): the request is admitted; the response carries no
  `x-ratelimit-*` headers, since there are no real numbers. Upstream providers enforce their own
  limits, which the router handles as `rate_limited`.
- `quota: fail-open` (default): the request is admitted with an empty reservation and charged its
  full usage at settlement if Redis is back by then.
- `fail-closed` on either: the request gets `503 limits_unavailable` with `retry-after: 1`.
- Settlement never fails a request under either policy: the response already exists.
- Every failure increments `gateway_limits_store_errors_total{op}`; the warning log is
  rate-limited to one line per 10 seconds with a count of suppressed failures.

## Consequences

- A Redis outage degrades the limiter instead of taking the whole gateway down.
- Cost: during an outage, rate limits are not enforced at all, and quota overshoot is bounded only
  by the outage's duration times the tenant's traffic. Usage of requests that end while Redis is
  down is lost.
- Cost: the outage is silent to clients; it must be caught by alerting on
  `gateway_limits_store_errors_total` (runbook `limits-store-errors`).
- Deployments where the quota is a hard spending cap set `quota: fail-closed` and accept that a
  Redis outage then becomes a gateway outage for chat requests.

## Alternatives rejected

- Fail-closed by default: turns a degraded dependency into a full outage.
- Falling back to an in-memory limiter per replica: admits N times the limit with N replicas,
  silently, and diverges from the shared counter after recovery.
- Queueing commands until Redis returns: requests would hang for the reconnect delay.
