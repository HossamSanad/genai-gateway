// Reproduction: with the default server settings (keepAliveTimeoutMs 5000, shutdownGraceMs
// 10000), a 6-second stream that is in flight at SIGTERM completes with [DONE], but the process
// then exits with code 1 and logs "grace period elapsed; exiting with requests in flight",
// although no request is in flight any more.
//
// Cause: Node's server.close() closes the connections that are idle at that moment, but a
// keep-alive connection that becomes idle later (here: the stream's own connection, once the
// stream has finished) stays open until keepAliveTimeoutMs. app.close() waits for it, so a drain
// takes "longest in-flight request + keepAliveTimeoutMs", and the grace timer, which covers the
// whole drain, fires first.
//
// The control run is identical except that the client sends `Connection: close`: the process
// exits with code 0 as soon as the stream has finished.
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
  // The admin listener is still up while the main one drains. The scrape itself counts as one
  // request in flight.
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
const reproduced =
  withKeepAlive.streamCompletedWithDone && withKeepAlive.exitCode === 1 && control.exitCode === 0;
process.stdout.write(
  reproduced
    ? 'REPRODUCED: the drain finished, but the process exited 1 via the grace timer.\n'
    : 'not reproduced\n',
);
process.exit(reproduced ? 1 : 0);
