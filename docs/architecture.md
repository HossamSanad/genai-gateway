# Architecture

`genai-gateway` is a self-hosted gateway that gives applications one authenticated, observable,
policy-enforcing API in front of several LLM providers. Applications talk to the gateway with an
OpenAI-compatible request; the gateway authenticates the tenant, applies an orchestration pipeline
(prompt templating, PII masking, content filtering), routes to a provider with retries and
fallback, and records metrics, traces and logs.

This document is the contract for the codebase. Code and this file must agree; if they diverge,
fix one of them in the same change.

## Goals and non-goals

Goals

- One stable API for many providers, so applications never import a provider SDK.
- Multi-tenancy: per-tenant API keys, model allow-lists, rate limits and token quotas.
- Safe by default: no prompt content in logs, hashed API keys, strict input validation.
- Operable: Prometheus metrics, OpenTelemetry traces, structured logs, health probes.
- Runs with zero external dependencies and zero API keys (deterministic mock provider), so CI and
  local demos are fully reproducible.

Non-goals (documented, not built)

- Distributed rate limiting. Limits are in-process behind an interface; a Redis implementation is
  the obvious next step and is listed in the roadmap.
- Model-based content moderation. The filter is rule-based behind an interface.
- A management UI or a database. Configuration is a validated YAML file plus environment variables.

## Repository layout

```
genai-gateway/
├── package.json                 npm workspaces root (Node >= 22.13, TypeScript strict, ESM)
├── tsconfig.base.json
├── eslint.config.js
├── packages/
│   ├── gateway/                 @genai-gateway/server  — the service
│   │   ├── src/
│   │   │   ├── index.ts         process entry: load config, start server, graceful shutdown
│   │   │   ├── app.ts           buildApp(deps): FastifyInstance — no side effects, used by tests
│   │   │   ├── container.ts     buildDeps(config): wires concrete implementations
│   │   │   ├── errors.ts        GatewayError + error codes + HTTP mapping
│   │   │   ├── config/          zod schema, YAML loader, env interpolation
│   │   │   ├── domain/          provider-neutral request/response/chunk/usage types
│   │   │   ├── providers/       Provider interface, mock, openai-compatible, anthropic, registry
│   │   │   ├── routing/         model alias resolution, retry, circuit breaker, fallback
│   │   │   ├── pipeline/        PipelineModule interface, templating, masking, content filter
│   │   │   ├── auth/            API-key authentication, tenant resolution
│   │   │   ├── limits/          rate limiter (token bucket), token quota
│   │   │   ├── observability/   logger, metrics, tracing
│   │   │   └── routes/          chat-completions, models, health, metrics
│   │   └── test/                unit + integration tests (vitest)
│   └── sdk/                     @genai-gateway/sdk — typed client with streaming and retries
├── examples/                    runnable usage examples built on the SDK
├── deploy/                      docker-compose (gateway + Prometheus + Grafana), Kubernetes manifests
├── .github/workflows/           ci, codeql, release
├── Dockerfile
└── docs/
```

Dependency rule: `routes → (auth, limits, pipeline, routing, observability) → providers → domain`.
`domain` and `errors` import nothing from the rest of the app. Nothing imports from `routes`.

## Technology

| Concern     | Choice                                                  |
| ----------- | ------------------------------------------------------- |
| Runtime     | Node.js 22, ESM, native `fetch`                         |
| Language    | TypeScript, `strict` + `noUncheckedIndexedAccess`       |
| HTTP        | Fastify 5                                               |
| Validation  | zod                                                     |
| Logging     | pino                                                    |
| Metrics     | prom-client                                             |
| Tracing     | OpenTelemetry API + OTLP/HTTP exporter (enabled by env) |
| Tests       | vitest, Fastify `inject`, local fake upstream servers   |
| Lint/format | ESLint (typescript-eslint) + Prettier                   |

No provider SDKs: adapters call provider HTTP APIs directly with `fetch`. This keeps the
dependency surface small and makes the translation layer explicit and testable.

## Public HTTP API

All `/v1/*` routes require `Authorization: Bearer <api key>`.

### `POST /v1/chat/completions`

OpenAI-compatible request, validated strictly (unknown top-level keys are rejected):

