// Prints a Markdown coverage table (for $GITHUB_STEP_SUMMARY) from every workspace's
// coverage/lcov.info, so it keeps working as workspaces are added.
//
//   node .github/scripts/coverage-summary.mjs >> "$GITHUB_STEP_SUMMARY"
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const rows = [];
for (const dir of readdirSync('packages', { withFileTypes: true })) {
  if (!dir.isDirectory()) continue;
  const lcov = join('packages', dir.name, 'coverage', 'lcov.info');
  if (!existsSync(lcov)) continue;
  const totals = { LF: 0, LH: 0, FNF: 0, FNH: 0, BRF: 0, BRH: 0 };
  for (const line of readFileSync(lcov, 'utf8').split('\n')) {
    const [key, value] = line.split(':');
    if (key !== undefined && key in totals) totals[key] += Number(value);
  }
  const pct = (hit, found) => (found === 0 ? '-' : `${((100 * hit) / found).toFixed(1)} %`);
  rows.push(
    `| ${dir.name} | ${pct(totals.LH, totals.LF)} | ${pct(totals.FNH, totals.FNF)} | ${pct(totals.BRH, totals.BRF)} |`,
  );
}

console.log('### Test coverage\n');
if (rows.length === 0) {
  console.log('No coverage reports found.');
} else {
  console.log('| Workspace | Lines | Functions | Branches |');
  console.log('| --- | --- | --- | --- |');
  for (const row of rows) console.log(row);
}
