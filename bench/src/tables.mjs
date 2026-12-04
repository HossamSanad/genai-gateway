// Prints the Markdown tables used in docs/performance.md from bench/results/*.json, so the
// numbers in the document come straight from the recorded runs.
//
//   npm run tables
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BENCH_DIR } from './lib/processes.mjs';

const load = (name) => {
  const path = join(BENCH_DIR, 'results', `${name}.json`);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
};
const out = (line = '') => process.stdout.write(`${line}\n`);
const table = (header, rows) => {
  out(`| ${header.join(' | ')} |`);
  out(`| ${header.map(() => '---').join(' | ')} |`);
  for (const row of rows) out(`| ${row.join(' | ')} |`);
  out();
};
const range = (s) => (s.min === s.max ? `${s.median}` : `${s.median} (${s.min}–${s.max})`);
const LABEL = {
  direct: 'direct to upstream',
  'gateway-pipeline-off': 'gateway, pipeline off',
  'gateway-masking': 'gateway, masking',
  'gateway-masking-filter': 'gateway, masking + filter',
};

const overhead = load('overhead');
if (overhead) {
  out(`## overhead (${overhead.startedAt}, load ${overhead.loadAverage.before.join('/')})`);
  out();
  table(
    ['concurrency', 'target', 'req/s', 'p50 ms', 'p95 ms', 'p99 ms', 'added p50 / p95 / p99 ms'],
    overhead.summary.rows.flatMap((row) =>
      Object.entries(row.targets).map(([target, t]) => [
        row.concurrency,
        LABEL[target],
        range(t.rps),
        range(t.p50),
        range(t.p95),
        range(t.p99),
        t.addedMs ? `${t.addedMs.p50} / ${t.addedMs.p95} / ${t.addedMs.p99}` : '',
      ]),
    ),
  );
  table(
    ['target', 'highest median req/s', 'at concurrency'],
    Object.entries(overhead.summary.saturation).map(([t, s]) => [LABEL[t], s.rps, s.concurrency]),
  );
}

const streaming = load('streaming');
if (streaming) {
  out(`## streaming (${streaming.startedAt}, load ${streaming.loadAverage.before.join('/')})`);
  out();
  table(
    [
      'streams',
      'target',
      'completed',
      'failed',
      'TTFT p50 / p99 ms',
      'added TTFT p50 / p99',
      'chunk lag p50 / p99 ms',
      'added chunk lag p50 / p99',
    ],
    streaming.rows.flatMap((row) =>
      Object.entries(row.targets).map(([target, t]) => [
        row.streams,
        LABEL[target],
        t.completed,
        t.failed,
        `${t.ttftMs.p50} / ${t.ttftMs.p99}`,
        t.addedTtftMs ? `${t.addedTtftMs.p50} / ${t.addedTtftMs.p99}` : '',
        `${t.chunkLagMs.p50} / ${t.chunkLagMs.p99}`,
        t.addedChunkLagMs ? `${t.addedChunkLagMs.p50} / ${t.addedChunkLagMs.p99}` : '',
      ]),
    ),
  );
  table(
    ['streams', 'target', 'gateway RSS MiB', 'heap used MiB', 'event-loop lag p99 ms'],
    streaming.runs
      .filter((r) => r.gateway)
      .map((r) => [
        r.streams,
        LABEL[r.target],
        Math.round(r.gateway.rssBytes / 2 ** 20),
        Math.round(r.gateway.heapUsedBytes / 2 ** 20),
        Math.round(r.gateway.eventLoopLagP99Seconds * 10000) / 10,
      ]),
  );
  if (streaming.tokenSized) {
    table(
      ['token-sized chunks, 100 streams', 'TTFT p50 / p99 ms', 'added TTFT p50 ms'],
      Object.entries(streaming.tokenSized.targets).map(([target, t]) => [
        LABEL[target],
        `${t.ttftMs.p50} / ${t.ttftMs.p99}`,
        target === 'direct' ? '' : t.addedTtftP50Ms,
      ]),
    );
  }
}

const soak = load('soak');
if (soak) {
  out(`## soak (${soak.startedAt}, load ${soak.loadAverage.before.join('/')})`);
  out();
  const s = soak.summary;
  table(
    ['series', 'first quarter mean MiB', 'last quarter mean MiB', 'min–max MiB', 'slope MiB/min'],
    [
      [
        'RSS',
        s.rss.firstQuarterMeanMiB,
        s.rss.lastQuarterMeanMiB,
        `${s.rss.minMiB}–${s.rss.maxMiB}`,
        s.rss.slopeMiBPerMinute,
      ],
      [
        'heap used',
        s.heapUsed.firstQuarterMeanMiB,
        s.heapUsed.lastQuarterMeanMiB,
        `${s.heapUsed.minMiB}–${s.heapUsed.maxMiB}`,
        s.heapUsed.slopeMiBPerMinute,
      ],
      [
        'external',
        s.external.firstQuarterMeanMiB,
        s.external.lastQuarterMeanMiB,
        `${s.external.minMiB}–${s.external.maxMiB}`,
        s.external.slopeMiBPerMinute,
      ],
    ],
  );
  out(
    `heap floor per ${s.heapUsedFloor.windowSeconds}s window: ${s.heapUsedFloor.floorsMiB.join(', ')} MiB; slope ${s.heapUsedFloor.slopeMiBPerMinute} MiB/min`,
  );
  out(
    `streams: ${JSON.stringify(soak.streams.outcomes)}; ttft ${JSON.stringify(soak.streams.ttftMs)}`,
  );
  out();
}

