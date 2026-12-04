// Full benchmark: every scenario (or the ones named on the command line), results written to
// bench/results/<scenario>.json.
//
//   npm run bench                         all scenarios
//   npm run bench -- overhead streaming   selected scenarios
import { loadavg } from 'node:os';
import { backpressure } from './scenarios/backpressure.mjs';
import { overhead } from './scenarios/overhead.mjs';
import { ratelimit } from './scenarios/ratelimit.mjs';
import { shutdown } from './scenarios/shutdown.mjs';
import { soak } from './scenarios/soak.mjs';
import { streaming } from './scenarios/streaming.mjs';
import { log, machine, writeResult } from './lib/report.mjs';

const SCENARIOS = { overhead, streaming, soak, ratelimit, shutdown, backpressure };

const requested = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const unknown = requested.filter((name) => !(name in SCENARIOS));
if (unknown.length > 0) {
  log(
    `unknown scenario(s): ${unknown.join(', ')}; available: ${Object.keys(SCENARIOS).join(', ')}`,
  );
  process.exit(2);
}
const names = requested.length > 0 ? requested : Object.keys(SCENARIOS);
const host = machine();
log(`machine: ${JSON.stringify(host)}`);

let failed = false;
for (const name of names) {
  log(`\n== ${name}`);
  const startedAt = new Date().toISOString();
  const loadBefore = loadavg();
  const t0 = performance.now();
  const result = await SCENARIOS[name]({ quick: false });
  const path = writeResult(name, {
    command: `npm run bench -- ${name}`,
    startedAt,
    durationSeconds: Math.round((performance.now() - t0) / 1000),
    // Load average before and after: other work on the machine skews loopback benchmarks.
    loadAverage: {
      before: loadBefore.map((l) => Math.round(l * 100) / 100),
      after: loadavg().map((l) => Math.round(l * 100) / 100),
    },
    machine: host,
    ...result,
  });
  log(
    `== ${name}: ${result.correct ? 'correctness checks passed' : 'CORRECTNESS CHECKS FAILED'} -> ${path}`,
  );
  if (!result.correct) failed = true;
}
process.exit(failed ? 1 : 0);
