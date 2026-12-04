# Architecture decision records

Each record states the context, the decision as implemented, its consequences (including what it
costs), and the alternatives that were rejected. They describe decisions already in the code;
`docs/architecture.md` remains the contract, and each record links to the code that implements it.

| #                                                     | Decision                                                                  |
| ----------------------------------------------------- | ------------------------------------------------------------------------- |
| [0001](0001-no-provider-sdks.md)                      | No provider SDKs: hand-written adapters over `fetch`                      |
| [0002](0002-provider-neutral-domain-openai-edge.md)   | Provider-neutral domain model behind an OpenAI-compatible edge            |
| [0003](0003-retry-and-fallback-before-first-byte.md)  | Retry and fallback only before the first streamed byte                    |
| [0004](0004-circuit-breaker-per-target.md)            | Circuit breaker per target, single half-open probe, failure kinds         |
| [0005](0005-fallback-on-auth-and-not-found.md)        | Fall back on upstream `auth` and `not_found` errors                       |
| [0006](0006-pii-masking-tokenised-placeholders.md)    | PII masking with per-request tokenised placeholders and minimal hold-back |
| [0007](0007-content-filter-ordering-and-window.md)    | Content filter after masking, with a bounded streaming scan window        |
| [0008](0008-quota-reservation-and-settlement.md)      | Quota by reservation and settlement; charging cut-short streams           |
| [0009](0009-redis-token-bucket-lua-and-redis-time.md) | Redis token bucket as one Lua script using Redis `TIME`                   |
| [0010](0010-limits-store-failure-policy.md)           | Fail-open by default when the limits store fails                          |
| [0011](0011-readiness-and-redis-health.md)            | Readiness gates on "Redis reached once", not on live Redis health         |
| [0012](0012-api-keys-as-sha256-digests.md)            | API keys stored as SHA-256 digests, looked up by digest                   |
| [0013](0013-yaml-configuration-env-secrets.md)        | Validated YAML configuration with env-referenced secrets, no database     |
| [0014](0014-admin-port-separation.md)                 | Optional admin port for probes and metrics                                |
| [0015](0015-two-step-shutdown.md)                     | Two-step shutdown: unready but serving, then drain                        |
| [0016](0016-trace-context-trust.md)                   | Incoming trace context is not trusted by default                          |
| [0017](0017-client-side-ttft-and-zeroed-series.md)    | Time to first token measured at the client; known series start at zero    |
| [0018](0018-tool-calling.md)                          | Tool calling: translation, masking inside JSON arguments, filtering       |

Format: `NNNN-short-title.md`, status `Accepted` unless superseded. A change to a recorded
decision gets a new record that supersedes the old one, rather than an edit of history.
