import { spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { delimiter, join } from 'node:path';

/**
 * Real Redis for the limit-store tests:
 *
 * 1. `REDIS_URL` set (CI service container): use it.
 * 2. Otherwise, `redis-server` on PATH: spawn a throwaway server on a free port, no persistence.
 * 3. Otherwise: the Redis tests are skipped, with the reason in their suite name.
 */

export function findRedisServer(): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, 'redis-server');
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not in this directory.
    }
  }
  return undefined;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => {
        resolve(port);
      });
    });
  });
}

export interface SpawnedRedis {
  url: string;
  port: number;
  /** SIGKILLs the server (an abrupt crash, not a shutdown) and waits for it to exit. */
  kill(): Promise<void>;
  /** Brings a killed server back on the same port (empty: nothing is persisted). */
  restart(): Promise<void>;
}

interface RedisProcess {
  kill(): Promise<void>;
}

const running = new Set<ChildProcess>();
// Last line of defence against stray servers if a test run is torn down abruptly.
process.once('exit', () => {
  for (const child of running) child.kill('SIGKILL');
});

function startOnce(binary: string, port: number): Promise<RedisProcess> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      binary,
      ['--port', String(port), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    running.add(child);
    const exited = new Promise<void>((done) => {
      child.once('exit', () => {
        running.delete(child);
        done();
      });
    });
    let output = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`redis-server did not start: ${output}`));
    }, 10_000);
    child.stdout.on('data', (data: Buffer) => {
      output += data.toString();
      if (output.includes('Ready to accept connections')) {
        clearTimeout(timer);
        resolve({
          kill: async () => {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
            await exited;
          },
        });
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`redis-server exited with ${String(code)}: ${output}`));
    });
  });
}

/** Spawns `redis-server` on a free port, retrying if another process grabs the port first. */
export async function spawnRedis(binary: string): Promise<SpawnedRedis> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    const port = await freePort();
    try {
      let current = await startOnce(binary, port);
      return {
        url: `redis://127.0.0.1:${port}`,
        port,
        kill: () => current.kill(),
        restart: async () => {
          current = await startOnce(binary, port);
        },
      };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

export interface ProxiedRedis extends SpawnedRedis {
  /** Holds every command for `ms` before forwarding it: a Redis that is up but slow. */
  stall(ms: number): void;
}

/**
 * A TCP proxy in front of a Redis it does not own. "Killing" it closes the listener and resets
 * every connection, which clients see exactly like a crashed server: used for outage tests when
 * the only Redis is an external one (REDIS_URL) that must not be killed.
 */
export async function startProxy(targetUrl: string): Promise<ProxiedRedis> {
  const target = new URL(targetUrl);
  const sockets = new Set<Socket>();
  let stalled = false;
  const held: (() => void)[] = [];
  const server: Server = createServer((client) => {
    const upstream = connect(Number(target.port || 6379), target.hostname);
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.once('close', () => {
        sockets.delete(socket);
        client.destroy();
        upstream.destroy();
      });
      socket.on('error', () => undefined);
    }
    client.on('data', (data: Buffer) => {
      if (stalled) held.push(() => upstream.write(data));
      else upstream.write(data);
    });
    upstream.pipe(client);
  });
  const listen = (port: number) =>
    new Promise<void>((resolve) => {
      server.listen(port, '127.0.0.1', resolve);
    });
  await listen(0);
  const { port } = server.address() as AddressInfo;
  const auth = target.password ? `:${target.password}@` : '';
  return {
    url: `redis://${auth}127.0.0.1:${port}${target.pathname}`,
    port,
    kill: async () => {
      for (const socket of sockets) socket.resetAndDestroy();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
    restart: () => listen(port),
    stall: (ms) => {
      stalled = true;
      setTimeout(() => {
        stalled = false;
        for (const forward of held.splice(0)) forward();
      }, ms);
    },
  };
}
