// Load generator for the rolling-update test (deploy/k8s/e2e/e2e.sh); also usable against the
// compose stack. Dependency-free: runs on the gateway image's own Node.js runtime, mounted from a
// ConfigMap, so it reaches the gateway through the Service exactly like an in-cluster client.
//
//   BASE_URL=http://genai-gateway node loadgen.mjs     # runs until SIGTERM, then prints SUMMARY
//
// Two kinds of traffic, both over keep-alive connections (Node's fetch pools them), which is the
// demanding case for a rollout: endpoint removal does not move established connections.
//   - non-streaming completions, open loop at RPS requests per second
//   - STREAMS concurrent SSE completions, each STREAM_WORDS words long; a finished stream is
//     replaced at once, so streams are always in flight when a pod starts terminating
//
// A request counts as ok only if it returns 200 with a chat.completion body; a stream only if it
// returns 200 as text/event-stream and its last event is `data: [DONE]` (a mid-stream failure
// ends with an error event and no [DONE]). Everything else, including 429 and 503 and connection
// errors, is a failure with its details recorded.
//
// On SIGTERM or SIGINT it stops starting new work, waits for everything in flight, prints one
// line `SUMMARY {json}` and exits 0; the caller decides what counts as a pass. MAX_SECONDS bounds
// the run if no signal comes.

const env = (name, fallback) => process.env[name] ?? fallback;
const BASE_URL = env('BASE_URL', 'http://localhost:8080');
const API_KEY = env('API_KEY', 'gk_demo_local_development_only');
const MODEL = env('MODEL', 'default');
const RPS = Number(env('RPS', '10'));
const STREAMS = Number(env('STREAMS', '10'));
const STREAM_WORDS = Number(env('STREAM_WORDS', '200'));
const MAX_SECONDS = Number(env('MAX_SECONDS', '600'));
const REQUEST_TIMEOUT_MS = Number(env('REQUEST_TIMEOUT_MS', '60000'));
const REPORT_EVERY_MS = Number(env('REPORT_EVERY_S', '5')) * 1000;

const url = `${BASE_URL}/v1/chat/completions`;
const headers = { authorization: `Bearer ${API_KEY}`, 'content-type': 'application/json' };
const started = Date.now();
const since = () => Date.now() - started;

const stats = {
  requests: { sent: 0, ok: 0, failed: 0 },
  streams: { started: 0, completed: 0, failed: 0 },
};
const failures = [];
const inFlight = new Set();
let stopping = false;

function recordFailure(kind, startedAt, detail) {
  stats[kind === 'request' ? 'requests' : 'streams'].failed++;
  if (failures.length < 100)
    failures.push({ kind, startedAtMs: startedAt, atMs: since(), ...detail });
}

function describeError(error) {
  const cause = error?.cause;
  return {
    error: error?.name === 'TimeoutError' ? 'timeout' : String(error?.message ?? error),
    cause: cause ? String(cause.code ?? cause.message ?? cause) : undefined,
  };
}

function track(promise) {
  inFlight.add(promise);
  promise.finally(() => inFlight.delete(promise));
}

async function oneRequest() {
  stats.requests.sent++;
  const startedAt = since();
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: 'user', content: `load ${startedAt}` }],
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await res.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    if (res.status === 200 && body?.object === 'chat.completion') {
      stats.requests.ok++;
    } else {
      recordFailure('request', startedAt, {
        status: res.status,
        code: body?.error?.code,
        body: text.slice(0, 200),
      });
    }
  } catch (error) {
    recordFailure('request', startedAt, describeError(error));
  }
}

const words = (n) => Array.from({ length: n }, (_, i) => `w${i}`).join(' ');

async function oneStream(length) {
  stats.streams.started++;
  const startedAt = since();
  let events = 0;
  let last = '';
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: MODEL,
        stream: true,
        messages: [{ role: 'user', content: words(length) }],
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.status !== 200 || !res.headers.get('content-type')?.startsWith('text/event-stream')) {
      const text = await res.text();
      recordFailure('stream', startedAt, { status: res.status, body: text.slice(0, 200) });
      return;
    }
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let index;
      while ((index = buffer.indexOf('\n\n')) >= 0) {
        const event = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const data = event.split('\n').find((line) => line.startsWith('data: '));
        if (data !== undefined) {
          events++;
          last = data;
        }
      }
    }
    if (last === 'data: [DONE]') {
      stats.streams.completed++;
    } else {
      recordFailure('stream', startedAt, { status: 200, events, last: last.slice(0, 200) });
    }
  } catch (error) {
    recordFailure('stream', startedAt, { events, ...describeError(error) });
  }
}

// Each stream slot runs streams back to back; lengths vary so that their ends are spread out.
async function streamSlot(slot) {
  await new Promise((resolve) =>
    setTimeout(resolve, (slot * 1000 * STREAM_WORDS * 0.03) / STREAMS),
  );
  let round = 0;
  while (!stopping) {
    const length = Math.round(STREAM_WORDS * (0.5 + ((slot + round++) % 4) / 4));
    const run = oneStream(length);
    track(run);
    await run;
  }
}

const ticker =
  RPS > 0
    ? setInterval(() => {
        if (!stopping) track(oneRequest());
      }, 1000 / RPS)
    : undefined;
for (let slot = 0; slot < STREAMS; slot++) void streamSlot(slot);

const progress = setInterval(() => {
  console.log(
    `t=${Math.round(since() / 1000)}s requests ${JSON.stringify(stats.requests)} streams ${JSON.stringify(stats.streams)} inFlight=${inFlight.size}`,
  );
}, REPORT_EVERY_MS);

async function stop(reason) {
  if (stopping) return;
  stopping = true;
  clearInterval(ticker);
  console.log(`stopping (${reason}): waiting for ${inFlight.size} in flight`);
  while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
  clearInterval(progress);
  console.log(
    `SUMMARY ${JSON.stringify({ durationMs: since(), config: { RPS, STREAMS, STREAM_WORDS, MODEL }, ...stats, failures })}`,
  );
  process.exit(0);
}

process.on('SIGTERM', () => void stop('SIGTERM'));
process.on('SIGINT', () => void stop('SIGINT'));
setTimeout(() => void stop('MAX_SECONDS'), MAX_SECONDS * 1000).unref();
console.log(`loadgen: ${url} RPS=${RPS} STREAMS=${STREAMS} STREAM_WORDS=${STREAM_WORDS}`);
