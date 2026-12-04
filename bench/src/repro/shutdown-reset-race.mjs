// Reproduction: requests that a load balancer sends in the moment around SIGTERM, before it has
// seen the readiness change, must still be served. They used to be reset (ECONNRESET / "socket
// hang up") or refused (ECONNREFUSED).
//
// The clients here behave like a load balancer: a health checker polls /readyz on the admin port
// every 50 ms, and the clients stop sending new requests once it has seen 503. Requests sent
// before that, including those sent after SIGTERM, must all be answered with 200.
//
// The defect: on SIGTERM the gateway flipped readiness and called app.close() in the same instant.
// Node's server.close() stops listening, which refuses new connections and resets connections
// still queued in the accept backlog, and destroys every connection it considers idle, including
// a keep-alive connection whose next request has arrived but not yet been parsed. No load balancer
// can stop sending in zero time, so requests on the wire at that moment failed. The fix keeps the
// listener serving for `server.shutdownDelayMs` (default 1 s) after readiness turns 503.
//
// The race is timing-dependent, so the script runs a few trials of steady traffic (keep-alive and
// new-connection clients against the mock provider). Exits 1 if any request the load balancer
// sent failed.
//
//   node src/repro/shutdown-reset-race.mjs        (needs `npm run build` at the root)
import { Agent, request } from 'node:http';
import { apiKey, freePort, sleep, startGateway } from '../lib/processes.mjs';

const HEALTH_CHECK_INTERVAL_MS = 50;

function post(url, key, agent) {
  const target = new URL(url);
  const payload = JSON.stringify({ model: 'default', messages: [{ role: 'user', content: 'hi' }] });
  const sentAt = performance.now();
  return new Promise((resolve) => {
    const req = request(
      {
        host: target.hostname,
        port: target.port,
        path: target.pathname,
        method: 'POST',
        agent,
        headers: {
          authorization: `Bearer ${key}`,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve({ sentAt, outcome: `http:${res.statusCode}` }));
        res.on('error', (e) => resolve({ sentAt, outcome: e.code ?? e.message }));
      },
    );
    req.on('error', (e) => resolve({ sentAt, outcome: e.code ?? e.message }));
    req.end(payload);
  });
}

async function readyStatus(adminUrl) {
  try {
    const response = await fetch(`${adminUrl}/readyz`);
    await response.arrayBuffer();
    return response.status;
  } catch {
    return 0;
  }
}

async function trial() {
  const port = await freePort();
  const adminPort = await freePort();
  const { key, hash } = apiKey('race');
  // Defaults for every shutdown setting (shutdownDelayMs 1000, shutdownGraceMs 10000).
  const config = {
    server: { host: '127.0.0.1', port, adminPort },
    providers: [{ id: 'mock', type: 'mock' }],
    models: [{ alias: 'default', targets: [{ provider: 'mock', model: 'mock-1' }] }],
    tenants: [
      {
        id: 'race',
        name: 'race',
        apiKeyHashes: [hash],
        allowedModels: ['default'],
        rateLimit: { requestsPerMinute: 100000000 },
        quota: { tokensPerDay: 1000000000000 },
      },
    ],
  };
  const gateway = await startGateway({
    yaml: JSON.stringify(config),
    port,
    adminPort,
    name: 'race',
  });
  const url = `${gateway.url}/v1/chat/completions`;

  // The load balancer's view of this backend.
  let routable = true;
  let unroutableAt;
  let exited = false;
  const healthCheck = (async () => {
    while (!exited && routable) {
      if ((await readyStatus(gateway.adminUrl)) !== 200) {
        routable = false;
        unroutableAt = performance.now();
      }
      await sleep(HEALTH_CHECK_INTERVAL_MS);
    }
  })();

  const keepAlive = new Agent({ keepAlive: true, maxSockets: 16 });
  const results = [];
  const loop = async (agent, client) => {
    while (routable) {
      results.push({ ...(await post(url, key, agent)), client });
    }
  };
  const loops = [
    ...Array.from({ length: 16 }, () => loop(keepAlive, 'keep-alive')),
    ...Array.from({ length: 4 }, () => loop(false, 'new-connection')),
  ];
  await sleep(1000);
  const sigtermAt = performance.now();
  gateway.signal('SIGTERM');
  await Promise.all(loops);
  const exit = await gateway.exited;
  exited = true;
  await healthCheck;
  keepAlive.destroy();

  const failures = results.filter((r) => r.outcome !== 'http:200');
  const afterSigterm = results.filter((r) => r.sentAt >= sigtermAt);
  const tally = {};
  for (const r of afterSigterm) tally[r.outcome] = (tally[r.outcome] ?? 0) + 1;
  return {
    exitCode: exit.code,
    requests: results.length,
    loadBalancerStoppedAfterSigtermMs: Math.round(unroutableAt - sigtermAt),
    outcomesOfRequestsSentAfterSigterm: tally,
    failures: failures.map((r) => ({
      client: r.client,
      outcome: r.outcome,
      sentRelativeToSigtermMs: Math.round((r.sentAt - sigtermAt) * 10) / 10,
    })),
  };
}

const trials = [];
for (let i = 0; i < 3; i++) trials.push(await trial());
process.stdout.write(`${JSON.stringify(trials, null, 2)}\n`);
const reproduced = trials.some((t) => t.failures.length > 0 || t.exitCode !== 0);
process.stdout.write(
  reproduced
    ? `REPRODUCED: ${trials.map((t) => t.failures.length).join(', ')} failed request(s) in ${trials.length} trials.\n`
    : 'not reproduced: every request the load balancer sent was answered with 200\n',
);
process.exit(reproduced ? 1 : 0);
