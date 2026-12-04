# 0013. Validated YAML configuration with env-referenced secrets, no database

Status: Accepted

## Context

The gateway needs providers, model aliases, tenants, limits, templates and filter rules. A
database plus an admin API would allow changes at runtime, but adds a stateful dependency, a
schema, migrations and an admin surface to secure. The project targets self-hosting where
configuration is usually managed as code (Git, config maps).

## Decision

`config/` (`loader.ts`, `schema.ts`, `interpolate.ts`):

- One YAML file (`GATEWAY_CONFIG`, default `./gateway.config.yaml`), parsed and validated with
  zod at startup; unknown keys are rejected everywhere, and cross-references (targets to providers,
  tenants to aliases, duplicate ids and key digests, timeout relationships, regex compilation)
  are checked. The process exits with a readable list of problems on invalid config.
- `${VAR}` and `${VAR:-default}` interpolation for non-secret values, applied to string values
  after YAML parsing, so an environment value can never change the document's structure.
- Secrets are referenced by variable name only: provider keys via `apiKeyEnv`, the Redis URL via
  `limits.redis.urlEnv`. Missing variables are reported at startup.
- Configuration is read once. There is no reload signal or admin API.

## Consequences

- No database to run, back up or secure; configuration can be reviewed and versioned; a bad
  config fails at startup instead of at the first request that needs it.
- Secrets never appear in the file, only in the process environment.
- Cost: every change (a new tenant, a rotated key, a revoked key, a changed limit) needs a
  restart, in practice a rolling restart. In-memory state is lost on restart: circuit-breaker
  state and, with the memory store, rate-limit buckets and quota counters (which then start from
  zero for the day).
- Cost: no self-service tenant management.
- Cost: secrets in environment variables are visible to anyone who can read the process
  environment on the host (same user or root).

## Alternatives rejected

- Database plus admin API: a stateful dependency and a privileged API for a gateway whose
  configuration changes rarely.
- Secrets inline in YAML: leaks with every copy of the file.
- Interpolating before parsing: an environment value containing YAML syntax could change the
  document.
- Hot reload: possible later; it needs atomic swap of every component built from config
  (authenticator, router, breakers, pipeline) and a policy for in-flight requests.
