# 0017. Time to first token measured at the client; known series start at zero

Status: Accepted. Supersedes the note in [0004](0004-circuit-breaker-per-target.md) on when the
`gateway_circuit_state` series appears.

## Context

Two measurement gaps showed up when the benchmark was compared with the gateway's own metrics:

- `gateway_chat_time_to_first_token_seconds` was observed when the provider's first chunk
  arrived, before the output content filter, which withholds 32 characters. With token-sized
  chunks clients waited about 165 ms longer than the metric (and the latency SLO built on it)
  said ([performance.md](../performance.md#streaming)).
- Labelled counters appeared on `/metrics` only at their first increment. `rate()` and
  `increase()` need an earlier sample, so the first error of a kind, and the first quota refusal
  of a tenant, were invisible to alerts.

## Decision

- The histogram has a `stage` label with two values (`metrics.ts`, `routes/chat-completions.ts`):
  `client` when the first content leaves for the client after the output pipeline, and
  `upstream` when the provider's first chunk arrives. Alerts, the SLO and the dashboard use
  `stage="client"`; the dashboard also plots `upstream`, so the pipeline's share is visible.
- At startup, `buildDeps` creates at 0 every series whose label values come from config or code
  (`knownSeries` in `container.ts`): HTTP requests per API route and status, upstream attempts
  per provider and outcome, circuit state per target, rate-limit refusals per tenant and reason,
  content-filter rules per stage, PII entities, and limit-store operations with Redis.
- `gateway_chat_requests_total` is not initialised: its label product (tenants × models ×
  providers × outcomes) can be large, and no alert depends on it.

## Consequences

- The latency SLO measures what streaming clients experience, hold-back included.
- The first error, quota refusal or circuit opening produces a rate on the next scrape.
- Cost: the TTFT histogram has twice the series, and a fresh replica exports zero-valued series
  in proportion to its config, not its traffic: 54 for `gateway.config.example.yaml`, 72 for the
  compose config.
- Cost: queries written for the old histogram must add `stage="client"`, or they sum both stages.

## Alternatives rejected

- Moving the single observation to the client side: loses the provider's own TTFT, which is what
  separates "the provider is slow" from "the filter holds text back".
- Initialising every label combination, `gateway_chat_requests_total` included: series count
  multiplies with every tenant and model.
- Recording-rule workarounds (`or vector(0)`): every alert would need them, and they do not help
  `increase()` on the first sample.
