# 0014. Optional admin port for probes and metrics

Status: Accepted. The consequence for probes on the main port during shutdown is superseded by
[0015](0015-two-step-shutdown.md).

## Context

`/healthz`, `/readyz` and `/metrics` are unauthenticated. `/metrics` names tenants and reveals
traffic patterns, so it should not be reachable from the public interface. During shutdown,
probes should keep answering while the main listener drains.

## Decision

`server.adminPort` (and optionally `server.adminHost`, default `host`) in `config/schema.ts`;
`buildAdminApp` in `app.ts`; ordering in `index.ts`:

- Without `adminPort`, the operational routes are served on the main port.
- With `adminPort`, they are served only by a separate listener; the main port answers them
  with `404 not_found`.
- On shutdown the main listener closes first and the admin listener after it, so probes keep
  reporting `503 shutting_down` while traffic drains.
- Probes and `/metrics` are not traced.

## Consequences

- `/metrics` and probes can be bound to a cluster-internal interface or port, kept out of the
  public load balancer.
- The `shutting_down` readiness state is observable for the whole drain (measured in
  [performance.md](../performance.md#zero-drop-shutdown)); without an admin port, a probe on the
  main port is refused from SIGTERM on, because the main listener stops accepting at once.
- Cost: it is opt-in. The default configuration serves `/metrics` (with tenant ids) on the
  public port.
- Cost: one more port to expose to probes and scrapers, and the probe configuration must point
  at it.

## Alternatives rejected

- Authenticating `/metrics`: Prometheus and kubelet probes would need credentials, and a leaked
  scrape credential exposes the same data.
- A path prefix on the main port (`/internal/...`): still reachable from wherever the main port
  is, unless every proxy in front filters it.
