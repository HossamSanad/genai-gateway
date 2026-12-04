// Non-streamed gateway overhead: the same request sent directly to the fake upstream and through
// the gateway with three pipeline configurations, at several concurrency levels.
import { gatewayConfig, overheadBody, PROFILES } from '../lib/gateway-config.mjs';
import { runLoad } from '../lib/load.mjs';
import { freePort, rssOf, startGateway, startUpstream } from '../lib/processes.mjs';
import { log } from '../lib/report.mjs';
import { median, round } from '../lib/stats.mjs';

const EXPECT = 'jane.doe@example.com';

export async function overhead({ quick = false } = {}) {
  const concurrencies = quick ? [8] : [1, 8, 32, 128, 256];
  const durationMs = quick ? 3_000 : 8_000;
  const warmupMs = quick ? 1_000 : 2_000;
  const repeats = quick ? 1 : 3;

  const upstream = await startUpstream({ workers: 3, profiles: PROFILES });
  const port = await freePort();
  const adminPort = await freePort();
  const { yaml, keys } = gatewayConfig({ port, adminPort, upstreamUrl: upstream.url });
  const gateway = await startGateway({ yaml, port, adminPort, name: 'overhead' });
  const body = overheadBody('fast');
  const targets = {
    direct: { url: `${upstream.url}/v1/chat/completions`, headers: {} },
    'gateway-pipeline-off': gatewayTarget(gateway, keys.off),
    'gateway-masking': gatewayTarget(gateway, keys.masking),
    'gateway-masking-filter': gatewayTarget(gateway, keys.full),
  };

  const runs = [];
  let gatewayRss;
  try {
    for (const concurrency of concurrencies) {
      for (let repeat = 0; repeat < repeats; repeat++) {
        // Interleaved, so slow drift of the machine affects every target alike.
        for (const [target, { url, headers }] of Object.entries(targets)) {
          const result = await runLoad({
            url,
            headers,
            body,
            concurrency,
            durationMs,
            warmupMs,
            expect: EXPECT,
          });
          gateway.assertAlive();
          runs.push({ target, repeat, ...result });
          log(
            `  overhead c=${concurrency} ${target.padEnd(24)} rps=${result.rps}`,
            `p50=${result.latencyMs.p50} p95=${result.latencyMs.p95} p99=${result.latencyMs.p99} ms`,
            `statuses=${JSON.stringify(result.statuses)} errors=${JSON.stringify(result.errors)}`,
            `mismatches=${result.mismatches}`,
          );
        }
      }
    }
  } finally {
    gatewayRss = rssOf(gateway.pid);
    await gateway.stop();
    await upstream.stop();
  }

  const summary = summarizeRuns(runs, Object.keys(targets), concurrencies);
  const failures = runs.filter(
    (r) =>
      r.mismatches > 0 ||
      Object.keys(r.errors).length > 0 ||
      Object.keys(r.statuses).some((s) => s !== '200'),
  );
  return {
    scenario: 'overhead',
    parameters: {
      concurrencies,
      durationMs,
      warmupMs,
      repeats,
      upstreamProfile: PROFILES.fast,
      upstreamWorkers: 3,
      requestBodyBytes: Buffer.byteLength(JSON.stringify(body)),
    },
    gatewayRssAfterBytes: gatewayRss,
    summary,
    correct: failures.length === 0,
    runs: runs.map(({ latencyMs, ...rest }) => ({ ...rest, latencyMs })),
  };
}

function gatewayTarget(gateway, key) {
  return { url: `${gateway.url}/v1/chat/completions`, headers: { authorization: `Bearer ${key}` } };
}

/**
 * Per concurrency and target: the median over repeats of rps and of each percentile, and the
 * range. Added latency is the gateway percentile minus the direct percentile (a difference of
 * percentiles, not a percentile of differences).
 */
function summarizeRuns(runs, targets, concurrencies) {
  const rows = [];
  for (const concurrency of concurrencies) {
    const byTarget = {};
    for (const target of targets) {
      const mine = runs.filter((r) => r.concurrency === concurrency && r.target === target);
      const pick = (f) => mine.map(f);
      const stat = (f) => ({
        median: round(median(pick(f))),
        min: round(Math.min(...pick(f))),
        max: round(Math.max(...pick(f))),
      });
      byTarget[target] = {
        rps: stat((r) => r.rps),
        p50: stat((r) => r.latencyMs.p50),
        p95: stat((r) => r.latencyMs.p95),
        p99: stat((r) => r.latencyMs.p99),
      };
    }
    const direct = byTarget.direct;
    for (const target of targets) {
      if (target === 'direct') continue;
      const t = byTarget[target];
      t.addedMs = {
        p50: round(t.p50.median - direct.p50.median),
        p95: round(t.p95.median - direct.p95.median),
        p99: round(t.p99.median - direct.p99.median),
      };
    }
    rows.push({ concurrency, targets: byTarget });
  }
  const saturation = {};
  for (const target of targets) {
    const best = rows.reduce(
      (acc, row) =>
        row.targets[target].rps.median > acc.rps
          ? { rps: row.targets[target].rps.median, concurrency: row.concurrency }
          : acc,
      { rps: 0, concurrency: undefined },
    );
    saturation[target] = best;
  }
  return { rows, saturation };
}
