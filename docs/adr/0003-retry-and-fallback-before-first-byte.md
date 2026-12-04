# 0003. Retry and fallback only before the first streamed byte

Status: Accepted

## Context

A model alias maps to an ordered list of targets. Transient upstream failures should be retried
on the same target and, failing that, served by the next target. For a streamed response,
however, once content has reached the client, a second attempt would produce a different
completion: the client would see the beginning of one answer joined to another.

## Decision

`ModelRouter` (`routing/router.ts`):

- Retries the same target for retryable kinds (`timeout`, `network`, `rate_limited`, `server`)
  up to `maxRetries`, waiting `random() * min(backoffMaxMs, backoffBaseMs * 2^n)` (full jitter),
  raised to the upstream `retry-after` and capped at `backoffMaxMs` (`routing/backoff.ts`). The
  wait ends immediately if the client disconnects.
- Falls back to the next target when a target is exhausted, its circuit is open, or it failed
  with a fallback-eligible kind (see [0005](0005-fallback-on-auth-and-not-found.md)). A `client`
  error ends routing at once.
- For streams, `chatStream` resolves only once the first chunk has arrived; retry and fallback
  apply up to that point. After it, a failure ends the stream with an SSE error event carrying
  the error envelope, and no `[DONE]` follows.
- The per-attempt timeout bounds the time to the first chunk and then acts as an idle timeout
  between chunks; it runs only while the router waits on the upstream, never while the consumer
  holds a chunk, so a slow client cannot cause an upstream timeout.

## Consequences

- A client never receives a spliced answer. Failures before the first byte are invisible to it
  apart from latency and `x-gateway-attempts`.
- Cost: time to first token includes every retry and backoff. With the defaults
  (`maxRetries: 2`, `backoffMaxMs: 5000`, `timeoutMs: 30000`) a target that times out costs up to
  three attempts of 30 s plus backoff, about 90 s, before fallback; fast failures (connection
  refused, `5xx`) cost only the backoff.
- Cost: long streams are exposed to mid-stream failures that cannot be recovered; the client
  must handle the error event (the runbook lists it under `upstream_*` codes).
- Retries multiply upstream load during an incident; the circuit breaker
  ([0004](0004-circuit-breaker-per-target.md)) limits that, and retrying stops as soon as the
  target's circuit opens.

## Alternatives rejected

- Retrying mid-stream and splicing: produces incoherent output.
- Buffering the whole completion before streaming it: removes the point of streaming.
- No retries in the gateway, leaving it to clients: every client would reimplement backoff, and
  fallback across providers would be impossible.