```jsonc
{
  "model": "default",                 // a model alias from config, never a raw provider model
  "messages": [{ "role": "system" | "user" | "assistant", "content": "..." }],
  "temperature": 0.2,                 // optional, 0..2
  "max_tokens": 512,                  // optional
  "stream": false,                    // optional
  "template": {                       // optional gateway extension; mutually exclusive with messages
    "id": "summarize",
    "variables": { "text": "..." }
  }
}
```

Non-streaming response (`200`), OpenAI shape:

```jsonc
{
  "id": "chatcmpl-<request id>",
  "object": "chat.completion",
  "created": 1733230000,
  "model": "default",
  "choices": [
    { "index": 0, "message": { "role": "assistant", "content": "..." }, "finish_reason": "stop" },
  ],
  "usage": { "prompt_tokens": 12, "completion_tokens": 34, "total_tokens": 46 },
}
```

Streaming response (`stream: true`): `text/event-stream`, each event `data: <chat.completion.chunk JSON>\n\n`,
the final chunk carries `finish_reason` and `usage`, then `data: [DONE]\n\n`.
If the stream fails after it has started, the last event is `data: <error envelope JSON>\n\n` (see
Errors) and no `[DONE]` follows. If the client disconnects, the upstream request is aborted; the
request is recorded with status `499` in logs and metrics.

Response headers on every request: `x-request-id`; on chat completions additionally
`x-gateway-provider`, `x-gateway-upstream-model`, `x-gateway-attempts`, and
`x-ratelimit-limit` / `x-ratelimit-remaining` / `x-ratelimit-reset` (requests per minute, whole
requests left, seconds until the bucket is full).

### `GET /v1/models`

Lists the model aliases the calling tenant may use (OpenAI list shape).

### Operational routes (unauthenticated, intended for the cluster network)

- `GET /healthz` — liveness, always `200` while the process is up.
- `GET /readyz` — readiness, `503` while shutting down.
- `GET /metrics` — Prometheus exposition.

### Errors

Every error uses one envelope and a stable machine-readable `code`:

```json
{
  "error": {
    "type": "invalid_request_error",
    "code": "validation_failed",
    "message": "...",
    "request_id": "..."
  }
}
```

| HTTP | code                   | type                    | When                                                                     |
| ---- | ---------------------- | ----------------------- | ------------------------------------------------------------------------ |
| 400  | `validation_failed`    | `invalid_request_error` | Body fails schema validation, is not JSON, or is not `application/json`  |
| 400  | `template_error`       | `invalid_request_error` | Unknown template, missing or unused variable                             |
| 400  | `content_filtered`     | `invalid_request_error` | Input or output blocked by the content filter                            |
| 401  | `invalid_api_key`      | `authentication_error`  | Missing or unknown key                                                   |
| 403  | `model_not_allowed`    | `permission_error`      | Tenant not allowed to use the alias                                      |
| 404  | `model_not_found`      | `invalid_request_error` | Unknown alias                                                            |
| 404  | `not_found`            | `invalid_request_error` | Unknown route or method                                                  |
| 413  | `payload_too_large`    | `invalid_request_error` | Body over the configured limit                                           |
| 429  | `rate_limit_exceeded`  | `rate_limit_error`      | Request rate limit; sets `retry-after`                                   |
| 429  | `quota_exceeded`       | `rate_limit_error`      | Tenant token quota exhausted; sets `retry-after` (next UTC midnight)     |
| 502  | `upstream_error`       | `upstream_error`        | All targets failed, not all unavailable/timed out, or a `client` failure |
| 503  | `upstream_unavailable` | `upstream_error`        | All targets unavailable (circuit open / network)                         |
| 504  | `upstream_timeout`     | `upstream_error`        | All targets timed out                                                    |
| 500  | `internal_error`       | `api_error`             | Anything else; message is generic, details logged                        |

Authentication runs before the body is read, so an unauthenticated request gets `401` even if its
body is invalid. Upstream errors also carry `x-gateway-attempts`.

Provider error bodies are never passed through to the client.

## Request lifecycle

```
request
  → request id + access log + root span
  → authenticate (API key → tenant)
  → validate body
  → authorize model alias for tenant
  → rate limit + quota pre-check
  → pipeline input stage:  templating → masking → input filter
  → router: resolve alias → targets; per target: circuit check → attempt with timeout → retry → fallback
  → pipeline output stage: output filter → unmasking
  → record usage against quota, emit metrics
  → response
```

## Domain model (`src/domain`)

