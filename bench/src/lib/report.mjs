// Machine details and result files.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { availableParallelism, cpus, platform, release, totalmem } from 'node:os';
import { join } from 'node:path';
import { BENCH_DIR, REPO_DIR } from './processes.mjs';

function tryRun(cmd, args) {
  try {
    return execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim();
  } catch {
    return undefined;
  }
}

export function machine() {
  const sysctl = (name) => (platform() === 'darwin' ? tryRun('sysctl', ['-n', name]) : undefined);
  return {
    cpu: cpus()[0]?.model,
    logicalCpus: availableParallelism(),
    performanceCores: sysctl('hw.perflevel0.logicalcpu'),
    efficiencyCores: sysctl('hw.perflevel1.logicalcpu'),
    memoryGiB: Math.round(totalmem() / 2 ** 30),
    os:
      platform() === 'darwin'
        ? `macOS ${tryRun('sw_vers', ['-productVersion'])}`
        : `${platform()} ${release()}`,
    node: process.version,
    somaxconn: sysctl('kern.ipc.somaxconn'),
    gitCommit: tryRun('git', ['-C', REPO_DIR, 'rev-parse', '--short', 'HEAD']),
  };
}

export function writeResult(name, data) {
  const dir = join(BENCH_DIR, 'results');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${name}.json`);
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
  return path;
}

export function log(...args) {
  process.stdout.write(`${args.join(' ')}\n`);
}
