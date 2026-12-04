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
- Runs with zero external dependencies and zero API keys (deterministic mock provider, in-memory
  limits), so tests and local demos are fully reproducible. Redis is optional, for limits shared
  across replicas.

Non-goals (documented, not built)

- Model-based content moderation. The filter is rule-based behind an interface.
- A management UI or a database. Configuration is a validated YAML file plus environment variables.

## Repository layout

```
genai-gateway/
├── package.json                 npm workspaces root (Node >= 22.13, TypeScript strict, ESM)
├── tsconfig.base.json, eslint.config.js, .prettierrc.json
├── gateway.config.example.yaml  runnable example config (mock providers only, no keys needed)
├── Dockerfile                   multi-stage build, distroless Node.js 22 runtime, non-root
├── scripts/                     generate-api-key.mjs: prints a new key and its sha256 hash
├── packages/
│   ├── gateway/                 @genai-gateway/server: the service
│   │   ├── src/
│   │   │   ├── index.ts         process entry: load config, start listener(s), wire signals
│   │   │   ├── app.ts           buildApp(deps) / buildAdminApp(deps): no side effects, used by tests
│   │   │   ├── container.ts     buildDeps(config): wires implementations, readiness, known series
│   │   │   ├── shutdown.ts      ServerLifecycle and the two-step GracefulShutdown
│   │   │   ├── errors.ts        GatewayError + error codes + HTTP mapping, UpstreamError
│   │   │   ├── config/          zod schema, YAML loader, env interpolation
│   │   │   ├── domain/          provider-neutral request/response/chunk/usage types, clock
│   │   │   ├── providers/       Provider interface, mock, openai-compatible, anthropic, SSE,
│   │   │   │                    token estimate, registry
│   │   │   ├── routing/         model alias resolution, retry, circuit breaker, fallback
│   │   │   ├── pipeline/        PipelineModule interface, templating, masking, content filter,
│   │   │   │                    lexical JSON helpers for tool arguments
│   │   │   ├── auth/            API-key authentication, tenant resolution
│   │   │   ├── limits/          rate limiter and token quota: in-memory, Redis, failure policy
│   │   │   ├── observability/   logger, metrics, tracing (no-op and OpenTelemetry)
│   │   │   └── routes/          chat-completions, models, probes, metrics, lifecycle hooks
│   │   └── test/                unit + integration tests (vitest)
│   └── sdk/                     @genai-gateway/sdk: typed, zero-dependency TypeScript client
│       ├── src/                 client, retries, SSE stream reader, error types
│       └── test/                unit, type and contract tests (the latter against the real gateway)
├── examples/                    quickstart, resilience and tool-calling scripts (SDK), a SAP CAP
│                                service; smoke.mjs runs the three scripts against a built gateway
├── bench/                       benchmark harness (separate npm package): scenarios, fake
│                                upstream, reproductions of fixed defects, recorded results
├── deploy/                      compose stack, Kubernetes manifests, Prometheus rules and tests,
│                                Grafana dashboard, container scripts (see deploy/README.md)
├── .github/                     CI, CodeQL, release and supply-chain workflows, Dependabot
└── docs/                        this file, ADRs, runbook, security, performance
```

Dependency rule: `routes → (auth, limits, pipeline, routing, observability) → providers → domain`.
`domain` and `errors` import nothing from the rest of the app. Only `app.ts` imports from
`routes`.

## Technology

| Concern     | Choice                                                     |
| ----------- | ---------------------------------------------------------- |
| Runtime     | Node.js 22, ESM, native `fetch`                            |
| Language    | TypeScript, `strict` + `noUncheckedIndexedAccess`          |
| HTTP        | Fastify 5                                                  |
| Validation  | zod                                                        |
| Logging     | pino                                                       |
| Metrics     | prom-client                                                |
| Tracing     | OpenTelemetry API + OTLP/HTTP exporter (enabled by env)    |
| Limit store | in process, or Redis via ioredis                           |
| Tests       | vitest, fast-check, Fastify `inject`, local fake upstreams |
| Lint/format | ESLint (typescript-eslint) + Prettier                      |

No provider SDKs: adapters call provider HTTP APIs directly with `fetch`. This keeps the
dependency surface small and makes the translation layer explicit and testable.

## Public HTTP API

All `/v1/*` routes require `Authorization: Bearer <api key>`.

### `POST /v1/chat/completions`

OpenAI-compatible request, validated strictly (unknown top-level keys are rejected):

```jsonc
{
  "model": "default",                 // a model alias from config, never a raw provider model
  "messages": [
    { "role": "system" | "user", "content": "..." },
    { "role": "assistant", "content": "..." | null,         // null or absent only with tool_calls
      "tool_calls": [{ "id": "call_1", "type": "function",
                       "function": { "name": "lookup_order", "arguments": "{\"email\":\"...\"}" } }] },
    { "role": "tool", "tool_call_id": "call_1", "content": "..." }
  ],
  "temperature": 0.2,                 // optional, 0..2
  "max_tokens": 512,                  // optional
  "stream": false,                    // optional
  "stream_options": { "include_usage": true }, // optional, only with stream: true; see below
  "tools": [{ "type": "function",     // optional, 1..128
              "function": { "name": "lookup_order", "description": "...",
                            "parameters": { "type": "object", ... }, "strict": false } }],
  "tool_choice": "auto" | "none" | "required" | { "type": "function", "function": { "name": "..." } },
  "parallel_tool_calls": true,        // optional; tool_choice and this require tools
  "template": {                       // optional gateway extension; mutually exclusive with messages
    "id": "summarize",
    "variables": { "text": "..." }
  }
}
```

