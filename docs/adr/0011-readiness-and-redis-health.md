# 0011. Readiness gates on "Redis reached once", not on live Redis health

Status: Accepted. The shutdown consequence below is superseded by
[0015](0015-two-step-shutdown.md).

## Context

Readiness decides whether a load balancer routes traffic to a replica. Two failure modes pull in
opposite directions: a rollout whose new replicas cannot reach Redis at all (wrong URL, network
policy) should be stopped, but a Redis outage affects every replica alike, and failing
readiness on all of them at once removes the whole fleet from the load balancer.

## Decision

`Readiness` and the `limitsStore` check (`container.ts`, served by `routes/operational.ts`):

- With `store: redis`, `/readyz` answers `503 {"status":"starting"}` until Redis has been reached
  once since the process started (`RedisLimitsConnection.everReachable`).
- After that, a Redis outage does not flip readiness; `onStoreError`
  ([0010](0010-limits-store-failure-policy.md)) governs request handling. The body still reports
  the live state, for example `{"status":"ready","checks":{"limitsStore":"down"}}`.
- From SIGTERM/SIGINT on, `/readyz` answers `503 {"status":"shutting_down"}`.
- `/healthz` (liveness) is always `200` while the process is up.

## Consequences

- A bad rollout stalls at the first new replica while old replicas keep serving.
- A Redis outage never empties the load balancer.
- Cost: a replica that loses Redis for good after starting keeps taking traffic with the
  limiter degraded; the signal is `gateway_limits_store_errors_total` and the `checks` field, not
  readiness.
- Cost: on SIGTERM the gateway flips readiness and stops accepting connections in the same
  instant (`index.ts`). The `shutting_down` body is therefore only observable on the admin port
  ([0014](0014-admin-port-separation.md)); on the main port, a new connection is refused. Any
  delay between "readiness fails" and "stop accepting" has to come from the platform (for
  example a `preStop` sleep). See [performance.md](../performance.md#zero-drop-shutdown).

## Alternatives rejected

- Readiness follows live Redis health: a Redis blip takes every replica out of rotation at once.
- No Redis gate at all: a misconfigured rollout would go fully live with a broken limiter.
