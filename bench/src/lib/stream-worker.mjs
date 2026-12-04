// One stream-load thread: `streams` virtual users, each opening one SSE stream after another
// until the deadline. Start times are spread over `rampMs` so a thousand connections do not hit
// the listen backlog in the same millisecond.
import { Agent } from 'node:http';
import { parentPort, workerData } from 'node:worker_threads';
import { openStream } from './sse-client.mjs';

const { url, headers, body, streams, durationMs, warmupMs, rampMs, expectContent } = workerData;
const agent = new Agent({ keepAlive: true, maxSockets: Infinity });
const t0 = performance.now();
const deadline = t0 + rampMs + warmupMs + durationMs;
const origin = performance.timeOrigin;

const ttft = [];
const lags = [];
const outcomes = { total: 0, done: 0, errorEvent: 0, transportError: 0, other: 0, badContent: 0 };
const byError = {};
let requestIdsMissing = 0;

async function user(index) {
  await new Promise((r) => setTimeout(r, (rampMs * index) / streams));
  while (performance.now() < deadline) {
    const r = await openStream({ url, headers, body, agent });
    // Only streams that started after ramp-up and warm-up count.
    const startedAt = r.start - origin - t0;
    if (startedAt < rampMs + warmupMs) continue;
    outcomes.total += 1;
    if (r.transportError) {
      outcomes.transportError += 1;
      byError[r.transportError] = (byError[r.transportError] ?? 0) + 1;
      continue;
    }
    if (r.errorEvent) {
      outcomes.errorEvent += 1;
      byError[`event:${r.errorEvent}`] = (byError[`event:${r.errorEvent}`] ?? 0) + 1;
      continue;
    }
    if (!r.done) {
      outcomes.other += 1;
      continue;
    }
    outcomes.done += 1;
    if (expectContent && !r.content.includes(expectContent)) outcomes.badContent += 1;
    if (headers.authorization && !r.requestId) requestIdsMissing += 1;
    if (r.firstContentAt !== undefined) ttft.push(r.firstContentAt - r.start);
    for (const lag of r.chunkLagsMs) lags.push(lag);
  }
}

await Promise.all(Array.from({ length: streams }, (_, i) => user(i)));
agent.destroy();
parentPort.postMessage({
  ttft: Float64Array.from(ttft),
  lags: Float64Array.from(lags),
  outcomes,
  byError,
  requestIdsMissing,
});
