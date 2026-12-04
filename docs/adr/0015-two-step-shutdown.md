# 0015. Two-step shutdown: unready but serving, then drain

Status: Accepted. Supersedes the shutdown consequences of
[0011](0011-readiness-and-redis-health.md) and [0014](0014-admin-port-separation.md).

## Context

On SIGTERM the gateway used to flip readiness to `503` and close its listener in the same
instant. No load balancer stops routing in zero time, so requests already on their way were
refused or reset: 4 to 9 per shutdown in the benchmark, and all of them in a reproduction with
clients that stop as soon as they see the readiness change. The drain also waited for idle
keep-alive connections until `keepAliveTimeoutMs`, so with default settings a drain that had
finished still ended in the grace timer and exit code 1
([performance.md](../performance.md#zero-drop-shutdown)).

## Decision

`GracefulShutdown` and `ServerLifecycle` (`shutdown.ts`), the drain hooks (`routes/hooks.ts`,
`app.ts`), wired in `index.ts`:

1. On the first SIGTERM/SIGINT, `/readyz` answers `503 shutting_down` while the listener keeps
   accepting and serving for `server.shutdownDelayMs` (default 1 s). Every response from then on
   carries `connection: close`, so keep-alive clients reconnect elsewhere instead of reusing a
   connection to a replica that is about to close.
2. Then the listener closes and idle connections are closed. In-flight requests and streams
   finish; a connection whose response was already under way when the signal came is closed as
   soon as that response ends. A request that still arrives on an open connection is refused
   with `503 shutting_down` (error envelope, `x-request-id`). When nothing is left, the admin
   listener closes, then Redis and the trace exporter, and the process exits 0. If that takes
   longer than `server.shutdownGraceMs`, it exits 1 and logs how many requests were in flight.
3. A second signal exits 1 immediately. Repeats within 500 ms count as the same signal: a
   terminal's Ctrl-C reaches both `npm` and the gateway, and `npm` forwards it once more.

The Kubernetes manifests budget `preStop` sleep 5 s + `shutdownDelayMs` 5 s +
`shutdownGraceMs` 40 s inside `terminationGracePeriodSeconds` 60 s (comment in
`deploy/k8s/base/deployment.yaml`).

## Consequences

- A request routed by a client that honours readiness is never refused or reset: 0 failures in
  the reproduction and the benchmark, against hundreds before.
- A drain with nothing in flight ends at once: the process exits 0 about 30 ms after its last
  stream ends instead of `keepAliveTimeoutMs` later; the grace timer fires only with requests
  really in flight.
- The `shutting_down` body is observable on the main port during the delay, not only on the
  admin port.
- Cost: every shutdown takes at least `shutdownDelayMs`, also with nothing to drain.
- Cost: keep-alive is effectively off for the delay; clients pay one extra connection setup.
- Cost: a client that ignores readiness and keeps opening connections can still see a refused or
  reset connection at the instant the listener closes (2 per shutdown in the benchmark's
  "unrouted" clients). No server can avoid that for a port it is closing.

## Alternatives rejected

- Relying on the platform alone (a `preStop` sleep): it does not exist outside Kubernetes, the
  process cannot tell keep-alive clients to move during it, and the drain's keep-alive problem
  remains.
- Fastify's `forceCloseConnections: true`: destroys connections with requests in flight.
- Waiting for `keepAliveTimeoutMs` with a shorter default: still a fixed wait per shutdown, and a
  shorter keep-alive timeout costs every request in normal operation.
