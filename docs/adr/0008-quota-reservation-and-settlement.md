# 0008. Quota by reservation and settlement, including cut-short streams

Status: Accepted

## Context

A tenant has a daily token quota. Usage is only known after the provider call. A plain "check,
then charge" admits every request that arrives while the tenant is under its limit, and all of
them run to completion: the overshoot grows with concurrency and with the number of replicas.
Streams add a second problem: if the provider's final usage never arrives (client disconnect,
output filter block), a naive implementation charges nothing.

## Decision

`QuotaStore` (`limits/quota.ts`, `limits/redis.ts`), used by `routes/chat-completions.ts`:

- Admission is one atomic step: if `used < tokensPerDay`, add an estimate of the request (prompt
  tokens plus `max_tokens`, or `quotaReserveCompletionTokens`, default 1024) to the counter. In
  Redis this is one Lua script.
- When the request ends, `settle` replaces the estimate with the charged usage, exactly once on
  every path. Requests rejected after reservation (template or input-filter errors, routing
  failure without output) settle to 0.
- What is charged: the provider's reported usage, also when the output filter then blocks the
  response. When it never arrives (client disconnect mid-stream, a stream failing after content,
  an output-filter cut), the estimated prompt plus the estimated tokens of everything the upstream
  sent so far, measured before the pipeline so held-back and blocked text counts. A client that
  disconnects before a non-streamed reply is charged the prompt. The access log marks estimates
  with `usageEstimated: true`.
- Counters are per tenant and UTC day (`<prefix>quota:<tenant>:<YYYY-MM-DD>`), settle against the
  day of the reservation, and expire at the end of the following day.

## Consequences

- If every estimate is an upper bound, the day's total stays below `tokensPerDay` plus one
  request, whatever the concurrency or number of replicas. Measured with two gateway processes on
  one Redis: 50 094 tokens charged against a 50 000 limit, one request being 253 tokens, and the
  counter equal to the sum of the admitted requests' usage
  ([performance.md](../performance.md#rate-limiter-and-quota)).
- Disconnecting just before the final chunk, or provoking an output-filter block, does not make
  a stream free.
- Cost: reservations make the quota conservative near the limit. Without `max_tokens`, each
  request reserves 1024 completion tokens, so a tenant close to its limit is refused while
  budget may remain.
- Cost: underestimates widen the bound. Without `max_tokens` and with long completions, or with
  a provider tokeniser that counts more tokens than the gateway's estimate, the overshoot grows
  by the sum of those underestimates over the requests in flight at the boundary.
- Cost: a replica that dies between reservation and settlement leaves the estimate charged; the
  error is towards the tenant paying for what it plausibly used.
- Cost: the day comes from each gateway's clock; replicas with skewed clocks may count a few
  seconds of traffic around midnight against different days.

## Alternatives rejected

- Check-then-charge: overshoot bounded only by everything in flight.
- Charging only provider-reported usage: cut-short streams become free.
- Refusing requests whose estimate does not fit the remaining budget: a large request would be
  refused while budget remains; admission keeps `used < limit` so it is simply the last one.
