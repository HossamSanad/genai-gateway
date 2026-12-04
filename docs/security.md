# Security

Threat model for the gateway as implemented in `packages/gateway/src`. For each threat: what the
code does, where, and what risk remains. File references are relative to
`packages/gateway/src`. How to report a vulnerability: [`SECURITY.md`](../SECURITY.md).

## Assets

| Asset                            | Where it lives                                                            |
| -------------------------------- | ------------------------------------------------------------------------- |
| Tenant API keys                  | Held by clients; the gateway stores only SHA-256 digests (config)         |
| Upstream provider keys           | Process environment (`providers[].apiKeyEnv`), sent only to that provider |
| Redis URL (may hold a password)  | Process environment (`limits.redis.urlEnv`)                               |
| Prompt and completion content    | In memory for the duration of a request; sent to the configured provider  |
| PII inside prompts               | As above; replaced by placeholders before the provider when masking is on |
| Tool definitions, calls, results | As prompt content; the gateway executes no tool, the client does          |
| Tenant budgets (money)           | Rate-limit buckets and daily token counters (memory or Redis)             |
| Availability                     | The gateway process, its upstreams, Redis                                 |
| Telemetry                        | Logs (stdout), `/metrics`, OTLP traces                                    |
| Configuration                    | YAML file plus environment                                                |

## Trust boundaries

```
 client ──(1)──> [TLS proxy] ──> gateway main port ──(3)──> provider APIs (HTTPS per config)
                                 gateway admin port <──(2)── kubelet / Prometheus
                                 gateway ──(4)──> Redis      gateway ──(5)──> OTLP collector
 operator ──(6)──> config file + environment
```

1. Clients are untrusted. The gateway speaks plain HTTP (no TLS in `app.ts`); TLS terminates at a
   proxy in front of it. `strict-transport-security` is set on every response but only means
   something over HTTPS.
2. Probes and `/metrics` are unauthenticated and meant for the cluster network. Without
   `server.adminPort` they are on the main port.
3. Providers are trusted to process content (that is their purpose) but their responses are
   treated as untrusted input: bounded, validated, never passed through verbatim on error.
4. Redis is trusted for limit state. Integrity of that state decides admission.
5. The trace backend receives span attributes (no content).
6. The operator is trusted: config and environment define upstream URLs, filter patterns and
   secrets.

## Threats

### Credential theft and abuse (tenant keys)

What the code does:

- Digests at rest, digest lookup, constant-time confirmation (`auth/api-key.ts`); duplicate
  digests across tenants are rejected at startup (`config/schema.ts`). Generated keys carry 256
  random bits (`scripts/generate-api-key.mjs`). Decision record:
  [0012](adr/0012-api-keys-as-sha256-digests.md).
- Exactly one `Authorization: Bearer` header with a `b64token` of at most 256 characters; repeated
  headers are rejected (`auth/hook.ts`). Authentication runs before the body is read.
- The `authorization` and `x-api-key` headers and any `apiKey` field are redacted at the logger
  (`observability/logger.ts`, `REDACT_PATHS`); the access log never includes headers.
- A tenant may use only its `allowedModels` (`routes/chat-completions.ts`, `authorizeModel`).

Residual risk:

- A leaked key works until its digest is removed from config and the gateway restarted; there is
  no expiry, no per-key revocation at runtime, no per-key scopes, and telemetry is per tenant, so
  a leaked key cannot be told apart from the tenant's legitimate keys.
- Failed authentications are neither rate-limited nor locked out. They appear only as access
  log lines with `status: 401` and no `tenantId`, and in
  `gateway_http_requests_total{status="401"}`; the log does not record the client address.
- A hand-chosen low-entropy key would be brute-forceable offline from a leaked digest (fast,
  unsalted hash); nothing enforces the generated format.

### Quota and cost abuse

What the code does:

