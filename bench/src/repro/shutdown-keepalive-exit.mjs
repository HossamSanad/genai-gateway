// Reproduction: with the default server settings (keepAliveTimeoutMs 5000, shutdownGraceMs
// 10000), a 6-second stream from a keep-alive client that is in flight at SIGTERM must complete
// with [DONE], and the process must then exit 0 promptly. Exits 1 if it exits 1 instead.
//
// The defect: Node's server.close() closes the connections that are idle at that moment, but a
// keep-alive connection that becomes idle later (here: the stream's own connection, once the
// stream has finished) stayed open until keepAliveTimeoutMs. app.close() waited for it, so a
// drain took "longest in-flight request + keepAliveTimeoutMs", the grace timer fired first, and
// the process exited 1 logging "grace period elapsed; exiting with requests in flight" although
// nothing was in flight. The gateway now closes such a connection as soon as its response has
// been sent during the drain.
//
// The control run is identical except that the client sends `Connection: close`.
//
//   node src/repro/shutdown-keepalive-exit.mjs        (needs `npm run build` at the root)
import { readFileSync } from 'node:fs';
import { Agent } from 'node:http';
import { apiKey, freePort, scrape, sleep, startGateway } from '../lib/processes.mjs';
import { openStream } from '../lib/sse-client.mjs';

async function run({ keepAlive }) {
  const port = await freePort();
  const adminPort = await freePort();
  const { key, hash } = apiKey('repro');
  // Defaults for every server setting except the ports: keepAliveTimeoutMs 5000,
  // shutdownGraceMs 10000.
  const config = {
    server: { host: '127.0.0.1', port, adminPort },
    providers: [{ id: 'mock', type: 'mock', chunkDelayMs: 100 }],
    models: [{ alias: 'default', targets: [{ provider: 'mock', model: 'mock-1' }] }],
    tenants: [
      {
        id: 'repro',
        name: 'repro',
        apiKeyHashes: [hash],
        allowedModels: ['default'],
        rateLimit: { requestsPerMinute: 1000 },
        quota: { tokensPerDay: 1000000 },
      },
    ],
  };
  const gateway = await startGateway({
    yaml: JSON.stringify(config),
    port,
    adminPort,
    name: 'repro',
  });
  const agent = keepAlive ? new Agent({ keepAlive: true }) : false;
  // About 60 word-sized chunks, 100 ms apart: a 6-second stream.
  const words = Array.from({ length: 50 }, (_, i) => `word${i}`).join(' ');
  const t0 = performance.now();
  const stream = openStream({
    url: `${gateway.url}/v1/chat/completions`,
    headers: { authorization: `Bearer ${key}` },
    body: { model: 'default', stream: true, messages: [{ role: 'user', content: words }] },
    agent,
  });
  await sleep(500);
  const sigtermAt = performance.now();
  gateway.signal('SIGTERM');
  const exitedAtPromise = gateway.exited.then(() => performance.now());
  const result = await stream;
  const streamEnded = performance.now();
  await sleep(1000);
  // The admin listener is still up while the main one drains (unless the drain has finished).
  let inFlight;
  try {
    const metrics = await scrape(gateway.adminUrl);
    inFlight = {
      httpRequestsInFlight: metrics.gateway_http_requests_in_flight,
      activeStreams: metrics.gateway_chat_active_streams,
    };
  } catch {
    inFlight = 'admin listener already closed';
  }
  const exit = await gateway.exited;
  const exitedAt = await exitedAtPromise;
  if (agent) agent.destroy();
  const warnings = readFileSync(gateway.logPath, 'utf8')
    .split('\n')
    .filter((l) => l.includes('"level":"warn"') || l.includes('shutdown complete'))
    .map((l) => JSON.parse(l).msg);
  return {
    client: keepAlive ? 'keep-alive' : 'Connection: close',
    streamCompletedWithDone: result.done && !result.transportError,
    streamEndedAfterSigtermMs: Math.round(streamEnded - sigtermAt),
    metricsOneSecondAfterStreamEnded: inFlight,
    exitCode: exit.code,
    exitedAfterSigtermMs: Math.round(exitedAt - sigtermAt),
    streamDurationMs: Math.round(streamEnded - t0),
    shutdownLog: warnings,
  };
}

const withKeepAlive = await run({ keepAlive: true });
const control = await run({ keepAlive: false });
process.stdout.write(`${JSON.stringify({ withKeepAlive, control }, null, 2)}\n`);
// Correct: both streams complete, both processes exit 0, and within a second of the stream's end.
const correct = (r) =>
  r.streamCompletedWithDone &&
  r.exitCode === 0 &&
  r.exitedAfterSigtermMs - r.streamEndedAfterSigtermMs < 1_000;
const reproduced = !correct(withKeepAlive) || !correct(control);
process.stdout.write(
  reproduced
    ? 'REPRODUCED: the drain did not end cleanly (exit code 1 or exit long after the stream).\n'
    : 'not reproduced: both drains ended with exit 0 as soon as the stream had finished\n',
);
process.exit(reproduced ? 1 : 0);
