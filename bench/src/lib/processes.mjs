// Starting and stopping the processes a scenario needs: fake upstream, gateway, redis-server.
// Every child is tracked and killed when the bench exits, however it exits.
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  accessSync,
  constants,
  existsSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const BENCH_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const REPO_DIR = resolve(BENCH_DIR, '..');
export const GATEWAY_ENTRY = join(REPO_DIR, 'packages/gateway/dist/index.js');
const FAKE_UPSTREAM = join(BENCH_DIR, 'src/fake-upstream.mjs');

const children = new Set();
const tempDirs = new Set();

function killAll() {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
}
process.once('exit', killAll);
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    killAll();
    process.exit(130);
  });
}

export function workDir() {
  const dir = mkdtempSync(join(tmpdir(), 'ggb-'));
  tempDirs.add(dir);
  return dir;
}

export function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
  });
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A bench API key and its sha256, as the gateway config stores it. */
export function apiKey(name) {
  const key = `gk_bench_${name}_${randomBytes(8).toString('hex')}`;
  return { key, hash: createHash('sha256').update(key, 'utf8').digest('hex') };
}

function track(child) {
  children.add(child);
  const exited = new Promise((r) => child.once('exit', (code, signal) => r({ code, signal })));
  exited.then(() => children.delete(child));
  return exited;
}

async function stopChild(child, exited, graceMs = 5000) {
  if (child.exitCode !== null || child.signalCode !== null) return exited;
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), graceMs);
  const result = await exited;
  clearTimeout(timer);
  return result;
}

/** Starts the fake upstream; resolves once every worker listens. */
export async function startUpstream(config) {
  const port = config.port ?? (await freePort());
  const child = spawn(process.execPath, [FAKE_UPSTREAM, JSON.stringify({ ...config, port })], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = track(child);
  await new Promise((resolveReady, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error('fake upstream did not start')), 10_000);
    child.stdout.on('data', (data) => {
      out += data.toString();
      if (out.includes('listening')) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    child.once('exit', () => reject(new Error(`fake upstream exited: ${out}`)));
  });
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    pid: child.pid,
    async stats() {
      const response = await fetch(`http://127.0.0.1:${port}/stats`);
      return response.json();
    },
    stop: () => stopChild(child, exited),
  };
}

/** Finds `redis-server`: /opt/homebrew/bin first, then PATH. */
export function findRedisServer() {
  const dirs = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    ...(process.env.PATH ?? '').split(delimiter),
  ];
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = join(dir, 'redis-server');
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not here
    }
  }
  return undefined;
}

/** A throwaway redis-server on a free port, no persistence. */
export async function startRedis() {
  const binary = findRedisServer();
  if (!binary) return undefined;
  const port = await freePort();
  const child = spawn(
    binary,
    ['--port', String(port), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no'],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const exited = track(child);
  await new Promise((resolveReady, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`redis-server did not start: ${out}`)), 10_000);
    child.stdout.on('data', (data) => {
      out += data.toString();
      if (out.includes('Ready to accept connections')) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    child.once('exit', () => reject(new Error(`redis-server exited: ${out}`)));
  });
  const cli = join(dirname(binary), 'redis-cli');
  return {
    port,
    url: `redis://127.0.0.1:${port}`,
    version: execFileSync(binary, ['--version']).toString().trim(),
    /** Runs a redis-cli command against this server and returns its raw output. */
    cli: (...args) =>
      execFileSync(cli, ['-p', String(port), ...args])
        .toString()
        .trim(),
    stop: () => stopChild(child, exited),
  };
}

/**
 * Starts the built gateway (`packages/gateway/dist/index.js`) as a real process with the given
 * YAML config. Logs go to a file, as they would to a log shipper. Resolves once `/readyz` on the
 * admin port answers 200.
 */
export async function startGateway({ yaml, port, adminPort, env = {}, name = 'gateway' }) {
  if (!existsSync(GATEWAY_ENTRY)) {
    throw new Error(`${GATEWAY_ENTRY} is missing: run "npm run build" at the repository root`);
  }
  const dir = workDir();
  const configPath = join(dir, 'gateway.config.yaml');
  writeFileSync(configPath, yaml);
  const logPath = join(dir, `${name}.log`);
  const log = openSync(logPath, 'w');
  // A one-line entry file that imports the built gateway: the command line then does not contain
  // the gateway's dist path, so cleanup commands aimed at other checkouts' gateways (pkill -f on
  // that path) cannot hit a benchmark run.
  const entry = join(dir, 'entry.mjs');
  writeFileSync(entry, `await import(${JSON.stringify(pathToFileURL(GATEWAY_ENTRY).href)});\n`);
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, GATEWAY_CONFIG: configPath, LOG_LEVEL: 'info', ...env },
    stdio: ['ignore', log, log],
  });
  const exited = track(child);
  const deadline = Date.now() + 15_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`gateway exited during startup; see ${logPath}`);
    try {
      const response = await fetch(`http://127.0.0.1:${adminPort}/readyz`);
      if (response.status === 200) break;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) throw new Error(`gateway not ready; see ${logPath}`);
    await sleep(50);
  }
  return {
    pid: child.pid,
    url: `http://127.0.0.1:${port}`,
    adminUrl: `http://127.0.0.1:${adminPort}`,
    logPath,
    exited,
    signal: (sig) => child.kill(sig),
    stop: () => stopChild(child, exited, 20_000),
    /** Throws if the process has exited although the scenario did not stop it. */
    assertAlive() {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(
          `gateway exited unexpectedly (code ${child.exitCode}, signal ${child.signalCode}); see ${logPath}`,
        );
      }
    },
  };
}

/** Parses the Prometheus exposition into `{ "name{labels}": value }`. */
export async function scrape(adminUrl) {
  const text = await (await fetch(`${adminUrl}/metrics`)).text();
  const values = {};
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const space = line.lastIndexOf(' ');
    values[line.slice(0, space)] = Number(line.slice(space + 1));
  }
  return values;
}

/** Resident set size of a process in bytes, from `ps` (independent of the process itself). */
export function rssOf(pid) {
  try {
    return (
      Number(
        execFileSync('ps', ['-o', 'rss=', '-p', String(pid)])
          .toString()
          .trim(),
      ) * 1024
    );
  } catch {
    return undefined;
  }
}