Tool calling follows OpenAI ([ADR 0018](adr/0018-tool-calling.md)). Validation, each failure a
`400 validation_failed` whose message names the field and never echoes the value:

- Tool names match `^[a-zA-Z0-9_-]{1,64}$` and are unique; at most 128 tools (OpenAI's limit);
  `parameters` is a JSON object whose `type`, if present, is `object`.
- `tool_choice` and `parallel_tool_calls` require `tools`; a named `tool_choice` must name one of
  them.
- An assistant message has `content`, `tool_calls` (non-empty) or both; call ids are unique
  within the message; each call's `arguments` is a JSON object encoded as a string.
- Each `tool` message answers, once, a call of the assistant message right before it (other
  `tool` messages may come between), and every call is answered before the next non-`tool`
  message or the end of the conversation.
- `template` requests may carry `tools`.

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

When the model calls tools, `message.tool_calls` lists them
(`{ "id", "type": "function", "function": { "name", "arguments" } }`, arguments as JSON text the
model wrote), `content` is `null` unless the model also wrote text, and `finish_reason` is
`tool_calls`.

Streaming response (`stream: true`): `text/event-stream`, each event `data: <chat.completion.chunk JSON>\n\n`,
the final chunk carries `finish_reason` and `usage`, then `data: [DONE]\n\n`. Usage is always
sent: `stream_options.include_usage` is accepted because OpenAI clients send it (rejecting it
broke them), but it changes nothing, and the usage comes on the finish chunk rather than in a
separate chunk with empty `choices`. `stream_options` without `stream: true` is a
`validation_failed`, as on OpenAI. When the output
content filter ends the stream, `finish_reason` is `content_filter` and `usage` is what the tenant
is charged (see "What is charged"). Tool calls stream as OpenAI's fragments in
`delta.tool_calls`: `{ "index", "id", "type": "function", "function": { "name", "arguments": "" } }`
first, then `{ "index", "function": { "arguments": "<piece>" } }`; the pieces of one index
concatenate to the call's arguments. A call is complete only when the stream finishes with
`tool_calls`: under `length` or `content_filter` the last call may be cut off and must not be
executed.
If the stream fails after it has started, the last event is `data: <error envelope JSON>\n\n` (see
Errors) and no `[DONE]` follows. If the client disconnects, the upstream request is aborted; the
request is recorded with status `499` in logs and metrics.

Response headers:

- Every response: `x-request-id` (a well-formed inbound `x-request-id` of up to 128 characters
  `[A-Za-z0-9._:-]` is reused, otherwise a UUID), the security headers listed under Security,
  and `x-trace-id` (the W3C trace id, equal to `traceId` in the access log) when tracing is on
  and the route is traced (not on probes and `/metrics`).
- Chat completions, once routed: `x-gateway-provider`, `x-gateway-upstream-model`,
  `x-gateway-attempts`.
- Chat completions, once the rate limit was checked: `x-ratelimit-limit` /
  `x-ratelimit-remaining` / `x-ratelimit-reset` (requests per minute, whole requests left,
  seconds until the bucket is full). They are omitted when the limit store was unreachable and
  the request was admitted by the `fail-open` policy, since there are no real numbers to report.

### `GET /v1/models`

Lists the model aliases the calling tenant may use (OpenAI list shape).

### Operational routes (unauthenticated, intended for the cluster network)

- `GET /healthz` — liveness, always `200` `{"status":"ok"}` while the process is up.
- `GET /readyz` — readiness. Body `{"status": "ready" | "starting" | "shutting_down", "checks": {...}}`,
  `200` only when `ready`. `starting` (`503`) while a readiness check has not passed yet (with
  `limits.store: redis`: until Redis has been reached once, see "Readiness policy");
  `shutting_down` (`503`) from the moment SIGTERM/SIGINT is received (see [Shutdown](#shutdown));
  on the main port it is observable until the listener closes after `shutdownDelayMs`, on the
  admin port until the drain has finished. `checks` reports each dependency's live state, e.g.
  `{"limitsStore":"up"}`; it is empty with the in-memory store.
- `GET /metrics` — Prometheus exposition.

By default these are served on the main port. With `server.adminPort` (and optionally
`server.adminHost`, default `host`) they are served only by a separate listener on that port, and
the main port answers them with `404 not_found`. On shutdown the admin listener closes after the
main one, so probes keep reporting `shutting_down` while traffic drains.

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
| 503  | `limits_unavailable`   | `api_error`             | Limit store unreachable and its policy is `fail-closed`; `retry-after`   |
| 503  | `shutting_down`        | `api_error`             | Request arrived on an open connection while the replica drains; not run  |
| 500  | `internal_error`       | `api_error`             | Anything else; message is generic, details logged                        |

Authentication runs before the body is read, so an unauthenticated request gets `401` even if its
body is invalid. Upstream errors also carry `x-gateway-attempts`. `limits_unavailable` carries
`retry-after: 1`. Two responses come from Node's HTTP server before the gateway sees the request
and therefore have no envelope: `431` (request line and headers over `maxHeaderBytes`) and `408`
(request not received within `headersTimeoutMs` / `requestTimeoutMs`). `shutting_down` carries
`connection: close`.

Provider error bodies are never passed through to the client.

## Request lifecycle

```
request
  → request id, security headers, root span (new trace linked to an inbound traceparent, or
    continuing it when tracing.trustIncomingContext), x-trace-id
  → while the replica drains after shutdown: refuse with 503 shutting_down
  → authenticate (API key → tenant), before the body is read
  → validate body
  → authorise model alias for tenant
  → rate limit (token bucket)
  → quota reserve: atomically admit and add the estimate (prompt + max_tokens or default)
  → pipeline input stage:  templating → masking → input filter
  → router: resolve alias → targets; per target: circuit check → attempt with timeout → retry
            → fallback (one CLIENT span per attempt, traceparent sent upstream)
  → pipeline output stage: output filter → unmasking (per chunk when streaming)
  → quota settle: replace the reservation with the charged usage (actual, or estimated when the
    provider's usage never arrived); for a stream, when it ends; metrics
  → response; access-log line (for a disconnected client, once usage is accounted)
```

Every path settles the reservation exactly once: a request rejected after the reservation
(template or input-filter error, routing error without output) settles to 0, which releases it.
See "Rate limit and quota" for what is charged.

## Domain model (`src/domain`)

Provider-neutral types. Routes translate the OpenAI wire format to and from these; providers
translate these to and from their upstream wire format. Nothing outside `providers/` knows an
upstream wire format.

```ts
interface ToolDefinition {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>; // JSON Schema
  strict?: boolean;
}
type ToolChoice = 'auto' | 'none' | 'required' | { name: string };
interface ToolCall {
  id: string;
  name: string;
  arguments: string; // JSON text as generated, not necessarily valid
}
type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: readonly ToolCall[] } // '' = no text
  | { role: 'tool'; toolCallId: string; content: string };
interface ChatRequest {
  model: string; // upstream model id once routed
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  tools?: readonly ToolDefinition[];
  toolChoice?: ToolChoice;
  parallelToolCalls?: boolean;
}
interface Usage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}
type FinishReason = 'stop' | 'length' | 'content_filter' | 'tool_calls';
interface ChatResponse {
  content: string;
  toolCalls?: readonly ToolCall[]; // absent or non-empty
  finishReason: FinishReason;
  usage: Usage;
}
type ChatChunk =
  | { type: 'delta'; content: string }
  | { type: 'tool_call_delta'; index: number; id?: string; name?: string; argumentsDelta: string }
  | { type: 'done'; finishReason: FinishReason; usage: Usage };
```

Tool-call deltas: `index` numbers calls from 0 in the order of their first fragment, which
carries `id` and `name`; the `argumentsDelta` of one index concatenate to its arguments. Text and
the fragments of different calls may interleave; adapters guarantee that two calls never share an
index.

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
  latency, and failure injection (`failRate`, `failWith`, `streamFailAfterChunks`) so resilience
  paths are testable and demoable. Token usage is estimated with a simple deterministic
  tokeniser. Tool calling, so tests, examples and CI need no model: when the last message is a
  tool result, it answers in text quoting the trailing results; otherwise, with `tools` and a
  `tool_choice` other than `none`, it calls each tool named by a `call:<name>` marker in the last
  user message (`required` without a marker calls the first tool; a named `tool_choice` calls
  only that tool; `parallelToolCalls: false` keeps the first call). Arguments follow the tool's
  schema: a `name=value` pair in the prompt (value up to whitespace, or a quoted JSON string)
  converted to the property's `type`, else for required properties (all, when the schema lists
  none) the first `enum` value or `""`, `0`, `false`, `[]`, `{}`, `null` by type. Call ids are
  derived from a hash of the conversation. Streams send each call's id and name first, then its
  arguments in 7-character fragments; `maxTokens` cuts text answers only.
- `openai-compatible` — `POST {baseUrl}/chat/completions`, `Authorization: Bearer` only when a key
  is configured. Covers OpenAI, Ollama, vLLM, LM Studio and other compatible servers. Streams
  request `stream_options.include_usage`; a stream must end with `data: [DONE]`, and an `error`
  object inside the stream is a `server` failure. When the upstream omits `usage` (some Ollama and
  vLLM builds) it is estimated with the mock's deterministic tokeniser, so quotas still apply.
  For streams the estimate is kept as a running count (`CompletionCounter`: one `TokenCounter`
  for the text and one per tool call), equal to the estimate of the assembled response, so no
  adapter holds the streamed text. Tools, `tool_choice`, `parallel_tool_calls`, calls in history
  (`content: null` when there is no text) and tool results are sent as they are. Response calls:
  arguments sent as an object are serialised, a missing id is generated, a call without a name
  is `server`; the finish reason is `tool_calls` whenever calls were made (older Ollama versions
  report `stop`). `toolChoice: emulated` (provider config) is for servers that ignore
  `tool_choice` and `parallel_tool_calls`, as Ollama 0.40.19 does: neither is sent, `none` offers
  no tools, a named function only that tool, and with `parallel_tool_calls: false` only the first
  call of the response is kept ([ADR 0018](adr/0018-tool-calling.md)). Streamed `delta.tool_calls` fragments are re-indexed (`ToolCallIndexer`): a
  fragment continues a call when its `index` is known and it carries no other id, or, without
  `index`, when it carries neither id nor name, or the latest call's id; anything else starts a
  new call under a new index, so whole calls sent in one fragment without `index` (older Ollama
  versions; 0.40.19 sends each call whole with its `index`) or an `index` reused for another call
  never merge two calls. Malformed argument JSON
  is passed through unchanged.
- `anthropic` — `POST {baseUrl}/v1/messages` with `x-api-key` and `anthropic-version: 2023-06-01`.
  Lifts system messages into the top-level `system` field and merges consecutive same-role turns;
  `max_tokens` is mandatory upstream, so the client's value is sent or else the provider's
  `defaultMaxTokens` (config, default 4096); `temperature` is clamped to Anthropic's 0..1.
  Tools become `{ name, description, input_schema }` (an empty object schema when `parameters`
  is absent; `strict` is not sent); `tool_choice` `auto`/`required`/a function/`none` becomes
  `auto`/`any`/`{ type: tool, name }`/`{ type: none }`, and `parallel_tool_calls: false` adds
  `disable_parallel_tool_use: true`. Calls in history become `tool_use` blocks (arguments parsed
  into `input`; arguments that are not a JSON object fail with `validation_failed` before any
  call, which the edge already guarantees), tool results `tool_result` blocks in a user turn,
  consecutive results and the user text after them merged into one turn so roles alternate.
  `tool_use` blocks in a response become calls with `input` re-serialised, `stop_reason:
tool_use` the finish reason `tool_calls`.
  Streams are read by event type (`message_start`, `content_block_start`, `content_block_delta`,
  `content_block_stop`, `message_delta`, `message_stop`; `ping`, thinking and other non-text,
  non-tool blocks and unknown events are skipped). A `tool_use` block start gives a call's id and
  name, its `input_json_delta` fragments the arguments, and a block that streamed no input is
  closed with `{}`; the call index counts tool blocks only, independent of Anthropic's block
  index, and an input delta for an unknown block is a `server` failure. Prompt tokens are
  `input_tokens` plus cache-write and cache-read tokens from `message_start`, completion tokens
  the cumulative `output_tokens` from `message_delta`. An `error` event mid-stream maps by its type (`overloaded_error`/`api_error` →
  `server`, `rate_limit_error` → `rate_limited`, `timeout_error` → `timeout`, `authentication_error`/`permission_error` →
  `auth`, `not_found_error` → `not_found`, other request errors → `client`). A stream must end
  with `message_stop`.

Adapters throw `UpstreamError { kind, status?, retryAfterMs? }`. The kind decides three things,
exposed as properties so the router never inspects statuses:

| kind           | from status      | `retryable` (same target) | `fallbackEligible` | `countsAgainstTarget` (breaker) |
| -------------- | ---------------- | ------------------------- | ------------------ | ------------------------------- |
| `timeout`      | 408, our timeout | yes                       | yes                | yes                             |
| `network`      | (no response)    | yes                       | yes                | yes                             |
| `rate_limited` | 429              | yes                       | yes                | yes                             |
| `server`       | 5xx (incl. 529)  | yes                       | yes                | yes                             |
| `auth`         | 401, 403         | no                        | yes                | yes                             |
| `not_found`    | 404              | no                        | yes                | yes                             |
| `client`       | any other 4xx    | no                        | no                 | no                              |

`auth` (the provider rejects the gateway's credential for it) and `not_found` (the provider does
not know the configured model) are properties of one target's configuration: retrying the same
target cannot help, but another target can serve the request. They count as circuit-breaker
failures on purpose: the request carries none of the client's credentials and the model id comes
from config, so such a target fails every request. Opening its circuit stops hammering the
provider with a rejected key (which providers may flag as abuse) and sends traffic straight to the
fallback without a wasted round trip; the half-open probe after `cooldownMs` notices when the
configuration has been fixed. `client` errors (400, 422 and other request-shaped 4xx) are caused
by the request and would fail identically everywhere, so they stop routing and say nothing about
the target's health. Shared HTTP handling (`http.ts`, `sse.ts`):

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
  verdict (they neither count as failures nor close the circuit), every other `UpstreamError`
  kind, `auth` and `not_found` included, counts as a failure, and a permit acquired before the
  circuit last changed state is ignored. Retrying stops as soon as the target's circuit opens.
  Every state change updates `gateway_circuit_state`.
- Fallback to the next target when a target is exhausted, failed with a non-retryable but
  fallback-eligible kind (`auth`, `not_found`), or its circuit is open. A `client` failure ends
  routing at once.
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
  - _Tool traffic in_ ([ADR 0018](adr/0018-tool-calling.md)). Tool results and the arguments of
    earlier calls are masked as JSON when they parse (`maskJson`, `pipeline/json-text.ts`):
    string literals are decoded and masked, so a JSON escape cannot hide a value; keys are masked
    like values (only a key that is itself PII changes, such as a map keyed by e-mail address);
    integer literals are masked too, so a card number written as a number becomes a string
    holding the placeholder. Rewriting is token by token: untouched bytes, formatting and
    integers beyond 2^53 stay exactly as sent. Text that is not JSON is masked as plain text.
    Tool definitions, tool names and call ids are not masked. The token must not occur in any
    text the model reads, including the decoded form of JSON and the tool definitions.
  - _Tool traffic out._ Generated arguments are restored in JSON mode: a placeholder written
    with `<` and `>` or with the JSON Unicode escapes for them (lower or upper case hex, as Go's
    `encoding/json` writes by default) is replaced by the value JSON-string-escaped, so the
    arguments stay valid JSON that decodes to the original value, quotes, backslashes, control
    and non-BMP characters included. Streams keep one hold-back for the text and one per tool
    call, each over that channel's own placeholder forms; fragments of one call keep their order,
    a call's first fragment (id and name) is passed on at once, and all hold-backs are flushed
    before `done`, text first, then calls by index. A well-formed call ends in `}`, which is no
    placeholder prefix, so its hold-back is already empty when the next call starts.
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
  - _Tool traffic._ Input rules also see tool results and the arguments of earlier calls, and
    the tool definitions (name, description, parameter schema), which the model reads like a
    prompt; output rules see generated arguments as well as text. JSON (results, arguments,
    schemas) is evaluated in its decoded view: the text with string escapes replaced by the
    characters they denote (`JsonUnescaper`, lexical, so it also works on a stream prefix), so
    an escape cannot hide a match and a rule can still match across a key and its value. In
    streams each call has its own window and hold-back, in characters as received; a block in
    arguments ends the stream as for text: held text is delivered, the call's held fragments are
    dropped, and the final chunk has `finish_reason: content_filter`, so the client holds a
    truncated call under a finish reason that says not to run it. When a new call starts, the
    earlier calls' held fragments are released. A flag rule counts once per stream across text
    and calls.
  - _Usage of blocked output._ The provider generated (and bills) the blocked text, so the tenant
    is charged for it (see "What is charged"). A blocked non-streaming response is charged the
    provider's reported usage. A blocked stream is abandoned before the provider's final usage
    arrives, so it is charged the estimated prompt plus the tokens of everything the upstream sent
    up to the block, including held-back and blocked text the client never saw; the final
    `content_filter` chunk reports that usage. A blocked input never reaches the provider and
    costs nothing.
- **Ordering of masking and filtering.** Inbound `templating → masking → contentFilter`, outbound
  the reverse: the output filter sees the provider's output before unmasking. Both filter stages
  therefore evaluate exactly what crosses the provider boundary (placeholders, not raw PII): the
  filter guards what is sent to and received from the provider, and PII is already neutralised
  by masking, so no raw value ever reaches a rule or its logs. Consequence: rules aimed at raw PII
  (e.g. an e-mail domain) only fire for tenants with masking switched off; PII is masking's job.
  Restored values were the user's own input and are not re-filtered.

## Tenancy, authentication and limits (`src/auth`, `src/limits`)

### Authentication

- Config stores `sha256` hashes of API keys, never the keys. A helper script generates a key and
  prints its hash.
- Lookup hashes the presented key, finds the digest in a map, then confirms with
  `timingSafeEqual`. The cost does not depend on the number of keys (scanning every stored hash
  would make each unauthenticated request cost O(keys)). The map lookup's timing can only depend on
  the attacker's own digest; learning a stored key from it would mean inverting SHA-256.
- `Authorization` must be exactly one `Bearer <token>` header whose token is an RFC 6750
  `b64token` of at most 256 characters. A repeated `Authorization` header is rejected rather than
  resolved: Node keeps the first, a proxy in front may use the last, and that ambiguity is where
  auth-confusion bugs come from. Authentication runs in `onRequest`, before the body is read.

### Rate limit and quota

A tenant has `allowedModels`, `rateLimit.requestsPerMinute`, `quota.tokensPerDay` and pipeline
settings. `RateLimiter` and `QuotaStore` are interfaces with two implementations each, selected by
`limits.store`:

- `memory` (default): a token bucket and a per-UTC-day counter in process. Correct for one replica
  only: N replicas admit N times the limit.
- `redis`: shared by every replica, one Redis connection (ioredis) per replica.

**Token bucket.** Capacity `requestsPerMinute`, refilled continuously at `requestsPerMinute / 60 s`.
In Redis, refill, take and expiry are one Lua script, so concurrent requests from any number of
replicas are serialised by Redis and can never jointly exceed the bucket. The script takes the time
from Redis `TIME`, so replicas with skewed clocks agree on refill. Calling `TIME` before a write is
safe because Redis replicates scripts by their effects (the resulting `HSET`/`PEXPIRE`): the
default since Redis 5 and the only mode since Redis 7, so `redis.replicate_commands()` is not
needed. The key expires when the bucket would be full again, so idle tenants cost no memory.
Scripts run with `EVALSHA` and fall back to `EVAL` on `NOSCRIPT` (after a Redis restart, failover
or `SCRIPT FLUSH`), which also caches them again.

**Quota: reservation, not best effort.** Usage is only known after the call, so a plain "check,
then charge" admits every request that arrives while the tenant is still under the limit, and all
of them run to completion: the overshoot grows with concurrency and with the number of replicas.
Instead, admission is one atomic step that checks `used < tokensPerDay` and adds an estimate of the
request to the counter; when the request ends, the estimate is replaced by actual usage
(`settle`).

- Estimate: prompt tokens of the request (templates expanded from config) plus `max_tokens`, or
  `limits.quotaReserveCompletionTokens` (default 1024) when the client sets none. Prompt tokens
  (`estimatePromptTokens`) are each message's content plus one for its role, the ids, names and
  arguments of earlier tool calls, the call id each tool result answers, and the tool
  definitions (name, description, serialised schema, plus one per tool). Completion tokens
  (`estimateCompletionTokens`) are the text plus each call's name and arguments.
- Overshoot bound: concurrent requests see each other's reservations, so once the counter reaches
  the limit nobody else is admitted. If every estimate is at least the request's actual usage, the
  day's total stays below `tokensPerDay` plus the size of the last admitted request, whatever the
  concurrency or number of replicas. Where an estimate is low (no `max_tokens` and a long
  completion, or a provider tokeniser that counts more tokens than the gateway's estimate), the
  bound grows by the sum of those underestimates over the requests in flight at the boundary.
  Best-effort overshoot, by comparison, is bounded only by the sum of all requests in flight.
- Admission keeps the rule `used < limit`, so a large request is not refused while budget remains;
  it is simply the last one admitted.
- A replica that dies between reservation and settlement leaves the estimate charged: the error is
  towards the tenant paying for what it plausibly used, never towards free tokens.
- The counter is per tenant and UTC day (`<prefix>quota:<tenant>:<YYYY-MM-DD>`) and expires at the
  end of the following day. A reservation is settled against the day it was made on, so a request
  that spans midnight does not distort the new day. The day comes from the gateway's clock:
  replicas whose clocks differ by `s` seconds may count up to `s` seconds of traffic around
  midnight against different days.

**What is charged.** The provider's reported usage, also when the output filter then blocks the
response. When it never arrives (the client disconnects mid-stream, the stream fails after content
was received, or the output filter cuts the stream short), the charge is the estimated prompt
tokens plus the estimated tokens of all content the upstream has sent so far, text and tool-call
fragments alike (measured before the pipeline, so text held back or blocked by the filter counts,
and masked arguments count as the placeholders the provider wrote), and the access log says
`usageEstimated: true`. Without this, disconnecting just before the final chunk, or provoking an
output-filter block, would make a stream free. A client that disconnects before a non-streamed
reply is charged the prompt. A request rejected before the upstream call (validation, limits,
template or input-filter errors), or whose upstream failed without output, is charged 0: its
reservation is released.

### When the limit store fails

Redis commands fail at once instead of queueing while disconnected, and each has a short timeout
(`commandTimeoutMs`, default 100 ms; at most twice that right after a script-cache flush), so a sick
Redis costs a request at most that long. Then `onStoreError` decides, separately for each limit:

- `rateLimit: fail-open` (default). Rate limiting protects capacity over a one-minute window;
  upstream providers enforce their own limits, which the router handles as `rate_limited`. Failing
  closed would turn a Redis outage into a full gateway outage. Fail-open responses carry no
  `x-ratelimit-*` headers, since there are no real numbers to report.
- `quota: fail-open` (default). The quota is a daily budget, and the overshoot from an outage is
  bounded by its duration times the tenant's traffic, visible through
  `gateway_limits_store_errors_total` alerts. Failing closed makes Redis a hard dependency of every
  request. Deployments where the quota is a hard spending cap set `quota: fail-closed`; requests
  then get `503 limits_unavailable`. Settlement never fails a request under either policy (the
  response already exists). A request admitted by fail-open reserves nothing and is charged its
  full usage at settlement if Redis is back by then; usage of requests that end while Redis is down
  is lost.

Every failure increments `gateway_limits_store_errors_total{op}`; the warning log is rate-limited
to one line per 10 seconds, with the number of failures suppressed since the last line.

**Readiness policy.** With `store: redis`, `/readyz` answers `503` (`starting`) until Redis has
been reached once since the process started. That stops a rollout whose new replicas cannot reach
Redis (wrong URL, network policy) while the old replicas keep serving. After that, a Redis outage
does **not** flip readiness: every replica shares the same Redis, so failing readiness would take
the whole fleet out of the load balancer at once and turn a degraded limiter into a total outage;
`onStoreError` governs instead. The body reports the live state, e.g.
`{"status":"ready","checks":{"limitsStore":"down"}}`.

On graceful shutdown the Redis connection is closed after the HTTP server has drained.

## Shutdown

`GracefulShutdown` and `ServerLifecycle` (`src/shutdown.ts`), started by `index.ts` on SIGTERM or
SIGINT ([ADR 0015](adr/0015-two-step-shutdown.md)):

1. **Unready, still serving** (`server.shutdownDelayMs`, default 1000). `/readyz` answers
   `503 shutting_down` at once; the listener keeps accepting and serving normally, and every
   response carries `connection: close`, so keep-alive clients reconnect, through a load
   balancer that no longer routes here. The delay is the time the load balancer needs to stop
   sending; with Kubernetes it comes after the `preStop` sleep (the runbook has the arithmetic).
2. **Drain** (`server.shutdownGraceMs`, default 10000). The main listener closes and idle
   connections are closed. In-flight requests and streams complete; a connection whose response
   had already started before the signal is closed as soon as that response ends instead of
   idling until `keepAliveTimeoutMs`. A request arriving on an open connection meanwhile is
   refused with `503 shutting_down`. Then the admin listener closes (probes report
   `shutting_down` until then), the Redis connection closes and buffered spans are flushed; the
   process exits 0. If the drain and the closing do not finish within the grace period, it logs
   the number of requests still in flight and exits 1; streams still open are cut.

A second signal exits 1 immediately; a repeat within 500 ms of the first is ignored as a
duplicate (under `npm start`, a terminal's Ctrl-C reaches the gateway twice). `inFlight` in the shutdown log lines counts API requests
(probes and scrapes excluded), the same set as `http_requests_in_flight`.

## Observability (`src/observability`)

- **Logs** — pino JSON, one access-log line per request with `requestId`, `traceId` (when tracing
  is on), `tenantId`, `model`, `provider`, `status`, `errorCode`, `durationMs`, token counts,
  `usageEstimated` and `toolCalls` (the number of calls the upstream generated). For a client
  that disconnects, the line is written once the request's usage has been accounted (bounded
  wait), so it carries the charged tokens. Message content is never logged, and neither are tool
  names, descriptions, arguments or results; the `authorization` header and any `apiKey` field
  are redacted at the logger level.
- **Metrics** (prefix `gateway_`):
  - `http_requests_total{route,method,status}`
  - `http_request_duration_seconds{route}` histogram
  - `http_requests_in_flight` gauge (API requests; probes and `/metrics` are not counted)
  - `chat_requests_total{tenant,model,provider,outcome}`
  - `chat_time_to_first_token_seconds{model,provider,stage}` histogram: `stage="client"` when the
    first content leaves for the client, after the output pipeline (the content filter's
    hold-back included); `stage="upstream"` when the provider's first chunk arrives
  - `chat_active_streams` gauge
  - `tokens_total{tenant,model,provider,type}`
  - `tool_calls_total{model,provider}`: tool calls the upstream generated, counted before the
    output pipeline like tokens (a stream cut by the filter still counts its calls). Never
    labelled with the tool name: it is client data and unbounded
  - `upstream_attempts_total{provider,outcome}`
  - `circuit_state{provider,model}` gauge (0 closed, 1 half-open, 2 open)
  - `rate_limited_total{tenant,reason}`
  - `limits_store_errors_total{op}` (`rate_limit`, `quota_check`, `quota_reserve`, `quota_settle`,
    `connection`)
  - `content_filter_total{rule,action,stage}`
  - `pii_masked_total{entity}`
  - `build_info{version,revision,nodejs_version}`, constant 1 (`revision` from `GIT_COMMIT` when it
    is a commit hash, else `unknown`)
  - Node.js process metrics (`process_*`, `nodejs_*`, with the prefix)
- **Known series start at 0.** At startup every counter series whose labels come from config or
  code is created with value 0 (`knownSeries` in `container.ts`): HTTP requests per API route and
  status, upstream attempts per provider and outcome, `circuit_state` per target, rate-limit
  refusals per tenant and reason, content-filter rules per stage, PII entities, tool calls per
  configured (alias, provider) pair, and limit-store operations with Redis. `rate()` and
  `increase()` then see the first event.
  `chat_requests_total` is excluded because its label product is too large.
- **Label cardinality** — every label value comes from a bounded set: `route` is the route template
  or `unmatched`, never the raw URL; `method` is a common method or `_OTHER`; `model` is a
  configured alias and is set only once the alias is authorised (unknown or forbidden names are
  reported as `none`; every configured alias appears at 0 in `tool_calls_total`, and
  `circuit_state` labels upstream model ids from config); `tenant` exists only for authenticated
  tenants; `provider`, `rule` and
  `entity` come from config or code; `outcome` is `success`, an error code or
  `client_disconnected` (`chat_requests_total`), or an `UpstreamError` kind or `circuit_open`
  (`upstream_attempts_total`); `stage` is `client` or `upstream`.
- **Traces** — OpenTelemetry, enabled when `OTEL_EXPORTER_OTLP_ENDPOINT` (or
  `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`) is set: OTLP/HTTP exporter behind a batch span processor,
  flushed on graceful shutdown; resource attributes `service.name` (`OTEL_SERVICE_NAME`, default
  `genai-gateway`), `service.version` and, when known, `vcs.ref.head.revision`. The tracer keeps
  its own context manager and propagator instead of registering OpenTelemetry globals.
  - Span tree: one `SERVER` span per request (e.g. `POST /v1/chat/completions`; probes and
    `/metrics` are not traced) with child spans per pipeline module and per upstream attempt.
  - Upstream-attempt spans are `CLIENT` spans named `chat {upstream model}` with
    `gen_ai.operation.name` (`chat`), `gen_ai.provider.name` (the provider id),
    `gen_ai.request.model` (the upstream model) and `gateway.attempt` (1-based, across retries
    and fallback). A streamed attempt's span ends when its first chunk arrives.
  - The root span carries `http.request.method`, `http.route`, `http.response.status_code`,
    `tenant.id`, `gateway.request_id`, and for chat requests `gen_ai.operation.name` (`chat`),
    `gen_ai.request.model` (the alias), `gen_ai.response.model` (the upstream model),
    `gen_ai.provider.name`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`,
    `gen_ai.response.finish_reasons` (`tool_calls` included), `gateway.usage.estimated` and
    `gateway.response.tool_calls` (the number of generated calls).
  - Errors set the span status to `ERROR` with the stable error code as status message and as
    `error.type`; error messages, stacks and upstream bodies are never recorded. On the root span
    only 5xx outcomes fail the span (including a stream that failed after it started); 4xx
    outcomes record `error.type` only, as in the OpenTelemetry HTTP server conventions.
  - No prompt or completion content is attached to any span, nor tool names, arguments or
    results: tool names are client data, like content.
  - W3C trace context ([ADR 0016](adr/0016-trace-context-trust.md)): with
    `tracing.trustIncomingContext: false` (default) the root span starts a new trace and, when
    the request carries a valid `traceparent`, links to that span and records its trace id as
    `gateway.incoming_trace_id`; with `true` a valid `traceparent` is continued (an invalid one
    starts a new trace). Every request is sampled regardless of the caller's `sampled` flag, so a
    client cannot keep its requests out of traces. Upstream calls carry only `traceparent`, with
    the upstream-attempt span as parent; the caller's `tracestate` is never forwarded and
    `baggage` is not read. The provider registry receives a `fetch` wrapped by
    `withTracePropagation`, which injects the active span's context, so adapters only have to use
    the injected `fetch`.
  - Responses carry `x-trace-id` when tracing is on, equal to `traceId` in the access log.
- `Metrics` and `Tracer` are passed in through `deps`, so tests assert on them directly.

## Configuration (`src/config`)

One YAML file (path from `GATEWAY_CONFIG`, default `./gateway.config.yaml`), validated with zod at
startup; the process exits with a readable error on invalid config. `${ENV_VAR}` and
`${ENV_VAR:-default}` interpolation is supported for non-secret values (`$${...}` is a literal);
it is applied to string values after YAML parsing, so a reference inside a YAML flow mapping
(`{ ... }`) must be quoted. Secrets are referenced by variable name only. Unknown keys are rejected
everywhere.

```yaml
server:
  host: 0.0.0.0
  port: 8080
  # adminPort: 9090           # optional: serve /healthz, /readyz, /metrics only here
  # adminHost: 0.0.0.0        # interface for adminPort; defaults to host
  bodyLimitBytes: 1048576
  maxHeaderBytes: 16384 # request line + headers; larger requests get 431
  headersTimeoutMs: 10000 # time to receive the headers (slowloris)
  requestTimeoutMs: 30000 # time to receive the whole request, body included
  keepAliveTimeoutMs: 5000
  socketIdleTimeoutMs: 120000 # no bytes either way for this long: socket destroyed
  shutdownDelayMs: 1000 # after SIGTERM: unready but still serving (see Shutdown)
  shutdownGraceMs: 10000 # then: the drain may take this long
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
  # A local Ollama: no key; it ignores tool_choice, so the gateway emulates it (default: native)
  - {
      id: ollama,
      type: openai-compatible,
      baseUrl: http://localhost:11434/v1,
      toolChoice: emulated,
    }
  - {
      id: anthropic,
      type: anthropic,
      baseUrl: https://api.anthropic.com,
      apiKeyEnv: ANTHROPIC_API_KEY,
      defaultMaxTokens: 4096, # sent as max_tokens when the request sets none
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
limits:
  store: memory # or redis
  # redis:
  #   urlEnv: REDIS_URL       # the URL (it may hold a password) comes from this variable
  #   keyPrefix: 'genai-gateway:'
  #   connectTimeoutMs: 2000
  #   commandTimeoutMs: 100
  onStoreError: { rateLimit: fail-open, quota: fail-open }
  quotaReserveCompletionTokens: 1024
tracing:
  trustIncomingContext: false # true: continue an incoming traceparent (trusted callers only)
```

Validation also enforces `headersTimeoutMs <= requestTimeoutMs` (Node requires it),
`socketIdleTimeoutMs > resilience.timeoutMs` (an idle timeout shorter than an upstream attempt
would cut off healthy non-streamed requests), `adminPort != port`, and a `limits.redis` section
when `store: redis`. The Redis URL variable is checked at startup like provider keys. Trace
export is configured by the standard `OTEL_*` environment variables; the file only decides
whether incoming trace context is trusted. The file is read once at startup; changing it means a
restart (in Kubernetes the hashed ConfigMap name rolls the pods).

## Security

- Keys hashed at rest, looked up by digest at a cost independent of the number of keys, confirmed
  with `timingSafeEqual`. Malformed, oversized (over 256 characters) and repeated `Authorization`
  headers are rejected. Upstream credentials and the Redis URL come only from environment
  variables named in config.
- Upstream URLs come only from operator config, never from request input (no SSRF surface).
- Strict schema validation; body size limit (`413`) and header size limit (`431`).
- Slow clients: `headersTimeoutMs` (slowloris), `requestTimeoutMs` (a body trickled byte by byte;
  Fastify's default of 0 would disable Node's own limit), `socketIdleTimeoutMs` (a client that
  stops reading a response) and `keepAliveTimeoutMs`. Node enforces the first two on a check
  interval of at most one second instead of its 30-second default.
- Operational routes are unauthenticated. `server.adminPort` moves them to a separate listener
  bound to `adminHost`, so `/metrics` (which names tenants) and the probes can be kept off the
  public interface.
- Security headers on every response: `x-content-type-options: nosniff`, `x-frame-options: DENY`,
  `content-security-policy: default-src 'none'; frame-ancestors 'none'`,
  `referrer-policy: no-referrer`, `cache-control: no-store` (`no-cache` on SSE),
  `strict-transport-security: max-age=31536000` (honoured only over HTTPS, i.e. behind the
  TLS-terminating proxy) and `cross-origin-resource-policy: same-origin`. No `server` or
  `x-powered-by` header.
- No prompt or completion content in logs, metrics or traces, and no tool names, definitions,
  arguments or results. Metric label values are bounded (see Observability), so request input
  cannot create time series; `GIT_COMMIT` becomes a label only if it looks like a commit hash.
- The gateway never executes tools; it carries calls to the client and results back to the
  model, masking and filtering both. Tool results are untrusted model input (see
  [security.md](security.md)).
- Callers cannot opt out of tracing through `traceparent`: every request is sampled. By default
  they cannot choose the trace id either, and their `tracestate` never reaches a provider.
- Content-filter patterns are operator-supplied; they are compiled at startup and input length is
  capped by the body limit. Regexes in the masking module are linear-time by construction.

## Testing strategy

- Unit tests for every module with injected clock/random; no real timers, no network.
- Adapter tests against local fake upstream HTTP servers that replay realistic provider responses,
  including malformed SSE, mid-stream disconnects and error statuses; a fault-injection suite runs
  real adapters against misbehaving upstreams through the router and the app.
- Bytes captured from a real Ollama server (`test/fixtures/ollama`) replayed through the whole
  app: plain and streamed completions, masked tool calls, ignored `tool_choice`, a missing model.
- An opt-in live suite (`npm run test:live`, never in `npm test` or CI) against a real
  OpenAI-compatible server and model, asserting invariants rather than wording; results and the
  scenarios run by hand are in [live-testing.md](live-testing.md).
- Integration tests through `buildApp` + `inject` covering the full lifecycle and every error code,
  and through a real listening server where connections matter: client disconnects, and the
  shutdown sequence (requests during the delay, a request arriving mid-drain on an open
  connection, keep-alive connections, the grace timeout, a second signal).
- Property tests (fast-check) where an invariant must hold for every input: SSE parsing under
  arbitrary chunking, masking round trips and streamed unmasking, content-filter windows, backoff
  bounds, circuit-breaker state, and the incremental token count equalling the estimate of the
  concatenated text however it is split. For tool calling: streamed unmasking of text and several
  calls under any chunking and any interleaving equals the non-streamed result, and restored
  arguments are valid JSON equal to the original values (quotes, backslashes, control and astral
  characters included); the decoded JSON view is independent of chunking; the Anthropic
  translation of any valid history alternates roles, keeps ids, names and argument objects, and
  places each result right after its call (checked again through a fake upstream that echoes the
  calls back); and the completion count over interleaved text and argument fragments equals the
  estimate of the assembled response.
- Limit-store tests run against a real Redis: `REDIS_URL` if set, otherwise a `redis-server` from
  `PATH` spawned for the run (and killed after it); without either they are skipped and the suite
  name says why. These tests use real time where Redis does (`TIME`, key expiry).
- Coverage thresholds (lines/functions/statements 85 %, branches 80 %) are enforced by
  `npm run test:coverage`.