Provider-neutral types. Routes translate the OpenAI wire format to and from these; providers
translate these to and from their upstream wire format. Nothing outside `providers/` knows an
upstream wire format.

```ts
type Role = 'system' | 'user' | 'assistant';
interface ChatMessage {
  role: Role;
  content: string;
}
interface ChatRequest {
  model: string; // upstream model id once routed
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
}
interface Usage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}
type FinishReason = 'stop' | 'length' | 'content_filter';
interface ChatResponse {
  content: string;
  finishReason: FinishReason;
  usage: Usage;
}
type ChatChunk =
  { type: 'delta'; content: string } | { type: 'done'; finishReason: FinishReason; usage: Usage };
```

## Providers (`src/providers`)

```ts
interface Provider {
  readonly id: string;
  chat(req: ChatRequest, ctx: CallContext): Promise<ChatResponse>;
  chatStream(req: ChatRequest, ctx: CallContext): AsyncIterable<ChatChunk>;
}
interface CallContext {
  signal: AbortSignal;
  requestId: string;
}
```

- `mock` — deterministic, no network. Echo-style output derived from the input, configurable
  latency, and failure injection (`failRate`, `failWith`) so resilience paths are testable and
  demoable. Token usage is estimated with a simple deterministic tokenizer.
- `openai-compatible` — `POST {baseUrl}/chat/completions`, `Authorization: Bearer` only when a key
  is configured. Covers OpenAI, Ollama, vLLM, LM Studio and other compatible servers. Streams
  request `stream_options.include_usage`; a stream must end with `data: [DONE]`, and an `error`
  object inside the stream is a `server` failure. When the upstream omits `usage` (some Ollama and
  vLLM builds) it is estimated with the mock's deterministic tokenizer, so quotas still apply.
- `anthropic` — `POST {baseUrl}/v1/messages` with `x-api-key` and `anthropic-version: 2023-06-01`.
  Lifts system messages into the top-level `system` field and merges consecutive same-role turns;
  `max_tokens` is mandatory upstream, so the client's value is sent or else a default of 4096;
  `temperature` is clamped to Anthropic's 0..1. Streams are read by event type (`message_start`,
  `content_block_delta` text deltas, `message_delta`, `message_stop`; `ping`, non-text deltas and
  unknown events are skipped); prompt tokens are `input_tokens` plus cache-write and cache-read
  tokens from `message_start`, completion tokens the cumulative `output_tokens` from
  `message_delta`. An `error` event mid-stream maps by its type (`overloaded_error`/`api_error` →
  `server`, `rate_limit_error` → `rate_limited`, request errors → `client`). A stream must end
  with `message_stop`.

Adapters throw `UpstreamError { kind: 'timeout' | 'network' | 'rate_limited' | 'server' | 'client', status?, retryAfterMs? }`.
`client` (4xx other than 408/429) is not retryable and not eligible for fallback, because the same
request would fail everywhere. Shared HTTP handling (`http.ts`, `sse.ts`):

