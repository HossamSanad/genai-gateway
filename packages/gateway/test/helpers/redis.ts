import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { inject } from 'vitest';
import type { RedisLimitsConfig } from '../../src/config/index.js';
import { RedisLimitsConnection } from '../../src/limits/index.js';
import { createLogger, type Logger } from '../../src/observability/index.js';
import { findRedisServer, spawnRedis, startProxy, type SpawnedRedis } from './redis-server.js';

export const redisUrl = inject('redisUrl');
export const redisSkipReason = inject('redisSkipReason');

/** Suite title that states plainly why it was skipped, if it is. */
export function redisSuiteName(name: string): string {
  return redisSkipReason ? `${name} [skipped: ${redisSkipReason}]` : name;
}

/** A key prefix no other test uses, so tests can share one Redis and run in parallel. */
export function uniquePrefix(): string {
  return `test:${randomUUID()}:`;
}

export function redisConfig(overrides: Partial<RedisLimitsConfig> = {}): RedisLimitsConfig {
  return {
    urlEnv: 'REDIS_URL',
    keyPrefix: uniquePrefix(),
    connectTimeoutMs: 1_000,
    commandTimeoutMs: 500,
    ...overrides,
  };
}

/** Opens a limits connection like the gateway does, and waits until it is usable. */
export async function openConnection(
  url: string,
  config: RedisLimitsConfig,
  onError: (error: Error) => void = () => undefined,
): Promise<RedisLimitsConnection> {
  const connection = new RedisLimitsConnection(url, config, { onError });
  if (!(await connection.connect())) throw new Error(`cannot connect to ${url}`);
  return connection;
}

/**
 * A Redis this test may kill: its own `redis-server` process when one can be spawned, otherwise a
 * proxy in front of the shared REDIS_URL (which must not be killed).
 */
export function killableRedis(): Promise<SpawnedRedis> {
  const binary = findRedisServer();
  return binary ? spawnRedis(binary) : startProxy(redisUrl);
}

export function captureLogger(): { logger: Logger; lines: () => Record<string, unknown>[] } {
  const raw: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      raw.push(chunk.toString('utf8'));
      callback();
    },
  });
  return {
    logger: createLogger({ level: 'debug', destination }),
    lines: () =>
      raw.flatMap((chunk) =>
        chunk
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>),
      ),
  };
}
