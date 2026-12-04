# 0005. Fall back on upstream `auth` and `not_found` errors

Status: Accepted

## Context

An upstream `401`/`403` means the provider rejected the gateway's credential; a `404` means it
does not know the configured model. The request carries none of the client's credentials and
the model id comes from configuration, so these failures are properties of one target's
configuration, not of the request. Retrying the same target cannot help; another target can
serve the request.

## Decision

In `errors.ts`, `auth` and `not_found` are:

- not `retryable` on the same target;
- `fallbackEligible`: the router moves to the next target;
- `countsAgainstTarget`: they count towards opening the target's circuit.

Only `client` errors (other 4xx such as `400` and `422`) stop routing, because they are caused by
the request and would fail identically everywhere; they are no verdict on the target's health.

## Consequences

- An expired key or a model retired by the provider degrades to the fallback target instead of
  failing every request. Opening the circuit stops sending a rejected key to the provider on
  every request (providers may treat that as abuse) and saves a round trip per request; the
  half-open probe notices when the configuration has been fixed.
- Cost: a misconfiguration can be masked. If the fallback works, clients see no errors, only
  `x-gateway-provider` changing, so the condition must be caught by alerting on
  `gateway_upstream_attempts_total{outcome=~"auth|not_found"}` and on `gateway_circuit_state`
  (see the runbook, `upstream-failures` and `circuit-open`).
- Cost: if every target has the same problem, the client receives `502 upstream_error`, which
  does not say "the gateway's provider key is wrong"; the detail is only in the operator log
  (`upstreamFailures[].kind`, `status`, `detail`).

## Alternatives rejected

- Treating `auth`/`not_found` like `client` errors (stop routing): turns one target's
  misconfiguration into an outage of every alias that lists it first.
- Retrying them on the same target: the outcome cannot change and doubles the rejected calls.
