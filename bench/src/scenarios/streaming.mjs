// Streaming overhead: time to first token and per-chunk delivery latency with N concurrent,
// continuously recycled streams, directly and through the gateway.
import { gatewayConfig, PROFILES } from '../lib/gateway-config.mjs';
import { freePort, rssOf, scrape, startGateway, startUpstream } from '../lib/processes.mjs';
import { log } from '../lib/report.mjs';
import { round } from '../lib/stats.mjs';
import { runStreams } from '../lib/streams.mjs';

export const STREAM_BODY = {
  model: 'stream',
  stream: true,
  messages: [
    {
      role: 'user',
      content: 'Write a short story for the newsletter; send questions to editor@example.com.',
    },
  ],
};

export async function streaming({ quick = false } = {}) {
  const levels = quick ? [100] : [100, 500, 1000];
  const durationMs = quick ? 4_000 : 15_000;
  const warmupMs = quick ? 1_000 : 3_000;

  const upstream = await startUpstream({ workers: 3, profiles: PROFILES });
  const port = await freePort();
  const adminPort = await freePort();
  const { yaml, keys } = gatewayConfig({ port, adminPort, upstreamUrl: upstream.url });
  const gateway = await startGateway({ yaml, port, adminPort, name: 'streaming' });
  const url = `${gateway.url}/v1/chat/completions`;
  const targets = {
    direct: { url: `${upstream.url}/v1/chat/completions`, headers: {} },
    'gateway-pipeline-off': { url, headers: { authorization: `Bearer ${keys.off}` } },
    'gateway-masking': { url, headers: { authorization: `Bearer ${keys.masking}` } },
    'gateway-masking-filter': { url, headers: { authorization: `Bearer ${keys.full}` } },
  };
  if (quick) delete targets['gateway-masking'];

  const runs = [];
  const tokenSized = [];
  try {
    for (const streams of levels) {
      for (const [target, t] of Object.entries(targets)) {
        const result = await runStreams({
          ...t,
          body: STREAM_BODY,
          streams,
          durationMs,
          warmupMs,
          expectContent: ' w49',
        });
        gateway.assertAlive();
        const metrics = target === 'direct' ? undefined : await scrape(gateway.adminUrl);
        runs.push({
          target,
          ...result,
          gateway:
            metrics === undefined
              ? undefined
              : {
                  rssBytes: rssOf(gateway.pid),
                  heapUsedBytes: metrics.gateway_nodejs_heap_size_used_bytes,
                  eventLoopLagP99Seconds: metrics.gateway_nodejs_eventloop_lag_p99_seconds,
                },
        });
        log(
          `  streaming n=${streams} ${target.padEnd(24)} streams=${result.outcomes.total}`,
          `done=${result.outcomes.done} ttft p50/p99=${result.ttftMs.p50}/${result.ttftMs.p99} ms`,
          `chunk lag p50/p99=${result.chunkLagMs.p50}/${result.chunkLagMs.p99} ms`,
          `errors=${JSON.stringify(result.byError)}`,
        );
      }
    }
    // Token-sized chunks: what the content filter's character hold-back costs in time when each
    // chunk carries about four characters, as real model output does.
    for (const target of quick
      ? []
      : ['direct', 'gateway-pipeline-off', 'gateway-masking-filter']) {
      const result = await runStreams({
        ...targets[target],
        body: { ...STREAM_BODY, model: 'stream-tokens' },
        streams: 100,
        durationMs,
        warmupMs,
        expectContent: ' tok tok',
      });
      gateway.assertAlive();
      tokenSized.push({ target, ...result });
      log(
        `  streaming token-sized n=100 ${target.padEnd(24)} done=${result.outcomes.done}`,
        `ttft p50/p99=${result.ttftMs.p50}/${result.ttftMs.p99} ms`,
      );
    }
  } finally {
    await gateway.stop();
    await upstream.stop();
  }

  const rows = levels.map((streams) => {
    const mine = runs.filter((r) => r.streams === streams);
    const direct = mine.find((r) => r.target === 'direct');
    return {
      streams,
      targets: Object.fromEntries(
        mine.map((r) => [
          r.target,
          {
            completed: r.outcomes.done,
            failed: r.outcomes.total - r.outcomes.done,
            ttftMs: r.ttftMs,
            chunkLagMs: r.chunkLagMs,
            ...(r.target === 'direct'
              ? {}
              : {
                  addedTtftMs: {
                    p50: round(r.ttftMs.p50 - direct.ttftMs.p50),
                    p95: round(r.ttftMs.p95 - direct.ttftMs.p95),
                    p99: round(r.ttftMs.p99 - direct.ttftMs.p99),
                  },
                  addedChunkLagMs: {
                    p50: round(r.chunkLagMs.p50 - direct.chunkLagMs.p50),
                    p95: round(r.chunkLagMs.p95 - direct.chunkLagMs.p95),
                    p99: round(r.chunkLagMs.p99 - direct.chunkLagMs.p99),
                  },
                }),
          },
        ]),
      ),
    };
  });
  const direct = tokenSized.find((r) => r.target === 'direct') ?? { ttftMs: {} };
  const tokenSizedSummary = Object.fromEntries(
    tokenSized.map((r) => [
      r.target,
      {
        completed: r.outcomes.done,
        ttftMs: r.ttftMs,
        addedTtftP50Ms: round(r.ttftMs.p50 - direct.ttftMs.p50),
      },
    ]),
  );
  const correct = [...runs, ...tokenSized].every(
    (r) =>
      r.outcomes.total > 0 && r.outcomes.done === r.outcomes.total && r.outcomes.badContent === 0,
  );
  return {
    scenario: 'streaming',
    parameters: {
      levels,
      durationMs,
      warmupMs,
      upstreamProfile: PROFILES.stream,
      upstreamWorkers: 3,
    },
    correct,
    rows,
    tokenSized: {
      upstreamProfile: PROFILES['stream-tokens'],
      streams: 100,
      targets: tokenSizedSummary,
    },
    runs,
  };
}
