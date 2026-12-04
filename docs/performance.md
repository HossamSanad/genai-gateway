# Performance and behaviour under load

What the gateway costs and how it behaves under load, measured on one machine over loopback with
a fake upstream, so that the gateway's own overhead is isolated from model latency. Every number
here comes from the runs recorded in `bench/results/*.json`, all on 4 December 2026: overhead,
streaming, soak and rate limits with the gateway source at commit `148021b`; shutdown and
backpressure re-run after the fixes described below, at commit `0d4e6c6`. The tables were printed
from those files with `npm run tables`. Read the
[limitations](#limitations-of-loopback-benchmarking) before using any number for capacity
planning.

## Summary

| Question                                      | Result on this machine                                                                                                                                                                  |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Added latency, non-streamed, below saturation | p50 +0.13 ms at concurrency 1 and +0.7 ms at 8 (pipeline off); masking adds 0.03 to 0.23 ms, the content filter 0.01 to 0.09 ms on top                                                  |
| Maximum sustainable rate, one process         | about 8 200 req/s pipeline off, 6 600 with masking, 6 100 with masking and filter (direct to the fake upstream: about 49 800)                                                           |
| Streaming, 100 and 500 concurrent streams     | time to first token +1.4 to 3 ms at p50, per-chunk delivery +0.5 to 1.4 ms; with the content filter, +22 to 26 ms TTFT and +42 to 43 ms per chunk (32-character hold-back)              |
| Streaming, 1 000 concurrent streams           | the single gateway process saturates (about 50 000 chunks/s): TTFT +104 ms p50, per-chunk +21 ms; every stream still completed                                                          |
| Content filter with token-sized chunks        | TTFT 52 ms without, 216 ms with the filter (4-character chunks every 20 ms)                                                                                                             |
| Memory over a 5-minute soak (300 streams)     | 84 858 streams, all complete; heap minimum per 30 s window between 56 and 84 MiB with no upward trend; RSS between 170 and 289 MiB                                                      |
| Redis limits store                            | +0.2 ms p50 at concurrency 1; saturation throughput 8 177 → 4 820 req/s at concurrency 32                                                                                               |
| Shared rate limit, two processes              | 131 admitted against a computed maximum of 132 (Redis); 262 with the in-memory store                                                                                                    |
| Shared quota, two processes                   | 50 094 tokens charged against a 50 000 limit, one request being 253 tokens                                                                                                              |
| Graceful shutdown                             | 300 of 300 in-flight streams ended with `[DONE]`; exit 0 about 30 ms after the last stream; no request from readiness-aware clients failed (before the fix: 4 to 9 resets per shutdown) |
| Backpressure                                  | the upstream is held back (unread gap flat at about 54 MiB for 20 readers); gateway heap peaked at 61 MiB while 744 MiB were delivered (before the fix: 797 MiB, one-for-one)           |

The first full run found three defects. Each has a reproduction in `bench/src/repro/` that exits 1
while the defect exists; all three now exit 0, and `npm run ci` runs them as regression checks:

1. **Requests failed at SIGTERM** (`npm run repro:shutdown-reset`). See
   [zero-drop shutdown](#zero-drop-shutdown).
2. **Exit code 1 after a complete drain with default settings**
   (`npm run repro:shutdown-keepalive`). See [zero-drop shutdown](#zero-drop-shutdown).
3. **Per-stream memory proportional to output length** (`npm run repro:stream-memory`). See
   [backpressure](#backpressure).

## How to reproduce

Prerequisites: Node.js 22, `npm install` at the repository root (the gateway's dependencies), and
`redis-server` on `PATH` or in `/opt/homebrew/bin` for the Redis scenarios (they are skipped
otherwise). No Docker, no API keys, no network beyond 127.0.0.1.

```sh
cd bench
npm run bench                       # every scenario, about 25 minutes; builds the gateway first
npm run bench -- overhead streaming # selected scenarios: overhead streaming soak ratelimit shutdown backpressure
npm run tables                      # the tables below, printed from bench/results/*.json
npm run ci                          # fast subset with assertions, about 90 seconds
```

`bench/` is a separate npm package with its own lockfile, outside the root `workspaces` glob
(`packages/*`), so the root `npm test` does not run it. It has no dependencies of its own: the
load generators are built on `node:http` and `worker_threads`, because exact p95 values and
SSE-aware measurements (time to first token, per-chunk lag, how a stream ended) were needed.

`npm run ci` (also `npm run bench:ci` at the repository root, which CI runs) asserts only
properties that do not depend on the machine: every response correct (PII restored, streams
complete with `[DONE]`), the shared limits within their bounds, shutdown completing every
in-flight stream with readiness reporting `shutting_down`, exit code 0 and no failed request from
readiness-aware clients, backpressure holding, the three reproductions exiting 0, and coarse
latency ceilings (p99 below 250 ms at concurrency 8, added TTFT below 100 ms) that only a broken
build would exceed.

## Machine

| Item       | Value                                                                    |
| ---------- | ------------------------------------------------------------------------ |
| CPU        | Apple M5, 10 cores (4 performance, 6 efficiency)                         |
| Memory     | 16 GiB                                                                   |
| OS         | macOS 26.7.3, `kern.ipc.somaxconn` 128                                   |
| Node.js    | 22.22.1                                                                  |
| Redis      | 8.2.0                                                                    |
| Background | Other work was running: 1-minute load average 3.1 to 5.8 during the runs |

## Method

- **Processes.** Every scenario starts real processes on 127.0.0.1: the gateway built from
  `packages/gateway` (`dist/index.js`, started as in production and logging JSON at `info` to a
  file, one access-log line per request), the fake upstream (`bench/src/fake-upstream.mjs`, an
  OpenAI-compatible server with configurable first-chunk latency, chunk count, interval and size,
  run as a Node cluster of three workers so it is never the bottleneck), and `redis-server` where
  needed. The load generator runs in the benchmark process on four worker threads with keep-alive
  connections.
- **Gateway configuration.** One `openai-compatible` provider pointing at the fake upstream,
  `maxRetries: 0`, in-memory limits with budgets far above the load (except in the rate-limit
  scenario), and `adminPort` set so `/metrics` is scraped off the main port. Tracing is off (no
  OTLP endpoint), so its cost is not included.
- **Pipeline configurations** are three tenants of the same gateway process: pipeline off;
  masking on; masking and content filter on, with four rules (two `block`, two `flag`; see
  `bench/src/lib/gateway-config.mjs`).
- **Non-streamed requests** carry a 600-character prompt with one e-mail address and one phone
  number; the upstream answers immediately, echoing the user message followed by 64 words. With
  masking on, the provider sees placeholders and the gateway restores them; every response is
  checked for the original e-mail address.
- **Latency** is measured by the client from writing the request to receiving the last byte.
  Percentiles are exact (nearest rank over every request after a 2 s warm-up, 8 s measured).
  "Added" is the gateway percentile minus the direct percentile at the same concurrency: a
  difference of percentiles, not a percentile of differences. Each cell was run three times,
  interleaved across targets so drift affects all alike; tables give the median and, where the
  three differed, the range in parentheses.
- **Saturation throughput** is closed-loop: `c` requests always in flight. The highest median
  across concurrency levels (all with zero errors) is reported as the maximum sustainable rate.
- **Streaming** runs N virtual users that each open one stream after another, so N streams are
  open at all times (starts spread over one second, 3 s warm-up, 15 s measured). The upstream
  sends 50 chunks 20 ms apart after a 50 ms first-chunk delay and stamps each chunk with its
  send time; the client derives per-chunk delivery lag from the stamp. Time to first token
  (TTFT) runs from writing the request to the first content delta.

## Gateway overhead

Non-streamed, fake upstream answering at once. Latency in milliseconds.

| concurrency | target                    | req/s               | p50                 | p95                 | p99                 | added p50 / p95 / p99 |
| ----------- | ------------------------- | ------------------- | ------------------- | ------------------- | ------------------- | --------------------- |
| 1           | direct to upstream        | 11785 (10923–12573) | 0.08                | 0.09                | 0.09 (0.09–0.16)    |                       |
| 1           | gateway, pipeline off     | 4310 (4053–4385)    | 0.21 (0.21–0.22)    | 0.24 (0.24–0.31)    | 0.69 (0.69–0.87)    | 0.13 / 0.15 / 0.6     |
| 1           | gateway, masking          | 3964 (3891–4045)    | 0.24                | 0.26 (0.26–0.27)    | 0.73 (0.73–0.74)    | 0.16 / 0.17 / 0.64    |
| 1           | gateway, masking + filter | 3742 (3740–3803)    | 0.25                | 0.27 (0.27–0.28)    | 0.75 (0.74–0.76)    | 0.17 / 0.18 / 0.66    |
| 8           | direct to upstream        | 44213 (43715–45963) | 0.17 (0.16–0.17)    | 0.26 (0.24–0.26)    | 0.32 (0.31–0.32)    |                       |
| 8           | gateway, pipeline off     | 8168 (8135–8285)    | 0.87 (0.87–0.88)    | 1.57 (1.53–1.57)    | 1.85 (1.8–2.16)     | 0.7 / 1.31 / 1.53     |
| 8           | gateway, masking          | 6582 (6579–6644)    | 1.1                 | 1.85 (1.82–1.85)    | 2.17 (2.04–2.28)    | 0.93 / 1.59 / 1.85    |
| 8           | gateway, masking + filter | 6012 (5998–6235)    | 1.19 (1.18–1.2)     | 1.96 (1.88–2.02)    | 2.49 (2.1–2.82)     | 1.02 / 1.7 / 2.17     |
| 32          | direct to upstream        | 48473 (42625–48823) | 0.65 (0.64–0.66)    | 0.77 (0.77–1.28)    | 0.86 (0.86–2.04)    |                       |
| 32          | gateway, pipeline off     | 7939 (7518–8374)    | 3.69 (3.55–3.98)    | 4.9 (4.35–5.98)     | 9.03 (6.3–9.3)      | 3.04 / 4.13 / 8.17    |
| 32          | gateway, masking          | 6452 (5786–6589)    | 4.76 (4.55–5.15)    | 5.92 (5.52–8.7)     | 8.59 (7.83–12.99)   | 4.11 / 5.15 / 7.73    |
| 32          | gateway, masking + filter | 6086 (5241–6175)    | 4.97 (4.9–5.57)     | 6.05 (5.81–9.62)    | 8.95 (8.09–16.76)   | 4.32 / 5.28 / 8.09    |
| 128         | direct to upstream        | 49828 (49632–50294) | 2.56 (2.53–2.56)    | 2.71 (2.71–2.73)    | 2.86 (2.81–2.97)    |                       |
| 128         | gateway, pipeline off     | 7768 (6255–7773)    | 16.2 (16.2–16.42)   | 19.24 (18.83–41.19) | 25.79 (25.16–72.1)  | 13.64 / 16.53 / 22.93 |
| 128         | gateway, masking          | 6289 (4836–6333)    | 20.09 (19.96–21.71) | 22.96 (22.72–51.2)  | 30.85 (30.61–86.17) | 17.53 / 20.25 / 27.99 |
| 128         | gateway, masking + filter | 5829 (5786–5895)    | 21.53 (21.38–21.56) | 24.59 (24.14–25.63) | 32.77 (31.12–33.71) | 18.97 / 21.88 / 29.91 |
| 256         | direct to upstream        | 48816 (47204–49207) | 5.22 (5.19–5.34)    | 5.47 (5.41–5.78)    | 5.68 (5.56–8.56)    |                       |
| 256         | gateway, pipeline off     | 7323 (7085–7339)    | 33.97 (33.9–34.82)  | 41.97 (41.95–45.38) | 48.39 (47.34–52.51) | 28.75 / 36.5 / 42.71  |
| 256         | gateway, masking          | 5986 (5801–6031)    | 41.7 (41.42–42.58)  | 49.38 (48.79–53.21) | 56.5 (56.33–62.05)  | 36.48 / 43.91 / 50.82 |
| 256         | gateway, masking + filter | 5618 (5475–5631)    | 44.66 (44.48–44.96) | 53.08 (52.85–56.56) | 59.36 (58.38–68.35) | 39.44 / 47.61 / 53.68 |

Interpretation:

- **One gateway process saturates at about 8 000 requests per second** with the pipeline off,
  already at concurrency 8. Beyond that, added concurrency only queues: at 128 and 256, latency
  grows in proportion to concurrency while throughput stays flat or falls slightly (Little's law,
  `latency ≈ concurrency / throughput`). The added latency at those levels is queueing inside one
  Node event loop, not per-request work. The direct path reached about 49 800 req/s, so neither the
  upstream nor the load generator limited the gateway runs.
- **Cost per request** follows from the saturation rates: about 122 µs of gateway CPU time with
  the pipeline off (1 / 8 168 s), about 30 µs more with masking (1 / 6 582 s) and about 12 µs more
  with the content filter (1 / 6 086 s). Below saturation that is what the client sees: at
  concurrency 1, +0.13 ms at p50 with the pipeline off and +0.17 ms with everything on.
- The masking cost depends on the prompt: this one is 600 characters with two PII values. The
  detectors are linear in input size, so a 100 kB prompt costs proportionally more.
- **Noise.** Most cells varied by a few per cent between repeats; a few (concurrency 32 and 128,
  marked by wide ranges) had one repeat 15 to 25 % slower, coinciding with other work on the
  machine. The medians are robust to one bad repeat; the ranges show the spread.

## Streaming

N streams open at all times, each 50 chunks 20 ms apart. "Chunk lag" is the time from the
upstream writing a chunk to the client receiving it. Its absolute values include the offset
between the two processes' clocks (the direct path shows about −4 ms, which is that offset), so
only the "added" columns, which cancel it, are meaningful.

| streams | target                    | completed | failed | TTFT p50 / p99 ms | added TTFT p50 / p99 | added chunk lag p50 / p99 |
| ------- | ------------------------- | --------- | ------ | ----------------- | -------------------- | ------------------------- |
| 100     | direct to upstream        | 1415      | 0      | 50.87 / 52.03     |                      |                           |
| 100     | gateway, pipeline off     | 1415      | 0      | 52.26 / 54.86     | 1.39 / 2.83          | 0.53 / 2.42               |
| 100     | gateway, masking          | 1416      | 0      | 52.31 / 55.75     | 1.44 / 3.72          | 0.59 / 2.59               |
| 100     | gateway, masking + filter | 1416      | 0      | 72.45 / 75.38     | 21.58 / 23.35        | 41.56 / 43.87             |
| 500     | direct to upstream        | 7134      | 0      | 50.73 / 52.04     |                      |                           |
| 500     | gateway, pipeline off     | 7141      | 0      | 52.97 / 68.36     | 2.24 / 16.32         | 1.04 / 5.92               |
| 500     | gateway, masking          | 7135      | 0      | 53.72 / 61.62     | 2.99 / 9.58          | 1.36 / 5.45               |
| 500     | gateway, masking + filter | 7134      | 0      | 76.74 / 92.88     | 26.01 / 40.84        | 43.29 / 50.61             |
| 1000    | direct to upstream        | 14225     | 0      | 50.85 / 52.85     |                      |                           |
| 1000    | gateway, pipeline off     | 12710     | 0      | 154.49 / 202.99   | 103.64 / 150.14      | 21.2 / 66.09              |
| 1000    | gateway, masking          | 12344     | 0      | 153.09 / 211      | 102.24 / 158.15      | 22.36 / 72.3              |
| 1000    | gateway, masking + filter | 12023     | 0      | 199.57 / 265.65   | 148.72 / 212.8       | 63.92 / 119.99            |

Gateway state after each run (from its own `/metrics` and `ps`):

| streams | target                    | RSS MiB | heap used MiB | event-loop lag p99 ms |
| ------- | ------------------------- | ------- | ------------- | --------------------- |
| 100     | gateway, pipeline off     | 138     | 44            | 11.5                  |
| 500     | gateway, pipeline off     | 345     | 88            | 12.6                  |
| 500     | gateway, masking + filter | 382     | 114           | 17.3                  |
| 1000    | gateway, pipeline off     | 511     | 226           | 43.1                  |
| 1000    | gateway, masking + filter | 543     | 270           | 60.2                  |

Content filter with token-sized chunks (4 characters, 20 ms apart, 100 streams):

| target                    | TTFT p50 / p99 ms | added TTFT p50 ms |
| ------------------------- | ----------------- | ----------------- |
| direct to upstream        | 50.81 / 52.29     |                   |
| gateway, pipeline off     | 52.05 / 54.98     | 1.24              |
| gateway, masking + filter | 216.32 / 220.6    | 165.51            |

Interpretation:

- **Up to 500 streams** the gateway adds 1 to 3 ms to time to first token at the median and about
  1 ms per chunk. Masking without a placeholder in the output passes the stream through.
- **At 1 000 streams one process saturates.** That is about 50 000 chunks per second to parse,
  re-serialise and write; the event-loop lag rose to 43 to 60 ms, TTFT rose by about 100 ms and
  the virtual users completed 11 to 15 % fewer streams in the same time. No stream failed.
- **The content filter's hold-back is the largest streaming cost, by design**
  ([ADR 0007](adr/0007-content-filter-ordering-and-window.md)): text is released only once 32
  newer characters have arrived. Its cost in time is the time the model needs to produce 32
  characters: 1 to 2 chunk intervals with this upstream's 27-character chunks (+22 ms TTFT,
  +42 ms per chunk), and 8 intervals with 4-character, token-sized chunks (+165 ms TTFT). A model
  producing 50 tokens per second of about 4 characters each would see the same order of delay.
- This run measured the hold-back from the client side. The gateway's own
  `gateway_chat_time_to_first_token_seconds` then recorded only the arrival of the first upstream
  chunk and missed it; it now has `stage="client"` (first content leaving for the client, hold-back
  included) next to `stage="upstream"` ([ADR 0017](adr/0017-client-side-ttft-and-zeroed-series.md)).

### Memory over a sustained run

300 streams open at all times for 5 minutes with masking and the content filter on: 84 858
streams, all completed with the expected content; TTFT p50 73.5 ms, p99 93.5 ms. Samples every
5 s, the first 20 % discarded as warm-up:

| series             | first quarter mean MiB | last quarter mean MiB | min–max MiB | linear slope MiB/min |
| ------------------ | ---------------------- | --------------------- | ----------- | -------------------- |
| RSS                | 194.9                  | 237.1                 | 169.9–288.7 | +15.9                |
| V8 heap used       | 78.3                   | 91.7                  | 55.8–192.3  | +4.9                 |
| external (buffers) | 4.2                    | 4.3                   | 4.0–4.9     | +0.05                |

The heap saw-tooths with garbage collection, so the minimum per 30-second window is the better
estimate of the live set: 57.2, 58.4, 83.5, 63.5, 66.0, 73.3, 68.2, 55.8 MiB (slope
+0.26 MiB/min, last window the lowest). That shows no leak in the live heap. RSS is noisier: it
follows the heap's growth and shrinkage with a delay, ranged from 170 to 289 MiB, and its
regression slope is positive over this window; five minutes are not enough to rule out a slow
RSS growth, only a leak proportional to traffic.

## Rate limiter and quota

Latency cost of the Redis store (Redis 8.2 on the same machine), pipeline off, three interleaved
repeats:

| concurrency | store  | req/s | p50 ms (range)   | p95 ms | p99 ms | added by Redis p50 / p95 / p99 ms |
| ----------- | ------ | ----- | ---------------- | ------ | ------ | --------------------------------- |
| 1           | memory | 4360  | 0.21 (0.21–0.21) | 0.24   | 0.69   |                                   |
| 1           | redis  | 2315  | 0.41 (0.41–0.42) | 0.45   | 0.9    | 0.2 / 0.21 / 0.21                 |
| 32          | memory | 8177  | 3.63 (3.61–3.67) | 4.88   | 7.84   |                                   |
| 32          | redis  | 4820  | 5.78 (5.48–6.78) | 7.77   | 11.29  | 2.15 / 2.89 / 3.45                |

- Each chat request makes up to three Redis script calls (token bucket, quota reservation,
  settlement). Over loopback that adds 0.2 ms at concurrency 1. At saturation the client work
  (ioredis encoding and parsing on the gateway's single thread) cuts throughput by about 41 %,
  from 8 177 to 4 820 req/s. On a real network, add the round-trip time per call.
- During these runs the Redis gateway counted 12 failed limiter operations in
  `gateway_limits_store_errors_total` (out of hundreds of thousands); with the default
  `fail-open` policy those requests were admitted unchecked. The run did not record which
  operation failed or why; a likely cause is the 100 ms `commandTimeoutMs` being exceeded while
  the saturated event loop was busy, but that was not verified.

Correctness with two gateway processes sharing one tenant (120 requests per minute), each driven
with 16 concurrent clients for 6 seconds. The bucket starts full and refills at 2 per second, so
at most `120 + 120 × span / 60` requests may be admitted in total; the span is measured on the
client from the first request sent to the last response received, which contains the span Redis
saw.

| store  | span s | maximum allowed | admitted (A + B) | rejected (A + B)  |
| ------ | ------ | --------------- | ---------------- | ----------------- |
| redis  | 6.08   | 132             | 58 + 73 = 131    | 67 916 + 68 115   |
| memory | 6.07   | 132             | 131 + 131 = 262  | 105 498 + 106 723 |

With Redis the two processes together stayed within the budget while serving more than 136 000
rejected requests; with the in-memory store each process admitted the full budget, as
documented.

Quota with reservation ([ADR 0008](adr/0008-quota-reservation-and-settlement.md)): two processes,
one tenant with 50 000 tokens per day, 32 concurrent clients each, every request with
`max_tokens: 256` so its reservation is an upper bound. Each request used exactly 253 tokens.
198 requests were admitted and 64 570 refused; the Redis counter ended at 50 094, an overshoot of
94 tokens, below one request (253), and equal to 198 × 253, the sum of the admitted requests'
usage.

## Zero-drop shutdown

Re-run on 4 December 2026 at commit `0d4e6c6`, after the two-step shutdown
([ADR 0015](adr/0015-two-step-shutdown.md)); the first run's results are summarised at the end of
this section.

The gateway runs as a real process; 300 streams of 3 seconds are started (spread over 0.5 s), and
SIGTERM is sent 1.5 s in, while every stream is mid-way. A readiness probe on a fresh connection
runs every 20 ms. Two kinds of steady request traffic run in closed loops:

- **Routed** clients (8 keep-alive, 4 new-connection-per-request) behave like a load balancer:
  they stop sending new requests once the probe has seen anything but `200`.
- **Unrouted** clients (2 keep-alive, 1 new-connection) ignore readiness and keep sending until the
  process has exited, like traffic that bypasses the load balancer.

| variant                                   | delay ms | grace ms | streams done | last stream ended after SIGTERM ms | exit code | exit after SIGTERM ms | routed failed | unrouted resets |
| ----------------------------------------- | -------- | -------- | ------------ | ---------------------------------- | --------- | --------------------- | ------------- | --------------- |
| probes on admin port                      | 1 000    | 15 000   | 300 / 300    | 2 056                              | 0         | 2 086                 | 0             | 2               |
| probes on main port                       | 1 000    | 15 000   | 300 / 300    | 2 047                              | 0         | 2 077                 | 0             | 2               |
| default grace and keep-alive, 8 s streams | 1 000    | 10 000   | 50 / 50      | 6 998                              | 0         | 7 024                 | 0             | 2               |
| grace shorter than streams (6 s streams)  | 1 000    | 2 000    | 0 / 50       | (cut at 3 019)                     | 1         | 3 017                 | 0             | 2               |

Keep-alive timeout 5 s in every variant (the default).

What holds:

- **Every in-flight stream completed with `[DONE]`** whenever the grace period covered it (650 of
  650 across the three graceful variants), and every routed request in flight at SIGTERM
  completed with `200`.
- **The process exits as soon as the drain is over:** 30 ms after the last stream ended in the
  first variant, 26 ms in the third. With the default 5 s keep-alive timeout, the first run
  needed 5.9 s more, and the third variant exited 1 at 10.0 s.
- **No request from a routed client failed.** The probe saw `503` 4 to 19 ms after SIGTERM; the 15
  to 99 requests sent after SIGTERM before the clients stopped were all answered with `200`.
- **Readiness**: `200 ready` until SIGTERM, then `503 {"status":"shutting_down"}` from the first
  probe after it. On the main port this lasts for the 1 s delay, then the port refuses
  connections; on the admin port it lasts until the drain has finished.
- **Unrouted traffic** was served normally for the whole delay (4 354 to 5 429 `200` responses
  after SIGTERM per variant), then refused (`ECONNREFUSED`) once the listener closed. In each variant 2 requests
  were reset, all sent within 2 ms of the listener closing (1 000.8 to 1 001.8 ms after SIGTERM),
  and at most one request that arrived on an open connection got `503 shutting_down`. A client
  that ignores readiness and keeps connecting to a closing port can always see this; the delay
  exists so that a load balancer has stopped first.
- **Streams longer than the grace period are cut** with a connection reset and no SSE error event
  (50 of 50 in the last variant); the process logs
  `grace period elapsed; exiting with requests in flight` with `inFlight: 50` and exits 1. This
  is the purpose of the grace period.

Reproductions (`bench/src/repro/`), before and after the fix:

| script                     | measures                                                                       | before                                                                | after                                   |
| -------------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------- | --------------------------------------- |
| `repro:shutdown-reset`     | 3 trials; 16 keep-alive + 4 new-connection clients stopping on readiness `503` | 519, 463 and 559 failed requests (18 to 19 resets each, rest refused) | 0, 0, 0 (227 to 317 sent after SIGTERM) |
| `repro:shutdown-keepalive` | a 6 s stream from a keep-alive client in flight at SIGTERM, default settings   | stream complete, exit 1 at 10.0 s                                     | stream complete, exit 0 11 ms after it  |

The "before" column of `repro:shutdown-reset` was measured with the current script against the
gateway built from the commit before the fix (`4380bf0`).

The first run (commit `148021b`), for comparison: in-flight streams completed as now, but
SIGTERM flipped readiness and closed the listener in the same instant. 4 to 9 requests per
shutdown failed with `ECONNRESET`, sent between 2.3 ms before and 1.4 ms after the signal; a
request on an open keep-alive connection got Fastify's bare `503` without `x-request-id`; the
main-port probe was refused from SIGTERM on; and the drain waited for idle keep-alive
connections until `keepAliveTimeoutMs`, so with default settings 8-second streams completed at
7.0 s but the process exited 1 at 10.0 s.

This measures one process with a probing client standing in for the load balancer. The same
sequence under Kubernetes (preStop, endpoint removal, the termination grace period) is exercised
by the [kind end-to-end test](../deploy/README.md#kubernetes) (`deploy/k8s/e2e/e2e.sh`, CI job
`k8s-e2e`): a `kubectl rollout restart` of both pods under non-streaming and SSE load must
complete without a single failed request or a stream that did not end with `[DONE]`. It is a
pass/fail check on a single-node cluster, not a measurement.

## Backpressure

Re-run on 4 December 2026 at commit `0d4e6c6`. 20 slow readers, each reading one socket buffer
every 100 ms, against an upstream that sends 100 MiB per stream as fast as its socket accepts;
masking and filter on; 60 seconds. Gateway heap before the readers started: 29 MiB.

| t s  | gateway RSS MiB | heap used MiB | client read MiB | upstream wrote MiB | unread gap MiB |
| ---- | --------------- | ------------- | --------------- | ------------------ | -------------- |
| 10.1 | 243             | 40            | 122             | 176                | 55             |
| 20.1 | 164             | 30            | 247             | 300                | 53             |
| 30.1 | 166             | 30            | 370             | 424                | 54             |
| 40.2 | 170             | 31            | 494             | 550                | 56             |
| 50.2 | 167             | 43            | 619             | 670                | 51             |
| 60.3 | 146             | 41            | 744             | 797                | 53             |

- **Backpressure works.** The gap between what the upstream wrote and what the clients read stayed
  at 49 to 56 MiB (about 2.7 MiB per stream: the socket and stream buffers along the path) while
  744 MiB were delivered; the upstream was held back to the readers' pace. When the readers
  disconnected, all 20 upstream requests were aborted and `gateway_chat_active_streams` returned
  to 0. A single fast reader received a whole 100 MiB stream in 0.88 s (117 MiB/s) through the
  full pipeline.
- **Memory per stream is bounded.** The heap ranged from 29 to 61 MiB over the run, sampled every
  2 s, without a trend (0.04 MiB of peak heap above the baseline per MiB delivered); RSS peaked at
  243 MiB in the first 10 s and settled between 146 and 170 MiB.
- **Before the fix** (first run, commit `148021b`), the heap grew by 1.03 MiB per MiB delivered, to
  797 MiB, although only about 55 MiB were in flight: both provider adapters appended every
  delta to a string, used only to estimate usage if the provider sends none, so each open stream
  kept its entire output. They now keep a running token count (`TokenCounter`) that equals the
  estimate of the concatenated text, proven by a property test over arbitrary splits.
  Reproduction, `npm run repro:stream-memory` (one 100 MiB stream through the adapter, live heap
  after forced collections): before, from 10 to 101 MiB; after, from 10 to 11 MiB, the same as
  the adapter's SSE reader alone.

## Limitations of loopback benchmarking

- **No network.** No latency, bandwidth limits, packet loss or TLS. In production the proxy in
  front terminates TLS and the gateway calls providers over HTTPS; neither cost is measured.
  Redis round trips are loopback round trips.
- **One machine for everything.** Load generator, gateway, fake upstream and Redis share 10 cores
  (4 performance, 6 efficiency); macOS offers no CPU pinning, so the gateway may run on an
  efficiency core part of the time. Other work was running (load average 3 to 6), which is the
  likely source of the occasional slow repeat.
- **A trivially fast upstream.** Real providers take hundreds of milliseconds to seconds. At the
  same request rate, real traffic therefore holds far more requests and streams open at once
  (Little's law), and the gateway's added milliseconds are a much smaller share of what clients
  experience. The saturation rates are an upper bound on what one process can route, not a
  capacity figure. Against a real local model (Ollama, about 9 ms per token), the gateway added
  0 to 5 ms to the time to first token with the pipeline off and 31 to 51 ms with masking and the
  content filter on, the hold-back's 32 characters being about 6 tokens
  ([live testing](live-testing.md)).
- **One process.** The gateway runs one Node event loop per process and scales by replicas; the
  numbers are per process.
- **Tracing off.** OTLP export and span creation were not enabled in these runs.
- **Clock offset.** Per-chunk lag compares timestamps from two processes; only the
  gateway-minus-direct differences are meaningful.
- **Run-to-run noise.** Overhead cells were repeated three times and ranges are shown; streaming,
  soak, rate-limit, shutdown and backpressure runs were done once (plus earlier development runs that showed the
  same pattern), so treat their latency figures as indicative, and their correctness results
  (counts, bounds, exit codes) as exact for that run.