- Status → kind via `upstreamKindForStatus` (so Anthropic's `529` is a retryable `server`).
  `retry-after-ms`, then `retry-after` as delta-seconds or an HTTP-date (resolved on the injected
  clock), becomes `retryAfterMs`. Redirects are not followed.
- An abort of `ctx.signal` is rethrown as the signal's own reason, so the router can tell a client
  disconnect from its attempt timeout. Other transport failures are `network`, except undici's
  connect/headers/body timeouts, which are `timeout`. A connection lost mid-body is `network`; a
  stream that ends cleanly without its terminator, malformed JSON, or an unexpected payload shape
  is `server`.
- Upstream error bodies never reach the client. At most 4 KiB is read to build a summary
  (provider error type/code and message, whitespace-collapsed, credential-like tokens and the
  configured key redacted, truncated to 200 characters) that goes into the `UpstreamError`
  message, which only operator logs see.
- The SSE parser is incremental over bytes: chunk boundaries may fall inside a UTF-8 sequence or a
  `\r\n`; `\n`, `\r\n` and `\r` line endings, multi-line `data`, comments, `event`/`id` fields
  and a final event without a trailing blank line are handled. One pending event over 1 MiB (or a
  non-streamed body over 8 MiB) fails as `server` instead of growing memory.
- Every early exit (consumer stops, parse error, abort) cancels the response body, which closes
  the upstream connection.

API keys come only from the environment variable named in config (`apiKeyEnv`), never from the
config file and never from a request.

## Routing and resilience (`src/routing`)

A model alias maps to an ordered list of targets `{ provider, model }`.

- Per attempt timeout (`timeoutMs`), implemented with `AbortSignal.any([client, timeout])`. For
  streams it bounds the time to the first chunk and then acts as an idle timeout between chunks:
  the timer runs only while the router waits on the upstream, never while the consumer holds a
  chunk, so a slow client cannot cause an upstream timeout.
- Retry on the same target for retryable kinds, up to `maxRetries` (so at most `1 + maxRetries`
  attempts per target). Retry `n` (from 0) waits `random() * min(backoffMaxMs, backoffBaseMs * 2^n)`
  (full jitter), raised to at least the upstream `retry-after` and capped at `backoffMaxMs`. The
  wait is on the injected clock and ends immediately, with no further attempt, if the client
  disconnects.
- Circuit breaker per target (`provider`, `model`): `closed → open` after `failureThreshold`
  consecutive failures, `open → half-open` on the first request after `cooldownMs`, and exactly one
  probe is let through while half-open, however many requests arrive concurrently; the probe's
  success closes the circuit, its failure re-opens it for another `cooldownMs`. Attempts hold a
  permit that is settled once: client aborts, `client` errors and bugs release it without a
  verdict (they neither count as failures nor close the circuit), and a permit acquired before the
  circuit last changed state is ignored. Retrying stops as soon as the target's circuit opens.
  Every state change updates `gateway_circuit_state`.
- Fallback to the next target when a target is exhausted or its circuit is open.
- Streaming: retry and fallback are only possible **before the first chunk is sent to the
  client**. After that, a failure terminates the stream with an SSE error event. A streamed
  attempt is settled (breaker and `upstream_attempts_total`) once, when the stream ends.
- When all targets fail, the routing error's `cause` lists one log-safe summary per target
  (`provider`, `model`, `kind`, `status`, and the adapter's message as `detail`).
- The clock and the random source are injected so every one of these behaviours is unit-tested
  deterministically without sleeping.

## Orchestration pipeline (`src/pipeline`)

```ts
interface PipelineContext {
  tenant: Tenant;
  requestId: string;
  state: Map<string, unknown>;
  template?: TemplateRef; // { id, variables } when the request uses a template
}
interface PipelineModule {
  readonly name: string;
  onRequest?(req: ChatRequest, ctx: PipelineContext): Promise<ChatRequest> | ChatRequest;
  onResponse?(res: ChatResponse, ctx: PipelineContext): Promise<ChatResponse> | ChatResponse;
  /** Wraps the outgoing chunk stream; used for streaming unmasking and filtering. */
  onStream?(chunks: AsyncIterable<ChatChunk>, ctx: PipelineContext): AsyncIterable<ChatChunk>;
}
```

Modules run in configured order on the way in and in reverse order on the way out. Each module is
enabled per tenant through the tenant's `pipeline` switch of the same name (`masking`,
`contentFilter`); modules without a switch (templating) always run.

- **Templating** — resolves `template.id` + `variables` into messages from templates defined in
  config. `{{name}}` placeholders, all variables required and unknown variables rejected, no code
  execution, values are inserted as data (never re-scanned for placeholders).
- **Masking** — detects e-mail addresses, phone numbers, IBANs and payment card numbers in message
  content and replaces each distinct value with a stable placeholder. The mapping lives only in
  `ctx.state` for the duration of the request; values are never logged, only
  `pii_masked_total{entity}` (one per masked occurrence) is recorded. On the way out, placeholders
  are restored.
  - _Placeholder scheme._ `<EMAIL_1_3f9a2c7e>`: entity, a per-entity counter, and a per-request
    token of 32 random bits. The same value maps to the same placeholder across all messages of
    the request. The token is re-drawn until it occurs nowhere in the request, and only
    placeholders carrying it are restored, so any restorable placeholder in the output can only
    stem from the gateway. User text that looks like a placeholder (`<EMAIL_1>`, or one copied
    from another request) is therefore never turned into a real value and round-trips unchanged.
    Escaping user text would also be sound but would alter what the model sees. If the model
    mangles a placeholder, the client sees the placeholder, never someone else's value.
  - _Detectors._ E-mail: practical `local@domain.tld` (Unicode letters allowed; RFC-exotic local
    parts such as quoted strings are not detected). IBAN: country length table plus ISO 7064
    mod-97, spaced or unspaced, any case. Card: 13–19 digits, one consistent separator (space or
    dash) or none, issuer prefix 2–6, Luhn. Phone: international (`+` or `00`, 8–15 digits),
    national with trunk `0` (9–12 digits when formatted, 10–11 as a bare run) and North American
    `3-3-4` groups. Trade-off: to keep order numbers, ids, dates, IPs, versions and prices
    unmasked, bare digit runs without a `+`/`0` prefix are never phones (so `5551234567` is
    missed), and space-separated numbers following a phone may be absorbed up to the E.164
    length. Overlapping candidates are resolved by priority e-mail > IBAN > card > phone
    (checksummed entities beat the heuristic one), so a card is never half-consumed as a phone.
  - _Linear time._ Candidates start only at the beginning of a character run (negative
    lookbehind), repetitions are unambiguous or bounded, and checksum/shape validation is done in
    code with bounded work per candidate. A test feeds 200 kB adversarial inputs per detector.
  - _Streaming._ A placeholder may be split across any number of chunks. `onStream` holds back
    exactly the longest suffix of the received text that is a proper prefix of one of this
    request's placeholders and emits everything before it at once (restored). Placeholders contain
    `<` only at position 0, so no placeholder can straddle the cut; the hold-back is minimal and
    shorter than the longest placeholder. Text that only looked like a placeholder start is
    emitted unchanged and in order; the remainder is flushed before `done`.
- **Content filter** — ordered rules `{ id, pattern, flags?, action: 'block' | 'flag', applyTo: 'input' | 'output' | 'both' }`,
  compiled once at startup. `pattern` is a JavaScript regular expression source and `flags` a
  subset of `imsu` (JavaScript has no inline `(?i)` syntax). Each message is evaluated on its own.
  Rules run in configured order: matching `flag` rules record
  `content_filter_total{rule,action,stage}`, the first matching `block` rule records it and fails
  the request with `content_filtered` (non-streaming output too). The rule id goes to logs and
  metrics; the matched text never goes to logs, metrics or the client.
  - _Streaming output._ Text is delivered only once it is `holdBackChars` (default 32) behind the
    newest received character, and each chunk is evaluated against a tail window of
    `scanWindowChars` (default 1024) plus 64 characters of context for `\b`, `^` and lookbehinds,
    so the cost per chunk is bounded instead of growing with the stream. On a `block` match the
    text before the match is delivered, nothing from the match on, and the stream ends with
    `finish_reason: content_filter`; the upstream call is abandoned. Guarantees: a match of up to
    `scanWindowChars` characters is always detected, and one of up to `holdBackChars + 1`
    characters is never partially delivered. Longer matches may already be partly delivered (text
    cannot be recalled) or, beyond the window, missed. Assertions after the match (`\b`, `$`,
    lookahead) are evaluated against the text received so far and can fire earlier than on the
    complete text. A `flag` rule is counted at most once per stream. Both sizes are constructor
    options of `ContentFilterModule`; larger hold-backs delay every token by that many characters.
  - _Usage on a blocked stream._ Provider usage only arrives at the end of a stream, so the
    `content_filter` `done` chunk reports zero usage and the request is not charged to the quota,
    like a client disconnect. A blocked non-streaming response is not charged either.
- **Ordering of masking and filtering.** Inbound `templating → masking → contentFilter`, outbound
  the reverse: the output filter sees the provider's output before unmasking. Both filter stages
  therefore evaluate exactly what crosses the provider boundary (placeholders, not raw PII): the
  filter guards what is sent to and received from the provider, and PII is already neutralised
  by masking, so no raw value ever reaches a rule or its logs. Consequence: rules aimed at raw PII
  (e.g. an e-mail domain) only fire for tenants with masking switched off; PII is masking's job.
  Restored values were the user's own input and are not re-filtered.

## Tenancy, authentication and limits (`src/auth`, `src/limits`)

- Config stores `sha256` hashes of API keys, never the keys. Lookup hashes the presented key and
  compares with `timingSafeEqual`. A helper script generates a key and prints its hash.
- A tenant has `allowedModels`, `rateLimit.requestsPerMinute`, `quota.tokensPerDay` and pipeline
  settings.
- `RateLimiter` and `QuotaStore` are interfaces. The in-memory implementations are a token bucket
  per tenant and a per-day token counter (UTC day). Quota is checked before the call and charged
  with actual usage after it, including for streams.

## Observability (`src/observability`)

- **Logs** — pino JSON, one access-log line per request with `requestId`, `tenantId`, `model`,
  `provider`, `status`, `durationMs`, token counts. Message content is never logged; the
  `authorization` header and any `apiKey` field are redacted at the logger level.
- **Metrics** (prefix `gateway_`):
  - `http_requests_total{route,method,status}`
  - `http_request_duration_seconds{route}` histogram
  - `chat_requests_total{tenant,model,provider,outcome}`
  - `chat_time_to_first_token_seconds{model,provider}` histogram
  - `tokens_total{tenant,model,provider,type}`
  - `upstream_attempts_total{provider,outcome}`
  - `circuit_state{provider,model}` gauge (0 closed, 1 half-open, 2 open)
  - `rate_limited_total{tenant,reason}`
  - `content_filter_total{rule,action,stage}`
  - `pii_masked_total{entity}`
- **Traces** — OpenTelemetry, enabled when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. One span per
  request, child spans per pipeline module and per upstream attempt, using the `gen_ai.*`
  semantic-convention attribute names. Prompt content is not attached to spans.
- `Metrics` and `Tracer` are passed in through `deps`, so tests assert on them directly.

## Configuration (`src/config`)

One YAML file (path from `GATEWAY_CONFIG`, default `./gateway.config.yaml`), validated with zod at
startup; the process exits with a readable error on invalid config. `${ENV_VAR}` and
`${ENV_VAR:-default}` interpolation is supported for non-secret values (`$${...}` is a literal);
it is applied to string values after YAML parsing, so a reference inside a YAML flow mapping
(`{ ... }`) must be quoted. Secrets are referenced by variable name only. Unknown keys are rejected
everywhere.

```yaml
server: { host: 0.0.0.0, port: 8080, bodyLimitBytes: 1048576, shutdownGraceMs: 10000 }
providers:
  # mock options: latencyMs, chunkDelayMs, failRate (0..1), failWith (an UpstreamError kind),
  # streamFailAfterChunks
  - { id: mock, type: mock, latencyMs: 20 }
  - {
      id: openai,
      type: openai-compatible,
      baseUrl: https://api.openai.com/v1,
      apiKeyEnv: OPENAI_API_KEY,
    }
  - {
      id: anthropic,
      type: anthropic,
      baseUrl: https://api.anthropic.com,
      apiKeyEnv: ANTHROPIC_API_KEY,
    }
models:
  - alias: default
    targets:
      - { provider: mock, model: mock-1 }
resilience:
  {
    timeoutMs: 30000,
    maxRetries: 2,
    backoffBaseMs: 200,
    backoffMaxMs: 5000,
    circuit: { failureThreshold: 5, cooldownMs: 30000 },
  }
templates:
  - id: summarize
    messages:
      - { role: system, content: 'You summarize text in three bullet points.' }
      - { role: user, content: '{{text}}' }
contentFilter:
  rules:
    - {
        id: no-secrets,
        pattern: 'BEGIN (RSA|EC|OPENSSH) PRIVATE KEY',
        flags: i,
        action: block,
        applyTo: both,
      }
tenants:
  - id: demo
    name: Demo tenant
    apiKeyHashes: ['<sha256 hex>']
    allowedModels: ['default']
    rateLimit: { requestsPerMinute: 60 }
    quota: { tokensPerDay: 200000 }
    pipeline: { masking: true, contentFilter: true } # both default to true
```

## Security

- Keys hashed at rest and compared in constant time; upstream credentials only from environment.
- Upstream URLs come only from operator config, never from request input (no SSRF surface).
- Strict schema validation, body size limit, request timeout, security response headers.
- No prompt or completion content in logs, metrics or traces.
- Content-filter patterns are operator-supplied; they are compiled at startup and input length is
  capped by the body limit. Regexes in the masking module are linear-time by construction.
- Container runs as a non-root user on a minimal base image with a read-only root filesystem.
- CI runs dependency audit, CodeQL, secret scanning and container image scanning.

## Testing strategy

- Unit tests for every module with injected clock/random; no real timers, no network.
- Adapter tests against local fake upstream HTTP servers that replay realistic provider responses,
  including malformed SSE, mid-stream disconnects and error statuses.
- Integration tests through `buildApp` + `inject` covering the full lifecycle and every error code.
- Coverage thresholds enforced in CI.
