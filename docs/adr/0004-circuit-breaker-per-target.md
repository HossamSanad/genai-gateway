# 0004. Circuit breaker per target, single half-open probe, and which failures count

Status: Accepted. The note on when the gauge series appears is superseded by
[0017](0017-client-side-ttft-and-zeroed-series.md).

## Context

When a provider or one of its models is failing, sending every request to it wastes the
request's latency budget and adds load to an upstream that is already struggling. The same
provider may serve several models, and one model can fail while another works.

## Decision

`TargetCircuitBreaker` (`routing/circuit-breaker.ts`), one circuit per target
(`provider`, `model`), in process memory:

- `closed → open` after `failureThreshold` consecutive failures; `open → half-open` on the first
  request after `cooldownMs`; in half-open exactly one probe is let through however many requests
  arrive concurrently. The probe's success closes the circuit, its failure re-opens it for another
  `cooldownMs`.
- Every attempt holds a permit that is settled once. Client aborts, `client` errors and bugs
  release it without a verdict; every other `UpstreamError` kind, `auth` and `not_found` included,
  counts as a failure (`UpstreamError.countsAgainstTarget` in `errors.ts`). A permit acquired
  before the circuit last changed state (a generation counter) is ignored, so a slow request
  granted while closed cannot close a circuit that has since opened.
- A streamed attempt is settled when the stream ends, not when the first chunk arrives.
- State changes update `gateway_circuit_state{provider,model}` (0 closed, 1 half-open, 2 open);
  a request skipped because of an open circuit counts as
  `gateway_upstream_attempts_total{outcome="circuit_open"}`.

## Consequences

- An unhealthy target costs one lookup instead of a timeout; traffic goes straight to the
  fallback target.
- A single probe means recovery costs at most one failed request per `cooldownMs`, not a burst.
- Cost: state is per replica. With N replicas a failing target receives up to N times
  `failureThreshold` failures before every replica has opened, and each replica probes
  separately.
- Cost: "consecutive failures" ignores the success rate: a target failing 50 % of requests
  alternately may never open.
- Cost: the transition to half-open happens lazily on the next request, so with no traffic the
  gauge keeps reporting `2` (open) after `cooldownMs` has elapsed.
- Cost: `rate_limited` (429) counts as a failure, so a burst of provider rate limiting can open
  the circuit and divert traffic to the fallback for `cooldownMs`. This is intended (the
  provider asked for less traffic) but means fallback targets must have capacity.
- A gauge series for a target appears only once the target has been used.

## Alternatives rejected

- A breaker per provider: one failing model would take down the provider's healthy models.
- A shared breaker in Redis: adds a network round trip and a dependency to every upstream call
  for a modest gain in convergence speed.
- Letting all requests through in half-open: a recovering upstream would be hit with the full
  backlog at once.
- Counting `client` errors: a client sending invalid requests could open the circuit for every
  tenant.
