// Reproduction: requests that reach the gateway in the few milliseconds around SIGTERM are
// reset (ECONNRESET / "socket hang up") instead of being answered or refused cleanly.
//
// On SIGTERM the gateway flips readiness and calls app.close() at the same instant. Node's
// server.close() stops listening, which resets connections still queued in the accept backlog,
// and destroys every connection it considers idle, which includes a keep-alive connection whose
// next request has arrived but not yet been parsed. There is no delay between "readiness says
// shutting_down" and "stop accepting", so a load balancer that has not yet seen the readiness
// change is still sending traffic at that moment.
//
// The race is timing-dependent, so the script runs a few trials of steady traffic (keep-alive and
// new-connection clients against the mock provider) and counts resets per trial.
//
//   node src/repro/shutdown-reset-race.mjs        (needs `npm run build` at the root)
import { Agent, request } from 'node:http';
import { apiKey, freePort, sleep, startGateway } from '../lib/processes.mjs';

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

async function trial() {
  const port = await freePort();
  const adminPort = await freePort();
  const { key, hash } = apiKey('race');
  const config = {
    server: { host: '127.0.0.1', port, adminPort, shutdownGraceMs: 10000 },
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
  const keepAlive = new Agent({ keepAlive: true, maxSockets: 16 });
  const results = [];
  let stop = false;
  const loop = async (agent, client) => {
    while (!stop) {
      const r = await post(url, key, agent);
      results.push({ ...r, client });
      if (r.outcome !== 'http:200') await sleep(5);
    }
  };
  const loops = [
    ...Array.from({ length: 16 }, () => loop(keepAlive, 'keep-alive')),
    ...Array.from({ length: 4 }, () => loop(false, 'new-connection')),
  ];
  await sleep(1000);
  const sigtermAt = performance.now();
  gateway.signal('SIGTERM');
  const exit = await gateway.exited;
  stop = true;
  await Promise.all(loops);
  keepAlive.destroy();
  const resets = results.filter((r) => /ECONNRESET|socket hang up|EPIPE/.test(r.outcome));
  const tally = {};
  for (const r of results.filter((x) => x.sentAt >= sigtermAt - 50)) {
    tally[r.outcome] = (tally[r.outcome] ?? 0) + 1;
  }
  return {
    exitCode: exit.code,
    requests: results.length,
    outcomesFrom50msBeforeSigterm: tally,
    resets: resets.map((r) => ({
      client: r.client,
      sentRelativeToSigtermMs: Math.round((r.sentAt - sigtermAt) * 10) / 10,
    })),
  };
}

const trials = [];
for (let i = 0; i < 3; i++) trials.push(await trial());
process.stdout.write(`${JSON.stringify(trials, null, 2)}\n`);
const reproduced = trials.some((t) => t.resets.length > 0);
process.stdout.write(
  reproduced
    ? `REPRODUCED: ${trials.map((t) => t.resets.length).join(', ')} reset request(s) in ${trials.length} trials.\n`
    : 'not reproduced in this run (the race is timing-dependent)\n',
);
process.exit(reproduced ? 1 : 0);
