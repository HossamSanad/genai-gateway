# Contributing

## Setup

Node.js 22.13 or later (`.nvmrc`). Optional: `redis-server` on `PATH` for the limit-store tests,
or `REDIS_URL` pointing at a Redis dedicated to tests (they flush its script cache); without
either, those tests are skipped and say so.

```sh
npm ci
npm run build
```

## Commands

| Command                                                | What it does                                               |
| ------------------------------------------------------ | ---------------------------------------------------------- |
| `npm test`                                             | Unit and integration tests of both packages (vitest)       |
| `npm run test:coverage`                                | The same, failing below the coverage thresholds            |
| `npm run typecheck`, `npm run lint`                    | TypeScript (strict) and ESLint                             |
| `npm run format` / `npm run format:check`              | Prettier                                                   |
| `npm run examples:smoke`                               | Starts the built gateway and runs the examples against it  |
| `npm run bench:ci`                                     | Benchmark CI profile with assertions (about three minutes) |
| `GATEWAY_CONFIG=gateway.config.example.yaml npm start` | Runs the built gateway with the example config             |

CI runs all of these except `npm start`; a change is ready when they pass locally.

## Tests

- **No real time.** Everything that waits (timeouts, backoff, rate limits, quotas, the shutdown
  delay) takes a `Clock` from `src/domain/clock.ts`. Tests pass a `ManualClock`
  (`test/helpers/clock.ts`) and advance it; they do not sleep. Randomness is injected the same
  way.
- **No network.** Provider adapters are tested against local fake upstreams on 127.0.0.1
  (`test/helpers/fake-upstream.ts`) that replay the providers' documented formats, including
  malformed and truncated streams. Nothing calls a real provider. The only external process is
  the local Redis for the limit-store tests.
- **Property tests for invariants.** Where a property must hold for every input (parsing under
  arbitrary chunking, masking round trips, filter windows, token counting across splits, backoff
  bounds), write a fast-check property next to the examples.
- **Through the real app.** Integration tests build the app with `buildApp(deps)` and use
  Fastify's `inject`, or listen on port 0 when connection behaviour matters.
- A bug fix comes with a test that fails without it. A defect found by measurement also gets a
  reproduction in `bench/src/repro/` that exits 1 while it exists.

## Changes and commits

- `docs/architecture.md` is the contract: a change in behaviour updates it in the same change.
  A change to a recorded decision gets a new ADR in `docs/adr/` that supersedes the old one.
- Config changes are reflected in `gateway.config.example.yaml` and the configs under `deploy/`;
  `deploy/k8s/validate.sh` checks them against the schema.
- Commits follow [Conventional Commits](https://www.conventionalcommits.org/): `feat`, `fix`,
  `docs`, `test`, `build`, `ci`, `chore`, with an optional scope (`fix(providers): ...`). The
  subject says what changes in the imperative; the body says why. One logical change per commit.