- Per-tenant token bucket (`requestsPerMinute`) and daily token quota with reservation and
  settlement (`limits/`, `routes/chat-completions.ts`); measured to hold across two replicas on
  one Redis ([performance.md](performance.md#rate-limiter-and-quota)). Decision records:
  [0008](adr/0008-quota-reservation-and-settlement.md),
  [0009](adr/0009-redis-token-bucket-lua-and-redis-time.md).
- Disconnecting mid-stream or provoking an output-filter block is still charged
  (`settleQuota`, `meterUpstream`).
- Request size is capped by `server.bodyLimitBytes` (default 1 MiB, `413`).

Residual risk:

- The rate limit counts requests, not concurrency or duration: within its budget a tenant can
  hold many long streams open at once. There is no per-tenant concurrency limit.
- With the default `onStoreError` (`fail-open`), a Redis outage suspends rate limiting and the
  quota for its duration ([0010](adr/0010-limits-store-failure-policy.md)). Set
  `quota: fail-closed` where the quota is a hard spending cap.
- With `store: memory` and N replicas, tenants get N times their limits.
- The gateway's token estimate is not the provider's tokeniser; when the provider reports no
  usage, the charge is an estimate (`usageEstimated: true` in the access log).

### Prompt-borne data leakage

What the code does:

- PII masking of e-mail addresses, phone numbers, IBANs and payment cards before content reaches
  the provider, restored on the way back, with per-request tokenised placeholders
  (`pipeline/masking.ts`, `pipeline/pii.ts`, [0006](adr/0006-pii-masking-tokenised-placeholders.md)).
- Operator content-filter rules on input and output, including streams
  (`pipeline/content-filter.ts`, [0007](adr/0007-content-filter-ordering-and-window.md)).
- Upstream URLs come only from config, so content goes only to configured providers.

Residual risk:

- Detectors are rule-based and cover four entity types. Names, addresses, national identifiers,
  credentials in free text and anything else pass through. Masking and filtering are per-tenant
  switches and can be off.
- The model can emit PII it already knows; masking only restores this request's placeholders, it
  does not detect PII in output.
- Streamed output: a blocked match longer than `holdBackChars + 1` (default 33) characters can be
  partly delivered before the block; one longer than `scanWindowChars` (1024) can be missed.

### Tool calls: a data-leak and injection surface

The gateway never executes a tool. It carries the model's calls to the client and the client's
results back to the model ([0018](adr/0018-tool-calling.md)). Both directions carry data.

What the code does:

- Tool results and the arguments of earlier calls are masked before the provider, as JSON when
  they parse: decoded string values, keys and integers, so an escape such as a JSON Unicode
  escape for `@` cannot hide an address and a card number written as a number is caught
  (`pipeline/masking.ts`, `maskJson`; `pipeline/json-text.ts`).
- Generated arguments are restored JSON-escaped, so a restored value cannot break out of its
  string literal and change the structure of the arguments the client executes, whatever
  characters it contains (`MaskingSession.unmask` in JSON mode). Only this request's
  placeholders are restored, so a model cannot make the gateway insert a value the user did not
  send in this request.
- Input rules see tool results, earlier arguments and the tool definitions (the model reads all
  of them), output rules see generated arguments, all in their decoded JSON view so escapes
  cannot hide a match (`pipeline/content-filter.ts`). A block in streamed arguments ends the
  stream with `finish_reason: content_filter`; the SDK documents that calls run only on
  `tool_calls`.
- History is validated before any upstream call: arguments must be a JSON object, every call
  answered once, by the turn right after it (`routes/openai-format.ts`).
- Tool names, descriptions, arguments and results never reach logs, metrics or spans; only a
  count does (`gateway_tool_calls_total{model,provider}`, `gateway.response.tool_calls`,
  `toolCalls` in the access log). Tool names are client data and unbounded, so they are not a
  label either. Tests feed spaced needles through the leak checks of logs and spans.

Residual risk:

- **Tool results are untrusted model input.** A web page, a document or an e-mail returned by a
  tool can carry instructions aimed at the model (indirect prompt injection), and the gateway
  cannot tell data from instructions. The content filter only catches what an operator rule
  matches. The client must treat every call the model then makes as untrusted: validate the
  arguments against the tool's schema, authorise the action for the end user, and confirm
  anything destructive.
- **Arguments are generated, not checked.** The gateway passes malformed JSON through unchanged
  and does not validate arguments against the schema; `strict` is forwarded to OpenAI-compatible
  upstreams and not applied by the Anthropic adapter.
- **Tool definitions are not masked.** Developers write them; PII placed in a description or a
  schema example reaches the provider. They are filtered on input.
- **Masking scope.** The same four rule-based entity types as for text. A value the tool returns
  that is not one of them (a name, an address, an order history) reaches the provider.
- **Masked integers change type.** A card number sent as a JSON number comes back as a string in
  generated arguments.
- **Streamed arguments.** A blocked match longer than `holdBackChars + 1` characters as received
  can be partly delivered before the block, as for text; the truncated call is visible to the
  client, marked only by the finish reason.

### Log and telemetry leakage

What the code does:

- One access-log line per request with a fixed field set and no content
  (`routes/hooks.ts`, `registerLifecycleHooks`); content-filter logs carry the rule id, never the
  matched text (`pipeline/content-filter.ts`); masking logs nothing.
- Framework errors that quote the request body (invalid JSON) are mapped to fixed messages
  (`routes/error-handler.ts`, `toGatewayError`); `internal_error` responses are generic.
- Spans carry no content; errors record only the stable code, never messages or stacks
  (`observability/otel.ts`, `recordError`).
- Metric label values come from bounded sets; `GIT_COMMIT` becomes a label only if it looks like
  a commit hash (`observability/build-info.ts`).

Residual risk:

- Upstream error summaries (at most 200 characters of the provider's error message, with the
  configured key and credential-like tokens redacted, `providers/http.ts`,
  `summarizeErrorBody`) are logged in `upstreamFailures[].detail`. If a provider quotes request
  content in an error message, that fragment reaches operator logs.
- `/metrics` exposes tenant ids and traffic per tenant, unauthenticated; with the default
  configuration it is on the public port ([0014](adr/0014-admin-port-separation.md)).
- An inbound `x-request-id` matching `[A-Za-z0-9._:-]{1,128}` is reused as the request id, so a
  client can choose (and repeat) the id under which its requests are logged.

### Server-side request forgery

What the code does:

- No request field selects a URL: `model` is an alias resolved against config, and adapters post
  to `baseUrl` from config (`config/schema.ts` accepts only `http`/`https`).
- Redirects are never followed (`redirect: 'manual'` in `providers/http.ts`), so a provider
  cannot bounce the gateway, or its credential header, elsewhere.

Residual risk: the operator controls every outbound URL (providers, OTLP endpoint). A config
pointing a provider at an internal service would be an operator error, not a client capability.

### Denial of service

What the code does:

- Body limit (`413`), header limit (`431`, `maxHeaderBytes`), `headersTimeoutMs` against
  slowloris, `requestTimeoutMs` against a trickled body, `socketIdleTimeoutMs` against a client
  that stops reading, enforced at most one second late (`app.ts`).
- Unauthenticated requests are rejected before body parsing (one SHA-256 per request).
- Masking regexes are linear-time by construction and tested with 200 kB adversarial inputs
  (`pipeline/pii.ts`). The streaming content filter scans a bounded window per chunk.
- Upstream reads are bounded (4 KiB error bodies, 8 MiB non-streamed bodies, 1 MiB per SSE event,
  `providers/http.ts`, `providers/sse.ts`); a client disconnect aborts the upstream call.
- Streams respect TCP backpressure: a slow reader holds back the upstream instead of being
  buffered without bound (measured in [performance.md](performance.md#backpressure)).
- The circuit breaker stops retries against a failing target (`routing/circuit-breaker.ts`).

Residual risk:

- No connection cap, per-IP limit or global concurrency limit; those are left to the proxy in
  front.
- A client that reads slowly but steadily is never cut off by `socketIdleTimeoutMs`, so it keeps
  a stream (and its upstream call) open as long as it likes. What one open stream holds is bounded
  by socket buffers and the pipeline's windows, not by the length of the output (streamed text is
  counted incrementally for usage estimation, never kept; measured in performance.md), but many
  open streams still add up, and nothing caps their number.
- Content-filter patterns are operator-supplied JavaScript regular expressions with no complexity
  check; a pattern with catastrophic backtracking is evaluated against inputs of up to the body
  limit.
- Retries multiply upstream load: up to `1 + maxRetries` attempts per target, per request.

### Upstream key exposure

What the code does:

- Keys come only from environment variables named in config, are checked at startup, and are
  sent only to their provider (`providers/registry.ts`; `Authorization` for openai-compatible,
  `x-api-key` for Anthropic).
- No redirect is followed, so the key header cannot be forwarded to another host.
- Error summaries redact the configured key and credential-like tokens before they reach logs
  (`summarizeErrorBody`); provider error bodies never reach clients.
- Keys are never logged; logger redaction covers `apiKey` fields as a safety net.

Residual risk: keys sit in the process environment and memory. Anyone who can read the process
environment or a heap dump on the host has them.

### Trace and header injection

What the code does:

- By default (`tracing.trustIncomingContext: false`) a client cannot choose the trace its
  request joins: the root span starts a new trace and links to the caller's span, whose trace id
  is recorded as `gateway.incoming_trace_id` (`observability/otel.ts`). With `true`, a valid
  inbound `traceparent` is continued; an invalid one starts a new trace. Every request is sampled
  regardless of the caller's flag, so a client cannot keep its requests out of traces.
- Only `traceparent` is sent to providers, carrying the gateway's own attempt span. The caller's
  `tracestate` is never forwarded, in either mode, and `baggage` is not read at all.
- `x-request-id` is accepted only if it matches `[A-Za-z0-9._:-]{1,128}`, otherwise replaced
  (`routes/hooks.ts`).
- Response headers carry only fixed values, config values or gateway-generated ids. Logs are
  JSON (pino), so a header value cannot forge a log line.
- No client header is forwarded to providers; the adapters build upstream headers themselves.

Residual risk:

- With `trustIncomingContext: true`, a client can choose the trace id its request joins (for
  example, attach its requests to another trace id it knows). Turn it on only when every caller
  is trusted. Trace ids are not authorisation either way.
- The link and `gateway.incoming_trace_id` are client-supplied (format-validated as 32 hex
  characters by the propagator); they help correlation and prove nothing.

### Supply chain

What the code does:

- No provider SDKs ([0001](adr/0001-no-provider-sdks.md)); runtime dependencies are Fastify, zod,
  pino, prom-client, yaml, ioredis and the OpenTelemetry API/SDK/exporter
  (`packages/gateway/package.json`). `npm ls --omit=dev --all --parseable` lists 79 paths
  including the workspace itself.
- `package-lock.json` is committed; no installed package declares an `install`, `preinstall`
  or `postinstall` script (checked with `npm query`).

Residual risk: the container build and CI pipeline (image pinning, provenance, dependency
updates, scanning) are outside this document; review them separately.

## Known limitations

Each verified against the code at the time of writing.

| Limitation                                                                                     | Where                                               |
| ---------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| PII detection is rule-based: four entity types, no names, addresses or national ids            | `pipeline/pii.ts`                                   |
| Content filter is regex-based, operator patterns unchecked for complexity                      | `pipeline/content-filter.ts`, `config/schema.ts`    |
| Single Redis endpoint (one ioredis client from a URL); no Sentinel or Cluster                  | `limits/redis.ts`, `RedisLimitsConnection`          |
| Configuration is read once; tenants, keys and limits change only with a restart                | `index.ts` (no reload signal), `config/loader.ts`   |
| No per-key identity, expiry or runtime revocation                                              | `auth/api-key.ts`                                   |
| No TLS in the process; relies on a terminating proxy                                           | `app.ts`                                            |
| `/metrics` and probes unauthenticated; on the public port unless `adminPort` is set            | `routes/operational.ts`, `app.ts`                   |
| No connection, per-IP or concurrency limits                                                    | `app.ts`                                            |
| Circuit-breaker state and the memory limit store are per replica                               | `routing/circuit-breaker.ts`, `limits/`             |
| Rate limiting and quota are suspended during a Redis outage with the default fail-open policy  | `limits/guarded.ts`                                 |
| No cap on concurrent streams; a slow but steady reader may hold one open indefinitely          | `app.ts`, `routes/chat-completions.ts`              |
| Provider error messages (up to 200 characters, redacted) are logged and may quote request text | `providers/http.ts`                                 |
| Tool results reach the model unchecked apart from masking and operator filter rules            | `pipeline/masking.ts`, `pipeline/content-filter.ts` |
| Generated tool arguments are not validated against the tool's schema                           | `providers/`, `routes/openai-format.ts`             |
