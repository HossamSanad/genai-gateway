## What and why

<!-- What changes, and the problem it solves. Link issues. -->

## How it was verified

<!-- Tests added or run, manual checks (e.g. docker compose stack, smoke test). -->

## Checklist

- [ ] Tests cover the change; `npm test` passes locally
- [ ] `docs/architecture.md` updated if behaviour, config, metrics or the API changed
- [ ] Metric or label changes reflected in `deploy/observability` (dashboard, alerts, rule tests)
- [ ] Config changes reflected in `gateway.config.example.yaml`, `deploy/compose` and `deploy/k8s`
- [ ] No secrets, keys or prompt content in code, logs, fixtures or this PR
