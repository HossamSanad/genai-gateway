import type { TestProject } from 'vitest/node';
import { findRedisServer, spawnRedis, type SpawnedRedis } from './redis-server.js';

declare module 'vitest' {
  interface ProvidedContext {
    /** URL of the Redis shared by the limit-store tests; empty when there is none. */
    redisUrl: string;
    /** Why the Redis tests are skipped; empty when they run. */
    redisSkipReason: string;
  }
}

/** Provides one Redis for the whole run (see redis-server.ts for how it is found). */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  let spawned: SpawnedRedis | undefined;
  const external = process.env.REDIS_URL;
  const binary = findRedisServer();
  if (external) {
    project.provide('redisUrl', external);
    project.provide('redisSkipReason', '');
  } else if (binary) {
    spawned = await spawnRedis(binary);
    project.provide('redisUrl', spawned.url);
    project.provide('redisSkipReason', '');
  } else {
    project.provide('redisUrl', '');
    project.provide(
      'redisSkipReason',
      'no Redis: set REDIS_URL or put redis-server on PATH to run the Redis tests',
    );
  }
  return async () => {
    await spawned?.kill();
  };
}
