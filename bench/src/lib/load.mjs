// Closed-loop HTTP load: `concurrency` requests in flight at all times, spread over worker threads
// so the load generator is not the first thing to saturate.
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { round, summarize } from './stats.mjs';

const WORKER = new URL('./load-worker.mjs', import.meta.url);

/**
 * Runs the load and reports throughput and latency over the measurement window, i.e. requests
 * that started after `warmupMs`.
 */
export async function runLoad({
  url,
  headers = {},
  body,
  concurrency,
  durationMs,
  warmupMs = 0,
  expect,
  keepAlive = true,
  threads = Math.min(concurrency, Math.max(1, Math.min(4, availableParallelism() - 4))),
}) {
  const perThread = Array.from(
    { length: threads },
    (_, i) => Math.floor(concurrency / threads) + (i < concurrency % threads ? 1 : 0),
  ).filter((c) => c > 0);
  const results = await Promise.all(
    perThread.map(
      (c) =>
        new Promise((resolve, reject) => {
          const worker = new Worker(WORKER, {
            workerData: {
              url,
              headers,
              body: JSON.stringify(body),
              concurrency: c,
              durationMs: durationMs + warmupMs,
              expect,
              keepAlive,
            },
          });
          worker.once('message', resolve);
          worker.once('error', reject);
        }),
    ),
  );
  const latencies = [];
  const statuses = {};
  const errors = {};
  let mismatches = 0;
  let total = 0;
  for (const r of results) {
    total += r.latencies.length;
    for (let i = 0; i < r.latencies.length; i++) {
      if (r.starts[i] >= warmupMs) latencies.push(r.latencies[i]);
    }
    for (const [k, v] of Object.entries(r.statuses)) statuses[k] = (statuses[k] ?? 0) + v;
    for (const [k, v] of Object.entries(r.errors)) errors[k] = (errors[k] ?? 0) + v;
    mismatches += r.mismatches;
  }
  return {
    concurrency,
    threads: perThread.length,
    durationMs,
    requests: latencies.length,
    totalIncludingWarmup: total,
    rps: round(latencies.length / (durationMs / 1000), 0),
    latencyMs: summarize(latencies),
    statuses,
    errors,
    mismatches,
  };
}
