# Runbook

For the engineer on call for `genai-gateway`. Each alert section has a fixed anchor that alert
rules link to. Every PromQL expression below was evaluated against a real Prometheus scraping a
locally running gateway, and every log field was read from its JSON logs (see
[How this runbook was verified](#how-this-runbook-was-verified)).

Conventions:

- Metrics carry the prefix `gateway_` and come from `/metrics` (on `server.adminPort` if set,
  otherwise the main port). The queries assume the Prometheus job is called `genai-gateway`;
  adjust the `job` matcher if yours differs.
- Logs are one JSON object per line on stdout. Every line has `level`, `time`, `service`
  (`genai-gateway`) and `msg`; request-scoped lines also have `requestId`.
- The examples use `jq` on a log file or stream, for example `kubectl logs <pod> | jq ...`.
- Counters whose label values are known from config start at 0 when the process starts, so
  `rate()` and `increase()` see their first increment: HTTP requests per API route and status,
  upstream attempts per provider and outcome, rate-limit refusals per tenant, content-filter
  rules, PII entities, tool calls per alias and provider, and (with Redis) limit-store
  operations; `gateway_circuit_state` starts at 0 for every target.
  `gateway_chat_requests_total` is the exception: its label combinations
  (tenant, model, provider, outcome) appear at their first increment, so an outcome that has
  happened once since the process started shows a rate of 0 there; look at the raw counter
  value when investigating rare errors.

Contents:

- [Finding one request: from `x-request-id` or `x-trace-id` to logs and trace](#finding-one-request)
- Alerts: [high-error-rate](#high-error-rate), [high-latency](#high-latency),
  [circuit-open](#circuit-open), [upstream-failures](#upstream-failures),
  [limits-store-errors](#limits-store-errors), [quota-exhaustion](#quota-exhaustion),
  [gateway-down](#gateway-down)
- [Troubleshooting a single failed request](#troubleshooting-a-single-failed-request)
- [Deploys, restarts and shutdown](#deploys-restarts-and-shutdown)
- [Reading the gateway's own signals](#reading-the-gateways-own-signals)

## Finding one request

Every response from the gateway's request pipeline carries `x-request-id`. When tracing is
enabled (`OTEL_EXPORTER_OTLP_ENDPOINT` set), every response except probes and `/metrics` also
carries `x-trace-id`, errors such as `401` and `404` included.

1. Ask the caller for `x-request-id` (and `x-trace-id` if present). A well-formed inbound
   `x-request-id` (`[A-Za-z0-9._:-]`, at most 128 characters) is reused, so a caller's own id
   works too.
2. All log lines of the request share `requestId`. The access log line is the one with
   `msg == "request completed"`:

   ```sh
   jq -c 'select(.requestId == "REQUEST_ID")' gateway.log
   jq -c 'select(.requestId == "REQUEST_ID" and .msg == "request completed")
          | {status, errorCode, model, provider, durationMs, promptTokens, completionTokens,
             usageEstimated, traceId}' gateway.log
   ```

   Access log fields: `tenantId`, `method`, `route`, `model` (the alias), `provider`, `status`,
   `errorCode`, `durationMs`, `promptTokens`, `completionTokens`, `usageEstimated`, `traceId`.
   Fields without a value are omitted. A client that disconnected is logged with `status: 499`.

3. With tracing on, `traceId` in the access log equals `x-trace-id`. Open that trace id in the
   trace backend. The tree is: a `SERVER` span `POST /v1/chat/completions` (attributes include
   `tenant.id`, `gateway.request_id`, `gen_ai.request.model`, `gen_ai.response.model`,
   `gen_ai.provider.name`, token usage, `error.type`), child spans `pipeline.<module>` and one
   `CLIENT` span `chat <upstream model>` per upstream attempt with `gateway.attempt` and, on
   failure, `error.type` set to the failure kind.
4. Response headers tell the routing outcome without logs: `x-gateway-provider`,
   `x-gateway-upstream-model`, `x-gateway-attempts` (more than 1 means retries or fallback).

A response without `x-request-id` did not come from the gateway's request pipeline: it is
Node's `431` (headers too large) or `408` (request too slow), or something in front of the
gateway (proxy, load balancer). A request refused during a shutdown drain does carry it (`503
shutting_down`).

## Alerts

### high-error-rate

**Meaning.** A high share of chat requests end with a server-side error outcome. It is measured
on `gateway_chat_requests_total`, not on HTTP status: a stream that fails after it has started
was already sent as `200`, and only its `outcome` records the error.

**User impact.** Clients receive `502`/`503`/`504` (or an SSE error event mid-stream) or
`500 internal_error`. Client errors (`4xx`) are excluded on purpose.

**Confirm.**

```promql
# Error ratio (alert expression; threshold e.g. > 0.05 for 5m)
sum(rate(gateway_chat_requests_total{outcome=~"upstream_.*|internal_error|limits_unavailable"}[5m]))
  / sum(rate(gateway_chat_requests_total[5m]))

# Which outcome, alias and provider
sum by (outcome, model, provider) (rate(gateway_chat_requests_total{outcome!="success"}[5m]))

# HTTP view (misses mid-stream failures)
sum by (route, status) (rate(gateway_http_requests_total{status=~"5.."}[5m]))
```

Logs: `upstream request failed` (warn, `code`, `upstreamFailures[]` with `provider`, `model`,
`kind`, `status`, `detail`), `stream terminated with an error` (warn, same fields, stream had
started), `request failed` (error, `internal_error`, with `err`).

```sh
jq -c 'select(.msg == "upstream request failed" or .msg == "stream terminated with an error")
       | {requestId, code, upstreamFailures}' gateway.log
jq -c 'select(.msg == "request failed") | {requestId, err}' gateway.log
```

**Likely causes, most likely first.**

1. A provider is failing or slow: outcomes `upstream_error`, `upstream_unavailable`,
   `upstream_timeout`. Continue with [upstream-failures](#upstream-failures) and
   [circuit-open](#circuit-open).
2. A target is misconfigured (revoked provider key, retired model) and the alias has no
   working fallback: `upstreamFailures[].kind` is `auth` or `not_found`.
3. The limits store is down and a limit is `fail-closed`: outcome `limits_unavailable`. See
   [limits-store-errors](#limits-store-errors).
4. A gateway bug, usually after a deploy: outcome `internal_error`, `request failed` log lines.
   Compare `gateway_build_info{revision}` with the deploy time.

**Mitigation.** Find the outcome first. For one failing provider: add or reorder a fallback
target for the affected aliases and roll the config out. For `auth`: rotate the provider key in
the secret and restart replicas one by one. For `internal_error` after a deploy: roll back.

**Do not.** Do not raise `resilience.maxRetries` during a provider outage: every retry is
another call to a struggling upstream. Do not restart every replica at once: it drops streams in
flight beyond the grace period and resets circuit breakers, which then have to re-learn the
outage.

### high-latency

**Meaning.** Streamed time to first token, or non-streamed request duration, is above target.

**User impact.** Slow answers; clients with short timeouts give up (seen as `499` in logs).

**Confirm.**

```promql
# Streams: p95 time to first token per alias, as clients see it
histogram_quantile(0.95, sum by (le, model) (rate(gateway_chat_time_to_first_token_seconds_bucket{stage="client"}[5m])))

# The same at the provider: the gap between the two is the gateway's output pipeline
histogram_quantile(0.95, sum by (le, model) (rate(gateway_chat_time_to_first_token_seconds_bucket{stage="upstream"}[5m])))

# Chat route duration p95 (includes whole stream durations: use for non-streamed traffic)
histogram_quantile(0.95, sum by (le) (rate(gateway_http_request_duration_seconds_bucket{route="/v1/chat/completions"}[5m])))

# Upstream attempts per chat request: above 1 means retries or fallback
sum(rate(gateway_upstream_attempts_total{outcome!="circuit_open"}[5m]))
  / sum(rate(gateway_chat_requests_total[5m]))

# Gateway saturation
max by (instance) (gateway_nodejs_eventloop_lag_p99_seconds)
sum by (instance) (rate(gateway_process_cpu_seconds_total[5m]))
sum by (instance) (gateway_http_requests_in_flight)
sum by (instance) (gateway_chat_active_streams)
```

Logs: slow requests and their attempts.

```sh
jq -c 'select(.msg == "request completed" and .durationMs > 5000)
       | {requestId, model, provider, status, durationMs}' gateway.log
```

Two measurement caveats:

- `gateway_chat_time_to_first_token_seconds` has two stages. `stage="client"` is observed when
  the first content leaves for the client, after the output content filter, which holds back
  32 characters (about +160 ms at 4 characters per chunk and 20 ms per chunk,
  [performance.md](performance.md#streaming)); the alert and the SLO use it. `stage="upstream"`
  is observed when the provider's first chunk arrives. A large gap between them with normal
  provider latency points at the content filter's hold-back, not the provider.
- `gateway_http_request_duration_seconds` for the chat route includes streams from start to
  end, so its percentiles move with completion length.

**Likely causes.**

1. The provider is slow: time to first token up, attempts per request about 1, gateway CPU and
   event-loop lag normal.
2. Retries and backoff: attempts per request above 1; `upstream_attempts_total` shows `timeout`,
   `rate_limited` or `server`. Each retry waits up to `backoffMaxMs`.
3. Gateway saturation: one replica's CPU near one core (`rate(..._cpu_seconds_total)` near 1),
   event-loop lag rising, in-flight requests growing. One process handled about 8 000 small
   non-streamed requests per second on the benchmark machine before saturating
   ([performance.md](performance.md#gateway-overhead)); real limits are lower with TLS and larger
   bodies.
4. Slow Redis: each limiter call is bounded by `commandTimeoutMs` (default 100 ms); look for
   `gateway_limits_store_errors_total`.

**Mitigation.** Provider: fail over by putting a faster target first. Retries: check
[upstream-failures](#upstream-failures). Saturation: add replicas. Redis: see
[limits-store-errors](#limits-store-errors).

**Do not.** Do not raise `resilience.timeoutMs` to make timeouts go away: it holds connections
and streams longer and delays fallback. Do not switch off the content filter for a tenant to
gain time to first token without the owner's agreement; it is a policy control.

### circuit-open

**Meaning.** A target's circuit breaker is open: it failed `failureThreshold` consecutive times
and is skipped until a probe succeeds after `cooldownMs`. State is per replica.

**User impact.** None visible if the alias has a working fallback (but traffic, cost and model
quality shift to the fallback). Without one, requests for the alias fail fast with
`503 upstream_unavailable`.

**Confirm.**

```promql
# Alert expression
max by (provider, model) (gateway_circuit_state) == 2

# Requests that skipped the target
sum by (provider) (rate(gateway_upstream_attempts_total{outcome="circuit_open"}[5m]))

# What the failures were before it opened
sum by (provider, outcome) (rate(gateway_upstream_attempts_total{outcome!~"success|circuit_open"}[5m]))
```

`gateway_circuit_state` is 0 closed, 1 half-open, 2 open, with a series for every configured
target from startup. The open-to-half-open transition happens on the next request after `cooldownMs`,
so without traffic the gauge stays at 2.

Logs: in `upstreamFailures[]`, the skipped target appears with `kind: "circuit_open"`; earlier
lines for the same target show the real failure `kind`, `status` and `detail`.

```sh
jq -c 'select(.upstreamFailures) | .upstreamFailures[] | select(.kind != "circuit_open")
       | {provider, model, kind, status, detail}' gateway.log | sort | uniq -c
```

**Likely causes.**

1. Provider outage or overload: kinds `server`, `network`, `timeout`.
2. Provider rate limiting: kind `rate_limited` (429). It counts towards opening on purpose.
3. Configuration: kind `auth` (401/403: key revoked, expired or lacking access) or `not_found`
   (404: model renamed or retired). These fail every request and open the circuit quickly.

**Mitigation.** `auth`: rotate the key in the provider secret, restart replicas one at a time.
`not_found`: correct the `model` of the target and roll out. Outage: confirm on the provider's
status page; the circuit closes by itself once a probe succeeds.

**Do not.** Do not restart replicas to "reset" circuits during a real outage: they re-open after
`failureThreshold` failures per replica, at the cost of those failed requests. Do not lower
`failureThreshold` to 1: a single blip would then divert traffic.

### upstream-failures

**Meaning.** A high share of upstream attempts to a provider fail. With fallback and retries,
clients may not see it yet.

**User impact.** Added latency (retries, backoff) and, when every target fails, `5xx` errors.

**Confirm.**

```promql
# Failure ratio per provider (alert expression; e.g. > 0.1 for 5m)
sum by (provider) (rate(gateway_upstream_attempts_total{outcome!~"success|circuit_open"}[5m]))
  / sum by (provider) (rate(gateway_upstream_attempts_total{outcome!="circuit_open"}[5m]))

# By failure kind
sum by (provider, outcome) (rate(gateway_upstream_attempts_total{outcome!~"success|circuit_open"}[5m]))
```

What each `outcome` (an `UpstreamError` kind) means:

| outcome        | Upstream signal                       | Retried | Falls back | Opens circuit |
| -------------- | ------------------------------------- | ------- | ---------- | ------------- |
| `timeout`      | 408, or no first byte / idle too long | yes     | yes        | yes           |
| `network`      | connection refused or reset, DNS      | yes     | yes        | yes           |
| `rate_limited` | 429                                   | yes     | yes        | yes           |
| `server`       | 5xx (incl. 529), malformed stream     | yes     | yes        | yes           |
| `auth`         | 401, 403                              | no      | yes        | yes           |
| `not_found`    | 404                                   | no      | yes        | yes           |
| `client`       | other 4xx                             | no      | no         | no            |

The `detail` in `upstreamFailures[]` is a redacted, truncated summary of the provider's error
body (at most 200 characters).

**Likely causes.** Provider incident; provider rate limits reached (`rate_limited`); network
egress problems (`network` for every provider at once); a deploy that changed a provider's
`baseUrl`, key or model (`auth`, `not_found`); `client` errors from a request shape the provider
rejects (for example a `max_tokens` above the model's limit).

**Mitigation.** As for [circuit-open](#circuit-open). For `rate_limited`, ask the provider for
more capacity or lower tenant rate limits; for `client`, find the request pattern in the logs
and fix the client or the alias.

**Do not.** Do not read a low client error rate as "the provider is fine": fallback hides
failures from clients and moves cost to the fallback provider.

### limits-store-errors

**Meaning.** Redis operations of the rate limiter or quota failed or timed out. `op` is one of
`rate_limit`, `quota_check`, `quota_reserve`, `quota_settle`, `connection`.

**User impact.** With the default policy (`fail-open`) none directly: requests are admitted
without rate limiting or quota, responses lack `x-ratelimit-*` headers, and usage of requests
that end during the outage is not counted. With `fail-closed`, chat requests get
`503 limits_unavailable` with `retry-after: 1`.

**Confirm.**

```promql
# Alert expression
sum by (op) (rate(gateway_limits_store_errors_total[5m])) > 0

# Requests refused because of a fail-closed policy
sum(rate(gateway_chat_requests_total{outcome="limits_unavailable"}[5m]))
```

- `/readyz` on the admin port reports the live state in `checks`, for example
  `{"status":"ready","checks":{"limitsStore":"down"}}`. Readiness stays `ready` on purpose (see
  [ADR 0011](adr/0011-readiness-and-redis-health.md)).
- Logs: `limit store unavailable` (warn) with `op`, `error` and `suppressedSinceLastLog`; at most
  one line per 10 seconds, so count the metric, not the lines.

  ```sh
  jq -c 'select(.msg == "limit store unavailable") | {time, op, error, suppressedSinceLastLog}' gateway.log
  ```

- From a host that can reach Redis: `redis-cli -u "$REDIS_URL" ping` and
  `redis-cli -u "$REDIS_URL" --latency`.

**Likely causes.** Redis down, restarting or failing over; network policy or DNS change; Redis
slower than `commandTimeoutMs` (100 ms by default: CPU saturation, a persistence fork, large
keys); a wrong `REDIS_URL` in a new rollout (then the new replicas stay `starting` and never get
traffic).

**Mitigation.** Restore Redis. Nothing needs to be done on the gateway afterwards: the client
reconnects, and scripts are reloaded automatically on `NOSCRIPT`. If Redis restarted without
persistence, today's quota counters restarted from zero; tell the owners of tenants with hard
budgets.

**Do not.** Do not restart gateways to "fix" Redis: it changes nothing and drops long streams.
Do not switch `limits.store` to `memory` in a multi-replica deployment as a stop-gap: every
replica then admits the full limit. Do not switch the policy to `fail-closed` during an outage
unless the quota is a hard spending cap: it turns the outage into a chat outage.

### quota-exhaustion

**Meaning.** Tenants are being refused by their own limits: `rate_limit_exceeded` (requests per
minute) or `quota_exceeded` (tokens per UTC day).

**User impact.** That tenant gets `429` with `retry-after`: seconds for the rate limit, until the
next UTC midnight for the quota. Other tenants are unaffected.

**Confirm.**

```promql
# Alert expression
sum by (tenant, reason) (increase(gateway_rate_limited_total[15m])) > 0

# Consumption by tenant (counter is per replica and restarts at zero with the process)
sum by (tenant, type) (increase(gateway_tokens_total[1h]))
```

The authoritative quota counter (Redis store) is one key per tenant and UTC day:

```sh
redis-cli -u "$REDIS_URL" GET "genai-gateway:quota:TENANT:$(date -u +%F)"
```

(`genai-gateway:` is the default `limits.redis.keyPrefix`.) It includes reservations of requests
in flight. Access log lines have `status: 429` and `errorCode` `rate_limit_exceeded` or
`quota_exceeded`.

**Likely causes.** Legitimate growth; a client in a retry loop (many requests, often identical,
from one tenant); a leaked key; clients that set no `max_tokens`, so each request reserves 1024
completion tokens until it settles, which refuses requests early when the tenant is near its
limit; a quota set too low.

**Mitigation.** Talk to the tenant owner. Raise `rateLimit` or `quota` in config and roll it out.
For a leaked key, remove its digest from `apiKeyHashes` and roll out.

**Do not.** Do not `DEL` the Redis quota key to "reset" a tenant: requests in flight settle by
adding the difference between their reservation and their usage, so after a delete the counter
can go negative and the tenant gets more than a day's budget. Change the config instead.

### gateway-down

**Meaning.** Prometheus cannot scrape gateway replicas, or replicas restart.

**User impact.** Fewer replicas serving: higher latency, or a full outage if none is ready.

**Confirm.**

```promql
up{job="genai-gateway"} == 0
count(up{job="genai-gateway"} == 1)
changes(gateway_process_start_time_seconds[15m])
```

Then probe a replica directly: `GET /healthz` (liveness, `200 {"status":"ok"}` while the process
runs) and `GET /readyz` (`200` only when `ready`). Startup and shutdown log lines:

| Log line                                                                                            | Meaning                                                                   |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `Invalid configuration (...)` on stderr, exit code 1                                                | Config file or an environment variable it references is invalid           |
| `Fatal: ...` on stderr, exit code 1                                                                 | Startup failed for another reason (for example port in use)               |
| `limit store unreachable at startup; retrying in the background`                                    | Redis not reachable; `/readyz` stays `503 starting` until it is           |
| `shutting down: readiness is 503, still serving until the delay ends` (`signal`, `shutdownDelayMs`) | SIGTERM/SIGINT received; the listener keeps serving for `shutdownDelayMs` |
| `listener closed; draining in-flight requests` (`inFlight`)                                         | The delay is over; new connections are refused                            |
| `grace period elapsed; exiting with requests in flight` (`inFlight`)                                | Drain exceeded `shutdownGraceMs` with requests still running; exit code 1 |
| `second stop signal; exiting without completing the drain`                                          | A second SIGTERM/SIGINT; exit code 1                                      |
| `shutdown complete`                                                                                 | Clean exit, code 0                                                        |

**Likely causes.** Crash loop on invalid config or a missing secret variable (the message lists
every problem); readiness stuck at `starting` because Redis was never reachable; the process
killed for memory (too many open streams for the memory limit,
[performance.md](performance.md#backpressure)); node or network problems.

**Mitigation.** Roll back the config or secret change; fix Redis reachability for `starting`;
add replicas or memory for OOM kills.

**Do not.** Do not remove or loosen the readiness probe to get replicas into rotation: a replica
that never reached Redis would serve with a broken limiter.

## Troubleshooting a single failed request

Find the access log line first ([Finding one request](#finding-one-request)); `errorCode` is the
`code` the client received. Every error body has the shape
`{"error":{"type","code","message","request_id"}}`.

| code                   | HTTP | What happened                                                                                                                                                                                                                                                                                            | Where to look                                                                                                                                                                                                       | Who fixes it      |
| ---------------------- | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| `validation_failed`    | 400  | Body is not JSON, not `application/json`, or fails the schema (unknown keys are rejected), including the tool-calling rules: a `tool` message that answers no call of the assistant turn before it, a call left unanswered, history arguments that are not a JSON object, a `tool_choice` naming no tool | The `message` names the field (e.g. `messages[3].tool_call_id: does not match a tool call of the preceding assistant message`); logged only at `debug`                                                              | Client            |
| `template_error`       | 400  | Unknown template id, missing or unused variable                                                                                                                                                                                                                                                          | `message`; `templates` in config                                                                                                                                                                                    | Client or config  |
| `content_filtered`     | 400  | A `block` rule matched input or output                                                                                                                                                                                                                                                                   | `content filter blocked` log line with the same `requestId`: `rule`, `stage`; `gateway_content_filter_total`. Output blocked mid-stream is not an error: the stream ends with `finish_reason: content_filter` (200) | Policy owner      |
| `invalid_api_key`      | 401  | Missing, malformed, unknown or repeated `Authorization` header                                                                                                                                                                                                                                           | Access log has no `tenantId`. Check the header is exactly one `Bearer <key>`                                                                                                                                        | Client            |
| `model_not_allowed`    | 403  | Alias exists but not in the tenant's `allowedModels`                                                                                                                                                                                                                                                     | Tenant config                                                                                                                                                                                                       | Config            |
| `model_not_found`      | 404  | Alias does not exist                                                                                                                                                                                                                                                                                     | `models[].alias` in config; `GET /v1/models` lists the tenant's aliases                                                                                                                                             | Client or config  |
| `not_found`            | 404  | Unknown route or method (also `/metrics` and probes on the main port when `adminPort` is set)                                                                                                                                                                                                            | Request path                                                                                                                                                                                                        | Client            |
| `payload_too_large`    | 413  | Body over `server.bodyLimitBytes`                                                                                                                                                                                                                                                                        | Request size                                                                                                                                                                                                        | Client or config  |
| `rate_limit_exceeded`  | 429  | Tenant's requests-per-minute bucket is empty; `retry-after` in seconds                                                                                                                                                                                                                                   | `x-ratelimit-*` headers; [quota-exhaustion](#quota-exhaustion)                                                                                                                                                      | Client or config  |
| `quota_exceeded`       | 429  | Tenant's daily token quota used up; `retry-after` until next UTC midnight                                                                                                                                                                                                                                | Redis quota key; [quota-exhaustion](#quota-exhaustion)                                                                                                                                                              | Config            |
| `upstream_error`       | 502  | All targets failed and not all were unavailable or timed out, or a `client` failure                                                                                                                                                                                                                      | `upstream request failed` (or `stream terminated with an error`) with `upstreamFailures[]`; `x-gateway-attempts`                                                                                                    | Operator/provider |
| `upstream_unavailable` | 503  | Every target was unreachable (`network`) or skipped (`circuit_open`)                                                                                                                                                                                                                                     | `upstreamFailures[].kind`; [circuit-open](#circuit-open)                                                                                                                                                            | Operator/provider |
| `upstream_timeout`     | 504  | Every target timed out (no first byte within `timeoutMs`, or idle between chunks)                                                                                                                                                                                                                        | `upstreamFailures[].kind == "timeout"`; trace attempt spans                                                                                                                                                         | Provider          |
| `limits_unavailable`   | 503  | Redis failed and the policy is `fail-closed`; `retry-after: 1`                                                                                                                                                                                                                                           | `request refused` (warn) with `code`; [limits-store-errors](#limits-store-errors)                                                                                                                                   | Operator          |
| `shutting_down`        | 503  | The replica was draining: the request arrived on an open connection after the listener closed                                                                                                                                                                                                            | `request refused` (warn) with `code`; shutdown log lines ([gateway-down](#gateway-down)). Never processed, safe to retry                                                                                            | Nobody (retry)    |
| `internal_error`       | 500  | Unexpected error; message is generic                                                                                                                                                                                                                                                                     | `request failed` (level `error`) with `err` and stack, same `requestId`                                                                                                                                             | Gateway developer |

Two outcomes without an error code:

- **Stream ended early with an error event.** The response was `200`, then the last event was
  `data: {"error":{...}}` with no `[DONE]`. The access log shows `status: 200` and `errorCode`
  (for example `upstream_error`), and a `stream terminated with an error` line explains it.
  Retry and fallback are not possible once content has been sent
  ([ADR 0003](adr/0003-retry-and-fallback-before-first-byte.md)).
- **Client disconnected.** Logged with `status: 499` and counted as
  `outcome="client_disconnected"`; for streams there is also `client disconnected during stream`.
  The tenant is charged for what the upstream produced (`usageEstimated: true`).

## Deploys, restarts and shutdown

### Shutdown and rollouts

On SIGTERM or SIGINT the gateway shuts down in two steps
([architecture](architecture.md#shutdown)):

1. **Unready, still serving** for `server.shutdownDelayMs` (default 1 s). `/readyz` answers
   `503 shutting_down` at once, while the listener keeps accepting and serving every request
   normally. Each response carries `connection: close`, so keep-alive clients (and proxies with
   pooled connections) reconnect, through a load balancer that no longer routes here.
2. **Drain** for up to `server.shutdownGraceMs` (default 10 s). The listener closes and idle
   connections are closed. In-flight requests and open streams finish, and each connection
   closes as soon as its response is complete, so the process exits 0 as soon as the last one
   ends. A request that still arrives on an open connection gets `503 shutting_down` (with the
   envelope and `x-request-id`; it was not processed, so retrying it is safe). If the drain is
   not over when the grace period ends, the process logs
   `grace period elapsed; exiting with requests in flight` with the count and exits 1; streams
   still running are cut without an SSE error event.

A second signal exits immediately with code 1. Repeats within 500 ms of the first are ignored:
under `npm start`, one Ctrl-C reaches the gateway twice (from the terminal and forwarded by npm).

**Choosing the numbers.** `shutdownDelayMs` must cover the time between SIGTERM and the moment
the load balancer stops sending new requests:

- **Kubernetes.** Pod deletion removes the pod from its EndpointSlices regardless of probes, but
  kube-proxy and ingress controllers pick the change up a few seconds later, and SIGTERM is sent
  only after the `preStop` hook. The manifests use a 5 s `preStop` sleep for that propagation
  (the process is not yet aware and serves normally), then `shutdownDelayMs` 5 s, during which
  keep-alive connections (which endpoint removal does not move) are closed after their next
  response, then `shutdownGraceMs` 40 s. `preStop + shutdownDelayMs + shutdownGraceMs` = 50 s
  must stay below `terminationGracePeriodSeconds` (60 s; the margin covers closing Redis and
  flushing spans), or the kubelet kills the pod mid-drain. The readiness probe (period 5 s,
  failure threshold 2) would need up to 10 s to notice the 503, which is why routing does not
  rely on it during shutdown.
- **A load balancer that only polls `/readyz`.** Set `shutdownDelayMs` to at least its check
  interval times its unhealthy threshold, plus its own propagation delay.
- **Compose / local.** nginx has no active health checks; the 2 s delay moves its pooled
  connections, and after it nginx retries refused connections on the other replica.

`shutdownGraceMs` should exceed the longest stream you expect to finish during a rollout; raise
the termination grace period with it. Measured: 300 of 300 in-flight streams completed and the
process exited 30 ms after the last one; no request routed by a readiness-polling client failed
([performance.md](performance.md#zero-drop-shutdown)). On Kubernetes, the [kind end-to-end test](../deploy/README.md#kubernetes)
(CI job `k8s-e2e`) restarts both pods with `kubectl rollout restart` under request and stream
load and fails on any failed request or unfinished stream; it does not cover multiple nodes or a
cloud load balancer.

## Reading the gateway's own signals

What each metric means and what a healthy system looks like. "Healthy" values marked as
measured come from the benchmark machine ([performance.md](performance.md)); treat them as
orders of magnitude, not targets.

| Metric                                                                         | Meaning                                                                                                                                               | Healthy                                                                                                                                           |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gateway_http_requests_total{route,method,status}`                             | Every HTTP response by route template (`unmatched` for unknown paths). Streams count with the status sent at the start (200), even if they fail later | 5xx near zero; 4xx depends on clients                                                                                                             |
| `gateway_http_request_duration_seconds{route}`                                 | Histogram of total request duration, streams included end to end                                                                                      | 0.1 to 1 ms added at the median below saturation on loopback (measured)                                                                           |
| `gateway_http_requests_in_flight`                                              | API requests currently being handled (probes and `/metrics` are not counted, so an idle replica reports 0)                                            | Proportional to traffic times latency; steady growth means saturation or a stuck upstream                                                         |
| `gateway_chat_requests_total{tenant,model,provider,outcome}`                   | Chat requests by outcome: `success`, an error `code`, or `client_disconnected`. The source of truth for error rates                                   | `success` dominates; `upstream_*` near zero                                                                                                       |
| `gateway_chat_time_to_first_token_seconds{model,provider,stage}`               | Request start to first content: `stage="client"` when it leaves for the client (after the content filter's hold-back), `stage="upstream"` on arrival  | `upstream`: provider TTFT plus about 1 ms (measured); `client`: the same plus the hold-back when the filter is on                                 |
| `gateway_chat_active_streams`                                                  | Open SSE responses                                                                                                                                    | Tracks traffic; returns to 0 when idle                                                                                                            |
| `gateway_tokens_total{tenant,model,provider,type}`                             | Charged tokens (`prompt`, `completion`), including estimates for cut-short streams                                                                    | Follows traffic; sudden jumps per tenant deserve a look                                                                                           |
| `gateway_upstream_attempts_total{provider,outcome}`                            | Every upstream call by outcome (`success`, an `UpstreamError` kind) plus skipped targets (`circuit_open`)                                             | Attempts per chat request about 1.0                                                                                                               |
| `gateway_circuit_state{provider,model}`                                        | 0 closed, 1 half-open, 2 open; every configured target from startup                                                                                   | 0 everywhere                                                                                                                                      |
| `gateway_rate_limited_total{tenant,reason}`                                    | Requests refused by `rate_limit` or `quota`                                                                                                           | Zero or explained by known tenants                                                                                                                |
| `gateway_limits_store_errors_total{op}`                                        | Failed or timed-out Redis operations                                                                                                                  | Zero                                                                                                                                              |
| `gateway_content_filter_total{rule,action,stage}`                              | Rule matches (`block`/`flag`, `input`/`output`)                                                                                                       | Stable; a spike is either abuse or a too-broad rule                                                                                               |
| `gateway_pii_masked_total{entity}`                                             | Masked values by entity (`email`, `phone`, `iban`, `card`)                                                                                            | Stable relative to traffic                                                                                                                        |
| `gateway_tool_calls_total{model,provider}`                                     | Tool calls the upstream generated, per alias and provider (no tool name: it is client data)                                                           | Follows tool traffic; calls per request far above the usual mean a client loop that does not converge                                             |
| `gateway_build_info{version,revision,nodejs_version}`                          | Constant 1, labelled with the running build                                                                                                           | One revision per rollout                                                                                                                          |
| `gateway_nodejs_eventloop_lag_p99_seconds`                                     | Event-loop delay; the first sign of CPU saturation in a Node process. Sampled at 10 ms resolution, so an idle process reports about 0.011 s           | About 0.011 s idle and up to 300 streams; it rose to 0.043 to 0.060 s at 1 000 concurrent streams, where time to first token also rose (measured) |
| `gateway_process_cpu_seconds_total`                                            | CPU time; `rate()` near 1 means the single event-loop thread is saturated                                                                             | Well below 1 per replica                                                                                                                          |
| `gateway_process_resident_memory_bytes`, `gateway_nodejs_heap_size_used_bytes` | Memory. Per open stream it is bounded by socket buffers and the pipeline's windows, not by the length of the output                                   | Heap minimum per 30 s window flat at constant traffic; RSS moves by tens of MiB as the heap grows and shrinks (measured over a 5-minute soak)     |

## How this runbook was verified

A gateway built from this repository ran locally as two replicas sharing a spawned
`redis-server` (one `fail-open`, one `fail-closed`), with mock providers using failure injection
(`failRate`, `failWith`, `streamFailAfterChunks`), an `openai-compatible` provider pointing at a
header-recording server, and tracing enabled against a stub OTLP endpoint. Four rounds of traffic
produced every error code in the table above except `internal_error` (which needs a bug), a
fallback after an `auth` failure, open circuits, a mid-stream failure and, after the Redis
process was killed, fail-open admissions and `limits_unavailable`. A local Prometheus 3.14
scraped both admin ports every second (job `genai-gateway`); every PromQL expression in this
document was evaluated through its HTTP API and returned a non-empty result for the induced
condition. Log field names and messages were read from the replicas' JSON output. The same run
confirmed that an inbound `x-request-id` is reused, that fail-open responses carry no
`x-ratelimit-*` headers, and that `/readyz` stays `200` with `"limitsStore":"down"` during the
Redis outage. Client disconnects were not induced in this run; they are covered by the gateway's
integration tests.

Changed since that run, and checked separately: the shutdown sequence and its log lines (bench
`shutdown` scenario and integration tests), the trace-context policy (new trace and link by
default, no `tracestate` upstream; integration tests only), and the metrics changes. For the
latter, one gateway with the compose config (in-memory limits) was scraped every second by a
local Prometheus 3.14 while streamed and failing requests ran: both TTFT queries above returned
per-alias values (p95 0.24 s at `stage="client"` against 0.10 s at `stage="upstream"`, the
content filter's hold-back), `gateway_http_requests_in_flight` was 0 at rest, the zero-valued
`gateway_upstream_attempts_total` and `gateway_circuit_state` series were present before any
failure, and the first `quota_exceeded` of a tenant showed in
`increase(gateway_rate_limited_total{reason="quota"}[10m])` on the next scrape.
