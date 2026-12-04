// Fast benchmark subset for CI (about two minutes). Asserts correctness properties and coarse
// budgets only: absolute latency and throughput depend on the machine and are not asserted.
// Exits non-zero if any check fails.
//
//   npm run ci          (from bench/)
import { backpressure } from './scenarios/backpressure.mjs';
import { overhead } from './scenarios/overhead.mjs';
import { ratelimit } from './scenarios/ratelimit.mjs';
import { shutdown } from './scenarios/shutdown.mjs';
import { streaming } from './scenarios/streaming.mjs';
import { log, machine } from './lib/report.mjs';

const checks = [];
const check = (name, ok, detail) => {
  checks.push({ name, ok });
  log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};
const warn = (message) => log(`WARN  ${message}`);

log(`machine: ${JSON.stringify(machine())}`);

log('\n== overhead (non-streamed, concurrency 8)');
const o = await overhead({ quick: true });
check('every response 200 with PII restored by unmasking', o.correct);
for (const [target, t] of Object.entries(o.summary.rows[0].targets)) {
  if (target === 'direct') continue;
  // Coarse: a gateway that adds a quarter of a second at concurrency 8 is broken, not slow.
  check(`${target}: p99 below 250 ms`, t.p99.median < 250, `p99 ${t.p99.median} ms`);
}

log('\n== streaming (100 concurrent streams)');
const s = await streaming({ quick: true });
check('every stream ended with [DONE] and complete content', s.correct);
const row = s.rows[0].targets;
check(
  'pipeline off: added time to first token below 100 ms',
  row['gateway-pipeline-off'].addedTtftMs.p50 < 100,
  `p50 +${row['gateway-pipeline-off'].addedTtftMs.p50} ms`,
);
check(
  'content filter holds back text (added per-chunk latency above pipeline-off)',
  row['gateway-masking-filter'].addedChunkLagMs.p50 >
    row['gateway-pipeline-off'].addedChunkLagMs.p50,
  `${row['gateway-masking-filter'].addedChunkLagMs.p50} vs ${row['gateway-pipeline-off'].addedChunkLagMs.p50} ms`,
);

log('\n== rate limit and quota shared through Redis (two gateway processes)');
const r = await ratelimit({ quick: true });
if (r.skipped) {
  warn(`skipped: ${r.skipped}`);
} else {
  const b = r.rateLimit.redis;
  check(
    'admitted requests never exceed the token-bucket budget',
    b.withinBudget,
    `${b.totalAdmitted} admitted, budget ${b.budget}`,
  );
  const q = r.quota;
  check(
    'quota overshoot below one request and counter equals the sum of usage',
    q.withinBound,
    `counter ${q.redisCounter}, limit ${q.tokensPerDay}, one request ${q.requestUsageTokens}`,
  );
}

log('\n== graceful shutdown (100 in-flight streams, steady traffic, SIGTERM)');
const d = await shutdown({ quick: true });
const v = d.variants[0];
check(
  'every in-flight stream ended with [DONE]',
  v.checks.everyStreamEndedWithDone,
  `${v.streams.done}/${v.streams.total}`,
);
check(
  'readiness reported 503 shutting_down while draining',
  v.checks.readinessReportedShuttingDown,
);
check('process exited 0', v.checks.exitCode0, `after ${v.exit.afterSigtermMs} ms`);
check(
  'connection resets only within 5 ms of SIGTERM',
  v.checks.resetsOnlyWithin5msOfSigterm,
  `${v.requests.resets} reset(s)`,
);
if (v.requests.resets > 0) {
  warn(
    `${v.requests.resets} request(s) reset at the instant of SIGTERM (known; src/repro/shutdown-reset-race.mjs)`,
  );
}

log('\n== backpressure (slow readers, fast upstream)');
const p = await backpressure({ quick: true });
check(
  'upstream held back by slow readers (unread gap bounded)',
  p.backpressureHolds,
  `gap ${p.summary.gapMiB.mid} -> ${p.summary.gapMiB.end} MiB`,
);
check('client disconnect aborts the upstream stream', p.disconnectCleansUp);
if (!p.memoryBoundedIndependentOfStreamLength) {
  warn(
    `gateway heap grew ${p.summary.gatewayHeapGrowthPerMiBDelivered} MiB per MiB delivered ` +
      '(known; src/repro/stream-retains-content.mjs)',
  );
}

const failed = checks.filter((c) => !c.ok);
log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length > 0 ? 1 : 0);
