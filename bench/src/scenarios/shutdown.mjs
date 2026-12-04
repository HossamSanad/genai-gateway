// Graceful shutdown under load: in-flight streams and steady request traffic, then SIGTERM.
// Records how every stream ended, the outcome of every request by when it was sent, the
// readiness probe timeline, and the process exit.
//
// Two kinds of request traffic run side by side:
// - "routed" clients behave like a load balancer: they stop sending new requests once the
//   readiness probe (every 20 ms) has seen anything but 200. Every request they send, including
//   those sent after SIGTERM, must be answered with 200.
// - "unrouted" clients ignore readiness and keep sending until the process has exited, like a
//   client that bypasses the load balancer. Their outcomes after the listener closes (refused
//   connections, 503 shutting_down, occasionally a reset at the instant it closes) are recorded,
//   not asserted: no server can answer a client that keeps connecting to a port it is closing.
import { readFileSync } from 'node:fs';
import { Agent, request } from 'node:http';
import { gatewayConfig, PIPELINES, PROFILES } from '../lib/gateway-config.mjs';
import { freePort, sleep, startGateway, startUpstream } from '../lib/processes.mjs';
import { log } from '../lib/report.mjs';
import { round } from '../lib/stats.mjs';
import { classifyStreams, openStream } from '../lib/sse-client.mjs';

const now = () => performance.now();

/** One POST; never rejects. Classifies the outcome, telling the gateway's 503 shutting_down apart. */
function post(url, headers, body, agent) {
  const target = new URL(url);
  const payload = Buffer.from(JSON.stringify(body));
  const sentAt = now();
  return new Promise((resolve) => {
    const done = (outcome, extra = {}) => resolve({ sentAt, endedAt: now(), outcome, ...extra });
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
        res.on('data', (p) => parts.push(p));
        res.on('error', (e) => done(`error:${e.code ?? e.message}`));
        res.on('end', () => {
          const text = Buffer.concat(parts).toString('utf8');
          let outcome = `http:${res.statusCode}`;
          if (res.statusCode === 503) {
            if (text.includes('"Service Unavailable"')) outcome = 'http:503-fastify-drain';
            else if (text.includes('"shutting_down"')) outcome = 'http:503-shutting_down';
            else outcome = 'http:503-other';
          }
          done(outcome, {
            requestId: res.headers['x-request-id'],
            connection: res.headers.connection,
          });
        });
      },
    );
    req.on('error', (e) =>
      done(`error:${e.code ?? e.message}${e.message === 'socket hang up' ? '(hang up)' : ''}`),
    );
    req.end(payload);
  });
}

function probe(url, agent) {
  const at = now();
  return new Promise((resolve) => {
    const req = request(url, { agent }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => {
        let status;
        try {
          status = JSON.parse(text).status ?? JSON.parse(text).error;
        } catch {
          status = text.slice(0, 40);
        }
        resolve({ at, result: `${res.statusCode} ${status}` });
      });
    });
    req.on('error', (e) => resolve({ at, result: `error:${e.code ?? e.message}` }));
    req.end();
  });
}

/**
 * @param variant.adminPort serve probes on a separate admin listener (else on the main port)
 * @param variant.shutdownGraceMs the gateway's grace period
 * @param variant.profile upstream stream profile (duration of each stream)
 */
