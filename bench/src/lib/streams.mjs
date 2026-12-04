// Runs N concurrent, continuously recycled SSE streams across worker threads and merges results.
import { Worker } from 'node:worker_threads';
import { summarize } from './stats.mjs';

const WORKER = new URL('./stream-worker.mjs', import.meta.url);

export async function runStreams({
  url,
  headers = {},
  body,
  streams,
  durationMs,
  warmupMs = 2_000,
  rampMs = 1_000,
  threads = 4,
  expectContent,
}) {
  const perThread = Array.from(
    { length: threads },
    (_, i) => Math.floor(streams / threads) + (i < streams % threads ? 1 : 0),
  ).filter((n) => n > 0);
  const results = await Promise.all(
    perThread.map(
      (n) =>
        new Promise((resolve, reject) => {
          const worker = new Worker(WORKER, {
            workerData: {
              url,
              headers,
              body,
              streams: n,
              durationMs,
              warmupMs,
              rampMs,
              expectContent,
            },
          });
          worker.once('message', resolve);
          worker.once('error', reject);
        }),
    ),
  );
  const ttft = [];
  const lags = [];
  const outcomes = {};
  const byError = {};
  let requestIdsMissing = 0;
  for (const r of results) {
    ttft.push(...r.ttft);
    for (const lag of r.lags) lags.push(lag);
    for (const [k, v] of Object.entries(r.outcomes)) outcomes[k] = (outcomes[k] ?? 0) + v;
    for (const [k, v] of Object.entries(r.byError)) byError[k] = (byError[k] ?? 0) + v;
    requestIdsMissing += r.requestIdsMissing;
  }
  return {
    streams,
    durationMs,
    outcomes,
    byError,
    requestIdsMissing,
    ttftMs: summarize(ttft),
    chunkLagMs: summarize(lags),
  };
}
