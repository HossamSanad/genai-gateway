// One load-generator thread: `concurrency` closed loops of POST requests over keep-alive
// connections. Records the start offset, latency and outcome of every request.
import { Agent, request } from 'node:http';
import { parentPort, workerData } from 'node:worker_threads';

const { url, headers, body, concurrency, durationMs, expect, keepAlive } = workerData;
const target = new URL(url);
const payload = Buffer.from(body);
const agent = new Agent({ keepAlive, maxSockets: concurrency });

const starts = [];
const latencies = [];
const statuses = {};
const errors = {};
let mismatches = 0;
const t0 = performance.now();
const end = t0 + durationMs;

function once() {
  return new Promise((resolve) => {
    const start = performance.now();
    const req = request(
      {
        host: target.hostname,
        port: target.port,
        path: target.pathname,
        method: 'POST',
        agent,
        headers: {
          ...headers,
          'content-type': 'application/json',
          'content-length': payload.length,
        },
      },
      (res) => {
        const parts = [];
        res.on('data', (part) => parts.push(part));
        res.on('end', () => {
          const latency = performance.now() - start;
          starts.push(start - t0);
          latencies.push(latency);
          statuses[res.statusCode] = (statuses[res.statusCode] ?? 0) + 1;
          if (expect && res.statusCode === 200) {
            const text = Buffer.concat(parts).toString('utf8');
            if (!text.includes(expect)) mismatches += 1;
          }
          resolve();
        });
        res.on('error', (error) => {
          errors[error.code ?? error.message] = (errors[error.code ?? error.message] ?? 0) + 1;
          resolve();
        });
      },
    );
    req.on('error', (error) => {
      errors[error.code ?? error.message] = (errors[error.code ?? error.message] ?? 0) + 1;
      resolve();
    });
    req.end(payload);
  });
}

async function loop() {
  while (performance.now() < end) await once();
}

await Promise.all(Array.from({ length: concurrency }, loop));
agent.destroy();
parentPort.postMessage({
  starts: Float64Array.from(starts),
  latencies: Float64Array.from(latencies),
  statuses,
  errors,
  mismatches,
});