export async function runVariant({
  name,
  adminPort: useAdmin,
  shutdownGraceMs,
  profile,
  streams,
  quick,
  server,
}) {
  const upstream = await startUpstream({ workers: 2, profiles: PROFILES });
  const port = await freePort();
  // startGateway polls readiness on `adminPort`; without an admin listener that is the main port.
  const adminPort = useAdmin ? await freePort() : port;
  const { yaml, keys } = gatewayConfig({
    port,
    adminPort: useAdmin ? adminPort : undefined,
    upstreamUrl: upstream.url,
    tenants: { full: { pipeline: PIPELINES.full } },
    shutdownGraceMs,
    server,
  });
  const gateway = await startGateway({ yaml, port, adminPort, name: `shutdown-${name}` });
  const headers = { authorization: `Bearer ${keys.full}` };
  const chatUrl = `${gateway.url}/v1/chat/completions`;
  const probeUrl = `http://127.0.0.1:${adminPort}/readyz`;
  const t0 = now();
  const rel = (t) => round(t - t0, 1);

  // In-flight streams, each on its own connection.
  const streamAgent = new Agent({ keepAlive: true, maxSockets: Infinity });
  const streamResults = Array.from({ length: streams }, async (_, i) => {
    await sleep((500 * i) / streams);
    return openStream({
      url: chatUrl,
      headers,
      body: { model: profile, stream: true, messages: [{ role: 'user', content: `stream ${i}` }] },
      agent: streamAgent,
    });
  });

  // Readiness: a fresh connection every 20 ms, as a kubelet probe or load balancer would use.
  let exited = false;
  let routable = true;
  let unroutableAt;
  const probes = [];
  const prober = (async () => {
    while (!exited) {
      const p = await probe(probeUrl, false);
      probes.push(p);
      if (routable && !p.result.startsWith('200 ')) {
        routable = false;
        unroutableAt = now();
      }
      await sleep(20);
    }
  })();

  // Steady traffic: routed clients stop once readiness is lost, unrouted ones run until exit.
  let exitInfo;
  const requests = [];
  const routedAgent = new Agent({ keepAlive: true, maxSockets: 8 });
  const unroutedAgent = new Agent({ keepAlive: true, maxSockets: 2 });
  const body = { model: 'fast', messages: [{ role: 'user', content: 'hello' }], max_tokens: 16 };
  const loop = async (agent, routed) => {
    while (routed ? routable : !exited) {
      const r = await post(chatUrl, headers, body, agent);
      requests.push({
        ...r,
        routed,
        client: agent ? 'keep-alive' : 'new-connection',
      });
      // Refusals return at once; pace the loop so it does not spin while the port is closed.
      if (!r.outcome.startsWith('http:200')) await sleep(5);
    }
  };
  const loops = [
    ...Array.from({ length: 8 }, () => loop(routedAgent, true)),
    ...Array.from({ length: 4 }, () => loop(false, true)),
    ...Array.from({ length: 2 }, () => loop(unroutedAgent, false)),
    loop(false, false),
  ];

  await sleep(quick ? 1_000 : 1_500);
  const sigtermAt = now();
  gateway.signal('SIGTERM');
  exitInfo = await gateway.exited;
  const exitAt = now();
  await sleep(200);
  exited = true;
  await Promise.all([...loops, prober]);
  const streamOutcomes = await Promise.all(streamResults);
  streamAgent.destroy();
  routedAgent.destroy();
  unroutedAgent.destroy();
  await upstream.stop();

  const logLines = readFileSync(gateway.logPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return { raw: l };
      }
    });
  const lifecycle = logLines
    .filter(
      (l) => l.msg && !l.msg.startsWith('request completed') && l.msg !== 'Server listening at',
    )
    .map((l) => ({
      level: l.level,
      msg: l.msg,
      ...(l.shutdownGraceMs ? { shutdownGraceMs: l.shutdownGraceMs } : {}),
      ...(l.shutdownDelayMs === undefined ? {} : { shutdownDelayMs: l.shutdownDelayMs }),
      ...(l.inFlight === undefined ? {} : { inFlight: l.inFlight }),
    }));

  const tally = (list) =>
    list.reduce((acc, r) => {
      acc[r.outcome] = (acc[r.outcome] ?? 0) + 1;
      return acc;
    }, {});
  const routed = requests.filter((r) => r.routed);
  const unrouted = requests.filter((r) => !r.routed);
  const before = routed.filter((r) => r.sentAt < sigtermAt);
  const after = routed.filter((r) => r.sentAt >= sigtermAt);
  const inFlightAtSigterm = before.filter((r) => r.endedAt >= sigtermAt);
  const routedFailures = routed.filter((r) => r.outcome !== 'http:200');
  const resets = requests.filter((r) => /ECONNRESET|hang up|EPIPE/.test(r.outcome));
  const unroutedAfter = unrouted.filter((r) => r.sentAt >= sigtermAt);

  // Collapse the probe series into runs of identical results.
  const timeline = [];
  for (const p of probes) {
    const last = timeline.at(-1);
    if (last && last.result === p.result) {
      last.untilMs = rel(p.at);
      last.count += 1;
    } else timeline.push({ fromMs: rel(p.at), untilMs: rel(p.at), result: p.result, count: 1 });
  }

  const streamSummary = classifyStreams(streamOutcomes);
  const lastStreamEnd = Math.max(...streamOutcomes.map((s) => s.endAt - performance.timeOrigin));
  const result = {
    variant: name,
    adminPort: useAdmin,
    shutdownGraceMs,
    keepAliveTimeoutMs: server?.keepAliveTimeoutMs ?? 5_000,
    shutdownDelayMs: server?.shutdownDelayMs ?? 1_000,
    streamProfile: { name: profile, ...PROFILES[profile] },
    sigtermAtMs: rel(sigtermAt),
    exit: { ...exitInfo, afterSigtermMs: round(exitAt - sigtermAt, 1) },
    lastStreamEndedAfterSigtermMs: round(lastStreamEnd - sigtermAt, 1),
    streams: streamSummary,
    loadBalancerStoppedAfterSigtermMs: round(unroutableAt - sigtermAt, 1),
    requests: {
      total: requests.length,
      routed: {
        sentBeforeSigterm: tally(before),
        inFlightAtSigterm: tally(inFlightAtSigterm),
        sentAfterSigterm: tally(after),
        sentAfterSigtermByClient: {
          'keep-alive': tally(after.filter((r) => r.client === 'keep-alive')),
          'new-connection': tally(after.filter((r) => r.client === 'new-connection')),
        },
        failures: routedFailures.length,
      },
      unrouted: {
        sentAfterSigterm: tally(unroutedAfter),
        // When each kind of outcome was first and last seen, relative to SIGTERM.
        outcomeWindowsAfterSigtermMs: Object.fromEntries(
          Object.keys(tally(unroutedAfter)).map((outcome) => {
            const mine = unroutedAfter
              .filter((r) => r.outcome === outcome)
              .map((r) => r.endedAt - sigtermAt);
            return [outcome, [round(Math.min(...mine), 1), round(Math.max(...mine), 1)]];
          }),
        ),
      },
      resets: resets.length,
      resetDetails: resets.map((r) => ({
        routed: r.routed,
        client: r.client,
        outcome: r.outcome,
        sentAfterSigtermMs: round(r.sentAt - sigtermAt, 1),
        failedAfterSigtermMs: round(r.endedAt - sigtermAt, 1),
      })),
    },
    readiness: timeline,
    lifecycleLog: lifecycle,
  };
  log(
    `  shutdown ${name}: exit=${JSON.stringify(exitInfo)} after ${result.exit.afterSigtermMs} ms;`,
    `streams ${JSON.stringify(streamSummary)};`,
    `routed: in-flight at SIGTERM ${JSON.stringify(result.requests.routed.inFlightAtSigterm)},`,
    `sent after ${JSON.stringify(result.requests.routed.sentAfterSigterm)},`,
    `failures ${routedFailures.length}; unrouted after SIGTERM`,
    `${JSON.stringify(result.requests.unrouted.sentAfterSigterm)}; resets=${resets.length}`,
  );
  log(`  readiness: ${timeline.map((t) => `[${t.fromMs}..${t.untilMs}] ${t.result}`).join(' | ')}`);
  return result;
}