const rl = load('ratelimit');
if (rl && !rl.skipped) {
  out(`## ratelimit (${rl.startedAt}, ${rl.redisVersion})`);
  out();
  if (rl.latency) {
    table(
      [
        'concurrency',
        'store',
        'req/s',
        'p50 ms (range)',
        'p95 ms',
        'p99 ms',
        'added by Redis p50 / p95 / p99 ms',
      ],
      rl.latency.rows.flatMap((row) =>
        ['memory', 'redis'].map((store) => [
          row.concurrency,
          store,
          row[store].rps,
          `${row[store].p50} (${row[store].p50Range.join('–')})`,
          row[store].p95,
          row[store].p99,
          store === 'redis'
            ? `${row.addedByRedisMs.p50} / ${row.addedByRedisMs.p95} / ${row.addedByRedisMs.p99}`
            : '',
        ]),
      ),
    );
    out(`Redis store errors during latency runs: ${rl.latency.redisStoreErrors}`);
    out();
  }
  table(
    ['store', 'rpm', 'span s', 'budget', 'admitted (A + B)', 'rejected (A + B)', 'within budget'],
    Object.values(rl.rateLimit)
      .filter(Boolean)
      .map((b) => [
        b.store,
        b.requestsPerMinute,
        b.spanSeconds,
        b.budget,
        `${b.admittedPerProcess.join(' + ')} = ${b.totalAdmitted}`,
        b.rejectedPerProcess.join(' + '),
        b.withinBudget,
      ]),
  );
  const q = rl.quota;
  out(
    `quota: limit ${q.tokensPerDay}, one request ${q.requestUsageTokens} tokens, admitted ${q.admitted}, rejected ${q.rejected}, counter ${q.redisCounter}, overshoot ${q.overshootTokens}, counter = sum of usage: ${q.counterEqualsSumOfUsage}`,
  );
  out();
}

const shutdown = load('shutdown');
if (shutdown) {
  out(`## shutdown (${shutdown.startedAt})`);
  out();
  table(
    [
      'variant',
      'delay ms',
      'grace ms',
      'keep-alive ms',
      'streams done / total',
      'stream errors',
      'last stream ended after SIGTERM ms',
      'exit code',
      'exit after SIGTERM ms',
      'routed failed',
      'resets',
    ],
    shutdown.variants.map((v) => [
      v.variant,
      v.shutdownDelayMs,
      v.shutdownGraceMs,
      v.keepAliveTimeoutMs,
      `${v.streams.done} / ${v.streams.total}`,
      JSON.stringify(v.streams.byError),
      v.lastStreamEndedAfterSigtermMs,
      v.exit.code,
      v.exit.afterSigtermMs,
      v.requests.routed.failures,
      v.requests.resets,
    ]),
  );
  for (const v of shutdown.variants) {
    out(`### ${v.variant}`);
    out(`load balancer stopped after SIGTERM: ${v.loadBalancerStoppedAfterSigtermMs} ms`);
    out(`routed, in flight at SIGTERM: ${JSON.stringify(v.requests.routed.inFlightAtSigterm)}`);
    out(
      `routed, sent after SIGTERM: ${JSON.stringify(v.requests.routed.sentAfterSigtermByClient)}`,
    );
    out(`unrouted, sent after SIGTERM: ${JSON.stringify(v.requests.unrouted.sentAfterSigterm)}`);
    out(
      `unrouted, windows after SIGTERM: ${JSON.stringify(v.requests.unrouted.outcomeWindowsAfterSigtermMs)}`,
    );
    out(`resets: ${JSON.stringify(v.requests.resetDetails)}`);
    out(
      `readiness: ${v.readiness.map((t) => `[${t.fromMs}..${t.untilMs}] ${t.result}`).join(' | ')}`,
    );
    out(`lifecycle log: ${v.lifecycleLog.map((l) => l.msg).join(' | ')}`);
    out(`sigterm at ${v.sigtermAtMs} ms`);
    out();
  }
}

const bp = load('backpressure');
if (bp) {
  out(`## backpressure (${bp.startedAt})`);
  out();
  out(JSON.stringify(bp.summary));
  out(`fast reader: ${JSON.stringify(bp.fastReader)}`);
  table(
    [
      't s',
      'gateway RSS MiB',
      'heap used MiB',
      'client read MiB',
      'upstream wrote MiB',
      'unread gap MiB',
    ],
    bp.samples
      .filter((_, i) => i % 5 === 4)
      .map((s) => [
        s.tSeconds,
        Math.round(s.gatewayRssBytes / 2 ** 20),
        Math.round(s.heapUsedBytes / 2 ** 20),
        Math.round(s.clientReadBytes / 2 ** 20),
        Math.round(s.upstreamWrittenBytes / 2 ** 20),
        Math.round(s.gapBytes / 2 ** 20),
      ]),
  );
}
