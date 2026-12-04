# 0001. No provider SDKs: hand-written adapters over `fetch`

Status: Accepted

## Context

The gateway talks to OpenAI-compatible servers (OpenAI, Ollama, vLLM, LM Studio) and to
Anthropic. Each vendor ships an SDK, but the gateway needs only one operation per provider (chat
completion, streamed or not), and it needs precise control over what the SDKs usually hide:
timeouts and cancellation, retry (the gateway has its own, see [0003](0003-retry-and-fallback-before-first-byte.md)),
redirect handling, how much of an error body is read, how errors are classified, and which
headers carry trace context.

## Decision

Each provider is an adapter (`packages/gateway/src/providers/openai-compatible.ts`,
`anthropic.ts`) that calls the provider's HTTP API with an injected `fetch`. Shared HTTP
handling lives in `providers/http.ts` and `providers/sse.ts`:

- status to `UpstreamError` kind mapping (`upstreamKindForStatus` in `errors.ts`), `retry-after`
  and `retry-after-ms` parsing;
- `redirect: 'manual'`, so a redirect can never carry the credential header to another host;
- bounded reads: 4 KiB of an error body, 8 MiB of a non-streamed body, 1 MiB per SSE event;
- an incremental SSE parser that tolerates any chunk boundary;
- cancellation of the response body on every early exit, which closes the upstream connection.

`fetch` is injected (`createProviderRegistry`), so tests point adapters at local fake servers and
tracing wraps it to add `traceparent` (`withTracePropagation`).

## Consequences

- Small dependency surface: the runtime dependencies are Fastify, zod, pino, prom-client, yaml,
  ioredis and OpenTelemetry; no vendor code runs in the request path.
- Every behaviour above is explicit and unit-tested against fake upstreams, including malformed
  SSE and mid-stream disconnects (`test/unit/openai-compatible.test.ts`, `anthropic.test.ts`,
  `test/integration/fault-injection.test.ts`).
- Cost: API changes must be tracked by hand. Only text chat is translated; tool calls,
  multimodal content and other features an SDK would expose are not supported (tool-call and
  thinking deltas are dropped, see the comments in both adapters).
- Cost: each adapter re-implements details an SDK gets for free (Anthropic's `max_tokens`
  requirement, system-message lifting, usage accounting from `message_start` and
  `message_delta`).
- Usage the provider does not report is estimated by the gateway's own tokenizer; for streams
  the adapters count tokens as deltas pass (`TokenCounter`, `providers/tokens.ts`) instead of
  keeping the text, so per-stream memory does not depend on output length (an earlier version
  kept the text; measured before and after in
  [performance.md](../performance.md#backpressure)).

## Alternatives rejected

- Vendor SDKs: larger dependency tree, their own retry and timeout logic to disable or work
  around, and less control over redirects, body limits and error text.
- A generic multi-provider client library: hides exactly the error classification the router's
  retry, fallback and circuit-breaker decisions depend on.
