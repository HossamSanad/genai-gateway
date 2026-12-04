# genai-gateway

[![CI](https://github.com/HossamSanad/genai-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/HossamSanad/genai-gateway/actions/workflows/ci.yml)
[![CodeQL](https://github.com/HossamSanad/genai-gateway/actions/workflows/codeql.yml/badge.svg)](https://github.com/HossamSanad/genai-gateway/actions/workflows/codeql.yml)

A self-hosted gateway that puts one OpenAI-compatible API in front of several LLM providers.
Applications authenticate with a per-tenant API key and never hold provider keys; the gateway
enforces model allow-lists, rate limits and daily token quotas (shared across replicas through
Redis), masks PII before it leaves, filters content in both directions, retries and falls back
across providers behind circuit breakers, and exports Prometheus metrics, OpenTelemetry traces
and one structured access-log line per request. It is a TypeScript service on Node.js 22 and
Fastify, with a typed client SDK, Kubernetes and compose deployments, alerting rules with tests,
and a benchmark harness whose findings drove the last round of fixes. Besides replayed provider
formats, it has been run against a real model (Ollama with `qwen2.5:1.5b`); what that found is in
[docs/live-testing.md](docs/live-testing.md).

![Terminal recording: the gateway starts with the example config, a streamed completion arrives chunk by chunk, an e-mail address goes through masking and comes back, and the tool-calling example runs a two-turn agent loop](docs/images/quickstart.gif)

<sub>The quickstart below, recorded with [vhs](https://github.com/charmbracelet/vhs) from
[`docs/images/quickstart.tape`](docs/images/quickstart.tape) against the mock provider.</sub>

## Features

- **API**: `POST /v1/chat/completions` (OpenAI request and response shape, streaming over SSE)
  and `GET /v1/models`, plus a gateway extension for server-side prompt templates. One error
  envelope with 16 stable codes, a request id on every response.
- **Tool calling**: OpenAI's `tools`, `tool_choice`, `parallel_tool_calls`, `tool_calls` and
  `tool` messages, streamed as OpenAI's fragments, translated to Anthropic's `tool_use` and
  `tool_result` blocks, validated as OpenAI does (every call answered, arguments a JSON object).
  PII in tool results and arguments is masked before the provider and restored, JSON-escaped, in
  the arguments the client executes; the content filter reads arguments with JSON escapes
  decoded. The gateway executes no tool.
- **Providers**: `openai-compatible` (OpenAI, Ollama, vLLM, LM Studio; `toolChoice: emulated` for
  servers that ignore `tool_choice`), `anthropic` (Messages API, translated both ways) and a
  deterministic `mock` with failure injection. Adapters are hand-written over `fetch`; no provider
  SDKs. Run live against Ollama 0.40.19; the hosted OpenAI and Anthropic APIs are not yet.
- **Resilience**: per-attempt timeouts (also as an idle timeout between stream chunks), retries
  with full-jitter backoff that honour `retry-after`, fallback to the next target, and a circuit
  breaker per provider and model with a single half-open probe. Retry and fallback stop at the
  first streamed byte, so a client never sees two answers spliced together.
- **Tenancy and limits**: API keys stored as SHA-256 digests and looked up by digest (the cost
  does not grow with the number of keys), model allow-lists, a token-bucket rate limit and a
  daily token quota per tenant. With Redis, both are atomic Lua scripts using Redis time; the
  quota reserves an estimate at admission and settles actual usage, so however many requests and
  replicas run concurrently, the overshoot stays below one request when the estimates are upper
  bounds. Fail-open or fail-closed is configurable per limit.
- **Orchestration pipeline**: templating, PII masking (e-mail, phone, IBAN, payment card) with
  per-request placeholders restored in responses and across stream chunks, and a regex content
  filter (block or flag, input and output) that scans streams in a bounded window with a
  configurable hold-back.
- **Observability**: Prometheus metrics with bounded labels (time to first token as the client
  sees it and as the provider delivers it), OpenTelemetry traces with `gen_ai.*` attributes and
  one span per upstream attempt, a Grafana dashboard, alerts and SLO burn-rate rules with
  `promtool` tests, and a runbook whose queries were run against a live Prometheus.
- **Operations**: readiness that gates on Redis without flapping on Redis outages, a two-step
  graceful shutdown that drains streams without dropping requests, an optional separate admin
  port for probes and metrics, slow-client timeouts, and a distroless, non-root, read-only
  container image.

## Quickstart

Needs Node.js 22.13 or later and nothing else: the example config serves every request from the
mock provider, so no API keys, Redis or Docker.

```sh
git clone https://github.com/HossamSanad/genai-gateway.git
cd genai-gateway
npm ci
npm run build
GATEWAY_CONFIG=gateway.config.example.yaml npm start
```

If port 8080 is taken, start it with `PORT=8081 GATEWAY_CONFIG=gateway.config.example.yaml npm start`
and use that port below. In a second terminal, a completion with the example config's demo key:

```sh
curl -s http://localhost:8080/v1/chat/completions \
  -H 'Authorization: Bearer gk_demo_local_development_only' \
  -H 'content-type: application/json' \
  -d '{"model":"default","messages":[{"role":"user","content":"Reach me at jane.doe@example.com"}]}'
```

```text
{"id":"chatcmpl-c4e164be-07c6-416a-991b-c215d65c946a","object":"chat.completion","created":1796346502,"model":"default","choices":[{"index":0,"message":{"role":"assistant","content":"This is a deterministic mock response from mock-1. You said: Reach me at jane.doe@example.com"},"finish_reason":"stop"}],"usage":{"prompt_tokens":11,"completion_tokens":24,"total_tokens":35}}
```

The mock echoes what it received. It received `<EMAIL_1_…>`, not the address: masking replaced
it on the way out and restored it on the way back. `curl -i` shows the routing and rate-limit
headers (`x-gateway-provider`, `x-gateway-attempts`, `x-ratelimit-remaining`, `x-request-id`).
The same request streamed:

```sh
curl -sN http://localhost:8080/v1/chat/completions \
  -H 'Authorization: Bearer gk_demo_local_development_only' \
  -H 'content-type: application/json' \
  -d '{"model":"default","stream":true,"messages":[{"role":"user","content":"Hi"}]}'
```

```text
data: {"id":"chatcmpl-83f104f9-b5a1-4b9d-839c-814ba6cd595f","object":"chat.completion.chunk","created":1796346502,"model":"default","choices":[{"index":0,"delta":{"role":"assistant","content":"This "},"finish_reason":null}]}

data: {"id":"chatcmpl-83f104f9-b5a1-4b9d-839c-814ba6cd595f","object":"chat.completion.chunk","created":1796346502,"model":"default","choices":[{"index":0,"delta":{"content":"is a "},"finish_reason":null}]}

(five more content chunks)

data: {"id":"chatcmpl-83f104f9-b5a1-4b9d-839c-814ba6cd595f","object":"chat.completion.chunk","created":1796346502,"model":"default","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":15,"total_tokens":17}}

data: [DONE]
```

The typed client from `packages/sdk`, run from the repository root (`GATEWAY_URL` if you changed
the port). The `resilient` alias lists a provider that always fails before a healthy one:

```sh
node --input-type=module <<'EOF'
import { GatewayClient } from '@genai-gateway/sdk';

const client = new GatewayClient({
  baseUrl: process.env.GATEWAY_URL ?? 'http://localhost:8080',
  apiKey: 'gk_demo_local_development_only',
});

const { data, meta } = await client.chat.completions
  .create({ model: 'resilient', messages: [{ role: 'user', content: 'Hello' }] })
  .withMeta();
console.log(data.choices[0]?.message.content);
console.log(`served by ${meta.provider} after ${meta.upstreamAttempts} upstream attempts`);

const stream = await client.chat.completions.create({
  model: 'default',
  messages: [{ role: 'user', content: 'Stream this' }],
  stream: true,
});
const { text, usage } = await stream.collect();
console.log(text, usage);
EOF
```

```text
This is a deterministic mock response from mock-1. You said: Hello
served by mock after 4 upstream attempts
This is a deterministic mock response from mock-1. You said: Stream this { prompt_tokens: 3, completion_tokens: 16, total_tokens: 19 }
```

Three attempts on the failing target (one try, two retries), then the fallback. Ctrl-C in the
first terminal drains and exits. Next steps: `node examples/resilience/index.mjs` for typed
errors and rate limits, `node examples/tool-calling/index.mjs` for a tool-calling loop,
[examples/ollama](examples/ollama/README.md) for a real local model, or the
[compose stack](deploy/README.md#local-stack-docker-compose) for two replicas with Redis,
Prometheus, Grafana and Jaeger.

## How a request flows

```mermaid
flowchart TD
    client(["Client or SDK"]) -->|"POST /v1/chat/completions"| auth
    subgraph gateway ["genai-gateway"]
        auth["Authenticate API key, resolve tenant"] --> validate["Validate body, authorise model alias"]
        validate --> limits["Rate limit, reserve quota estimate"]
        limits --> inbound["Input pipeline: templating, PII masking, input filter"]
        inbound --> router["Router: targets of the alias, circuit breaker, timeout, retry, fallback"]
        router --> outbound["Output pipeline: output filter, unmasking, per chunk when streaming"]
        outbound --> settle["Settle quota with reported or estimated usage"]
    end
    router -->|"attempt 1"| providerA[("Provider A")]
    router -.->|"fallback"| providerB[("Provider B")]
    limits <-.-> redis[("Redis, optional")]
    settle --> response(["JSON response or SSE stream"])
    gateway -.-> telemetry["Metrics, traces, access log"]
```

The full lifecycle, including what is charged when a stream is cut short, is in
[docs/architecture.md](docs/architecture.md#request-lifecycle).

## Documentation map

**Providers and resilience.** Adapter contract, error classification (which failures retry,
fall back or open a circuit) and the streaming rules:
[architecture: providers](docs/architecture.md#providers-srcproviders),
[routing and resilience](docs/architecture.md#routing-and-resilience-srcrouting),
[ADR 0003](docs/adr/0003-retry-and-fallback-before-first-byte.md) to
[0005](docs/adr/0005-fallback-on-auth-and-not-found.md). What happened against a real model, scenario by scenario:
[live testing](docs/live-testing.md).

**Orchestration pipeline.** [Templating, masking and the content filter](docs/architecture.md#orchestration-pipeline-srcpipeline),
with their ordering ([ADR 0007](docs/adr/0007-content-filter-ordering-and-window.md)). The
detectors are rules, not models: four PII types, no names, addresses or national ids; phone
numbers without a `+` or trunk `0` prefix are deliberately not detected, to keep order numbers
and ids intact. The content filter is operator-written regular expressions, and its streaming
hold-back adds latency (measured below).

**Tenancy and limits.** Keys, the token bucket, quota reservation and settlement, and what
happens when Redis fails: [architecture](docs/architecture.md#tenancy-authentication-and-limits-srcauth-srclimits),
[ADR 0008](docs/adr/0008-quota-reservation-and-settlement.md) to
[0010](docs/adr/0010-limits-store-failure-policy.md).

**Observability.** Metric and span reference in the
[architecture](docs/architecture.md#observability-srcobservability); the
[Grafana dashboard](deploy/observability/grafana/dashboards/genai-gateway.json),
[alerts](deploy/observability/prometheus/rules/gateway-alerts.yml) and
[SLOs](deploy/observability/prometheus/rules/gateway-slo.yml) with
[promtool tests](deploy/observability/prometheus/tests); the [runbook](docs/runbook.md) has one
section per alert and a table for every error code.

![Grafana dashboard with request rate, 5xx ratio, p95 time to first token, active streams, two replicas up, two open circuits, and request, error and latency panels over ten minutes](docs/images/grafana-dashboard.png)

_The provisioned Grafana dashboard on the compose stack under live traffic: two replicas, request
rate, time to first token, open streams and circuit state._

![Jaeger trace of POST /v1/chat/completions: templating, masking and content-filter spans, three failed chat flaky-1 attempt spans with error.type server, then a chat mock-1 span](docs/images/jaeger-retry-fallback-trace.png)

_A `resilient` request in Jaeger: three attempts at `mock-flaky` fail, then the gateway falls back
to `mock` and answers 200._

**Security.** [Threat model](docs/security.md) with trust boundaries, the protections in the
code, residual risks and known limitations; [reporting a vulnerability](SECURITY.md).

**Performance.** [docs/performance.md](docs/performance.md): one process on an Apple M5 over
loopback with a fake upstream, so the gateway's own cost is isolated and absolute numbers are a
property of that machine:

| Measurement                                | Result                                                                                   |
| ------------------------------------------ | ---------------------------------------------------------------------------------------- |
| Added latency, non-streamed, one client    | +0.13 ms at p50 with the pipeline off, +0.17 ms with masking and content filter          |
| Saturation, one process                    | about 8 200 req/s pipeline off, 6 100 with masking and filter                            |
| Streaming, 100 to 500 concurrent streams   | +1.4 to 3 ms time to first token at p50; the content filter's hold-back adds 22 to 26 ms |
| Graceful shutdown under load               | 300 of 300 in-flight streams completed; 0 failed requests from readiness-aware clients   |
| Memory, 20 slow readers of 100 MiB streams | heap stayed between 29 and 61 MiB while 744 MiB were delivered                           |

Every number has its method, raw results (`bench/results/`) and caveats in the document; the
harness is in [`bench/`](bench/).

**Deployment.** [deploy/README.md](deploy/README.md): the container image (multi-stage,
distroless Node.js 22, UID 65532, read-only root filesystem), a compose stack (two replicas
behind nginx sharing limits through Redis, with Prometheus, Grafana, an OpenTelemetry collector
and Jaeger), and Kubernetes manifests (Kustomize base with `dev` and `prod` overlays, probes,
PodDisruptionBudget, HPA, NetworkPolicy, a shutdown timeline that adds up, and a Prometheus
Operator component). An [end-to-end test on kind](deploy/README.md#kubernetes) applies the dev
overlay to a real cluster, checks probes, shared rate limits across pods, the NetworkPolicies and
the read-only, non-root containers, then runs `kubectl rollout restart` under non-streaming and
SSE load and fails on a single failed request or a stream without `[DONE]`.

**CI/CD and supply chain.** [CI](.github/workflows/ci.yml) runs format, lint and type checks,
the tests with coverage thresholds on Node 22 and 24 against a real Redis, the examples smoke
test and the benchmark's CI profile, `npm audit` and registry signature checks, hadolint, an
image build with a container smoke test and a Trivy scan, the kind end-to-end test on that image
(`k8s-e2e`), Kubernetes validation (kustomize, kubeconform, the gateway's own config schema),
`promtool` rule tests and actionlint. The live tests against a model are not in CI.
[CodeQL](.github/workflows/codeql.yml), [dependency review and gitleaks](.github/workflows/security.yml)
and Dependabot run alongside. [Releases](.github/workflows/release.yml) build multi-arch images,
sign them keylessly with cosign and attach SLSA provenance and an SPDX SBOM. Actions are pinned
by commit SHA, and third-party images by digest.

**SDK.** [packages/sdk](packages/sdk/README.md): a typed, zero-dependency client with streaming
as an async iterable, typed tool calls (`collect()` assembles streamed calls,
`parseToolArguments` never throws), typed error codes, retries that honour `retry-after`,
timeouts and cancellation. Its contract tests drive the real gateway.

**Examples.** [quickstart](examples/quickstart/README.md),
[resilience](examples/resilience/README.md) and [tool calling](examples/tool-calling/README.md),
a minimal agent loop whose tool receives the real e-mail address while the provider only sees a
placeholder (all three run in CI), [a local Ollama model](examples/ollama/README.md) behind the
gateway with captured output, and a [SAP CAP service](examples/cap-service/README.md) that
exposes an OData action implemented through the gateway.

**Design decisions.** Eighteen [architecture decision records](docs/adr/README.md), each with
the costs of the choice and the alternatives rejected.

## Limitations and roadmap

- **One real model, no hosted provider.** The `openai-compatible` adapter has been run against
  Ollama 0.40.19 with `qwen2.5:1.5b`: chat, streaming, templates, masking, tool calls streamed and
  not, an agent loop, fallback and circuit recovery with Ollama stopped and restarted, timeouts,
  disconnects and slow readers ([live testing](docs/live-testing.md)). It found two defects, both
  fixed: `stream_options` was rejected, and Ollama ignores `tool_choice` and
  `parallel_tool_calls`, which the gateway now emulates. The hosted OpenAI and Anthropic APIs,
  vLLM, LM Studio and larger models have not been run; their adapters are tested against recorded
  and documented formats only.
- **Chat with text and function tools only.** No images or other content parts, embeddings or
  other endpoints; thinking blocks from providers are dropped. Tool calling covers client-side
  function tools: no Anthropic server tools (web search, code execution), no legacy
  `functions`/`function_call` fields, and `strict` is not applied on Anthropic
  ([ADR 0018](docs/adr/0018-tool-calling.md) lists what is left out and why). Against Ollama,
  `tool_choice: required` cannot be enforced and a named choice only narrows the tools offered.
- **Placeholder masking depends on the model copying placeholders.** A model that writes
  `<EMAIL_1_3f9a2c7e>` back intact gets the real value restored; one that mangles it (`<EMAIL>`)
  returns the mangled text, never the value. With `qwen2.5:1.5b`, a tool received the real
  address in 32 of 80 requests (40 %) against 39 of 40 with masking off, and all three of an
  e-mail, IBAN and card came back in 53 of 80 requests (66 %) against 31 of 40 unmasked. Larger
  models were not measured. The provider never saw a value in any of these runs.
- **Rule-based safety.** PII detection covers four entity types with regular expressions and
  checksums; the content filter is operator regexes with no complexity check. A model-based
  classifier would sit behind the same pipeline interface.
- **Token estimates.** When a provider reports no usage, the gateway's own tokeniser estimates it;
  it does not match provider tokenisers exactly. Against Ollama, completion estimates were 0.75 to
  1.01 times the server's count, and prompt estimates about 30 tokens low, because the server's
  chat template is invisible to the gateway.
- **Single Redis endpoint.** One connection from a URL; no Sentinel or Cluster support.
- **Static configuration.** Tenants, keys and limits are read at startup; changing them is a
  restart (a rolling one in Kubernetes, triggered by the hashed ConfigMap).
- **Per-replica state.** Circuit breakers (and the in-memory limit store) are per process.
- **No connection, per-IP or concurrency limits** in the process; those belong to the proxy in
  front, which also terminates TLS.
- **Measured on one machine over loopback.** Network, TLS and real provider latency are not in
  the numbers; see the benchmark's [limitations](docs/performance.md#limitations-of-loopback-benchmarking).

Next: running the adapters against the hosted OpenAI and Anthropic APIs, including tool calling,
and Redis Sentinel support.

## Project layout

```
packages/gateway   the service (@genai-gateway/server): src/ and unit + integration tests
packages/sdk       the TypeScript client (@genai-gateway/sdk)
examples/          quickstart, resilience, tool calling, Ollama, SAP CAP service
bench/             benchmark harness, reproductions of fixed defects, recorded results
deploy/            Dockerfile helpers, compose stack, Kubernetes, Prometheus rules, Grafana
docs/              architecture, ADRs, runbook, security, performance
```

The [architecture document](docs/architecture.md#repository-layout) has the module-level layout
and the dependency rule between modules.

## Development

```sh
npm ci                   # install (Node.js 22.13+)
npm run build            # compile both packages
npm test                 # unit and integration tests; Redis tests use REDIS_URL or a local redis-server
npm run test:coverage    # the same with coverage thresholds
npm run test:live        # opt-in, against a real model: see docs/live-testing.md
npm run typecheck && npm run lint && npm run format:check
npm run examples:smoke   # starts the gateway and runs the examples against it
npm run bench:ci         # benchmark CI profile with assertions, about 90 seconds
npm run generate-api-key # a new tenant key and the hash to put in the config
```

Conventions and commit style: [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE), copyright 2026 Hossam Shousha.
