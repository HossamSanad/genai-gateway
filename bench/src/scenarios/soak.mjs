// Sustained streaming load with memory sampling: RSS (from ps) and V8 heap (from the gateway's
// own /metrics) every few seconds, then a trend check over the post-warm-up samples.
import { gatewayConfig, PROFILES } from '../lib/gateway-config.mjs';
import { freePort, rssOf, scrape, startGateway, startUpstream } from '../lib/processes.mjs';
import { log } from '../lib/report.mjs';
import { linearFit, mib, round } from '../lib/stats.mjs';
import { runStreams } from '../lib/streams.mjs';
import { STREAM_BODY } from './streaming.mjs';

export async function soak({ quick = false } = {}) {
  const streams = quick ? 100 : 300;
  const durationMs = quick ? 20_000 : 300_000;
  const warmupFraction = 0.2;
  const sampleEveryMs = quick ? 1_000 : 5_000;

  const upstream = await startUpstream({ workers: 3, profiles: PROFILES });
  const port = await freePort();
  const adminPort = await freePort();
  const { yaml, keys } = gatewayConfig({ port, adminPort, upstreamUrl: upstream.url });
  const gateway = await startGateway({ yaml, port, adminPort, name: 'soak' });

  const samples = [];
  const t0 = Date.now();
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      const metrics = await scrape(gateway.adminUrl);
      samples.push({
        tSeconds: round((Date.now() - t0) / 1000, 1),
        rssBytes: rssOf(gateway.pid),
        heapUsedBytes: metrics.gateway_nodejs_heap_size_used_bytes,
        heapTotalBytes: metrics.gateway_nodejs_heap_size_total_bytes,
        externalBytes: metrics.gateway_nodejs_external_memory_bytes,
        activeStreams: metrics.gateway_chat_active_streams,
        eventLoopLagP99Seconds: metrics.gateway_nodejs_eventloop_lag_p99_seconds,
      });
      await new Promise((r) => setTimeout(r, sampleEveryMs));
    }
  })();

  let result;
  try {
    result = await runStreams({
      url: `${gateway.url}/v1/chat/completions`,
      headers: { authorization: `Bearer ${keys.full}` },
      body: STREAM_BODY,
      streams,
      durationMs,
      warmupMs: 0,
      expectContent: ' w49',
    });
    gateway.assertAlive();
  } finally {
    sampling = false;
    await sampler;
    await gateway.stop();
    await upstream.stop();
  }

  const steady = samples.filter((s) => s.tSeconds >= (durationMs / 1000) * warmupFraction);
  const trend = (field) => {
    const xs = steady.map((s) => s.tSeconds / 60);
    const ys = steady.map((s) => s[field] / 2 ** 20);
    const { slope } = linearFit(xs, ys);
    const quarter = Math.max(1, Math.floor(steady.length / 4));
    const mean = (list) => list.reduce((a, s) => a + s[field], 0) / list.length;
    return {
      slopeMiBPerMinute: round(slope, 3),
      firstQuarterMeanMiB: mib(mean(steady.slice(0, quarter))),
      lastQuarterMeanMiB: mib(mean(steady.slice(-quarter))),
      minMiB: mib(Math.min(...steady.map((s) => s[field]))),
      maxMiB: mib(Math.max(...steady.map((s) => s[field]))),
    };
  };
  // The heap saw-tooths with garbage collection; the minimum per window approximates the live
  // set after a collection, which is what a leak would make grow.
  const windowSize = Math.max(2, Math.round(30_000 / sampleEveryMs));
  const floors = [];
  for (let i = 0; i + windowSize <= steady.length; i += windowSize) {
    const window = steady.slice(i, i + windowSize);
    floors.push({
      tSeconds: window[0].tSeconds,
      heapUsedBytes: Math.min(...window.map((s) => s.heapUsedBytes)),
    });
  }
  const floorFit = linearFit(
    floors.map((f) => f.tSeconds / 60),
    floors.map((f) => f.heapUsedBytes / 2 ** 20),
  );
  const summary = {
    rss: trend('rssBytes'),
    heapUsed: trend('heapUsedBytes'),
    heapUsedFloor: {
      windowSeconds: (windowSize * sampleEveryMs) / 1000,
      slopeMiBPerMinute: round(floorFit.slope, 3),
      floorsMiB: floors.map((f) => mib(f.heapUsedBytes)),
    },
    external: trend('externalBytes'),
  };
  log(
    `  soak streams=${streams} completed=${result.outcomes.done}/${result.outcomes.total}`,
    `rss ${summary.rss.firstQuarterMeanMiB}->${summary.rss.lastQuarterMeanMiB} MiB`,
    `(slope ${summary.rss.slopeMiBPerMinute} MiB/min)`,
    `heap ${summary.heapUsed.firstQuarterMeanMiB}->${summary.heapUsed.lastQuarterMeanMiB} MiB`,
    `(slope ${summary.heapUsed.slopeMiBPerMinute} MiB/min)`,
  );
  return {
    scenario: 'soak',
    parameters: {
      streams,
      durationMs,
      warmupFraction,
      sampleEveryMs,
      pipeline: 'masking + content filter',
      upstreamProfile: PROFILES.stream,
    },
    correct: result.outcomes.total > 0 && result.outcomes.done === result.outcomes.total,
    streams: { outcomes: result.outcomes, byError: result.byError, ttftMs: result.ttftMs },
    summary,
    samples,
  };
}