export async function shutdown({ quick = false } = {}) {
  const streams = quick ? 100 : 300;
  const variants = [
    { name: 'admin-port', adminPort: true, shutdownGraceMs: 15_000, profile: 'stream-3s', streams },
  ];
  if (!quick) {
    variants.push(
      {
        name: 'main-port-probes',
        adminPort: false,
        shutdownGraceMs: 15_000,
        profile: 'stream-3s',
        streams,
      },
      // Default delay (1 s), grace (10 s) and keep-alive timeout (5 s) with 8-second streams.
      {
        name: 'default-settings-8s-streams',
        adminPort: true,
        shutdownGraceMs: 10_000,
        profile: 'stream-8s',
        streams: 50,
      },
      {
        name: 'grace-shorter-than-streams',
        adminPort: true,
        shutdownGraceMs: 2_000,
        profile: 'stream-6s',
        streams: 50,
      },
    );
  }
  const results = [];
  for (const variant of variants) {
    const r = await runVariant({ ...variant, quick });
    r.checks = {
      everyStreamEndedWithDone: r.streams.done === r.streams.total,
      everyRoutedRequestSucceeded: r.requests.routed.failures === 0,
      readinessReportedShuttingDown: r.readiness.some((t) => t.result === '503 shutting_down'),
      exitCode0: r.exit.code === 0,
    };
    results.push(r);
  }
  // Variants whose grace period covers the longest stream.
  const graceful = results.filter((r) => r.variant !== 'grace-shorter-than-streams');
  const correct = graceful.every((r) => Object.values(r.checks).every(Boolean));
  return { scenario: 'shutdown', correct, variants: results };
}
