# 0016. Incoming trace context is not trusted by default

Status: Accepted

## Context

The gateway continued any valid incoming W3C `traceparent` and forwarded the caller's
`tracestate` to providers. The gateway is a trust boundary between tenants and providers: a
client could pick the trace id of the gateway's spans (attaching its requests to someone else's
trace), and opaque client data travelled to third parties in a header.

## Decision

`tracing.trustIncomingContext` (`config/schema.ts`, default `false`), applied in `OtelTracer`
(`observability/otel.ts`):

- `false`: a request's root span starts a new trace. If the request carried a valid
  `traceparent`, the root span links to that span and records its trace id as
  `gateway.incoming_trace_id`, so the two traces can be correlated.
- `true`: a valid `traceparent` is continued, for deployments whose callers are trusted
  internal services.
- In both modes, upstream calls carry only `traceparent` (the gateway's attempt span).
  `tracestate` is never forwarded and `baggage` is never read.
- Every request is sampled regardless of the caller's sampled flag (unchanged).

## Consequences

- A client cannot choose or join a trace by default; `x-trace-id` is always the gateway's own.
- Cost: end-to-end traces from trusted callers need the flag set; otherwise they are two traces
  joined by a link, which some trace UIs show less prominently than a parent.
- Cost: vendors that rely on `tracestate` for their own correlation do not get it from the
  gateway's upstream calls.

## Alternatives rejected

- Always continuing (the previous behaviour): leaves trace ids under client control.
- Never continuing, without a link: loses the correlation that makes cross-service debugging
  possible.
- Allow-listing callers by network address: the gateway has no notion of caller identity other
  than the API key, and keys identify tenants, not trusted services.
