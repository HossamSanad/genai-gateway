import { Writable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { hashApiKey } from '../../src/auth/index.js';
import { parseConfig, type GatewayConfig } from '../../src/config/index.js';
import { buildDeps, type BuildDepsOptions, type GatewayDeps } from '../../src/container.js';
import { createLogger, PromMetrics } from '../../src/observability/index.js';
import { ManualClock } from './clock.js';

export const DEMO_KEY = 'gk_test_demo_key';
export const LIMITED_KEY = 'gk_test_limited_key';

/** A raw (pre-validation) config document with an alias for every routing outcome. */
export function rawTestConfig(): Record<string, unknown> {
  return {
    server: { port: 0, bodyLimitBytes: 2048 },
    providers: [
      { id: 'mock', type: 'mock' },
      { id: 'mock-server-error', type: 'mock', failRate: 1, failWith: 'server' },
      { id: 'mock-network', type: 'mock', failRate: 1, failWith: 'network' },
      { id: 'mock-timeout', type: 'mock', failRate: 1, failWith: 'timeout' },
      { id: 'mock-client-error', type: 'mock', failRate: 1, failWith: 'client' },
      { id: 'mock-midstream', type: 'mock', streamFailAfterChunks: 2 },
      // A real adapter whose upstream refuses connections (nothing listens on the discard port).
      { id: 'unreachable', type: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1' },
    ],
    models: [
      { alias: 'default', targets: [{ provider: 'mock', model: 'mock-1' }] },
      {
        alias: 'fallback',
        targets: [
          { provider: 'mock-server-error', model: 'bad-1' },
          { provider: 'mock', model: 'mock-1' },
        ],
      },
      { alias: 'broken', targets: [{ provider: 'mock-server-error', model: 'bad-1' }] },
      { alias: 'down', targets: [{ provider: 'mock-network', model: 'down-1' }] },
      { alias: 'slow', targets: [{ provider: 'mock-timeout', model: 'slow-1' }] },
      {
        alias: 'rejected',
        targets: [
          { provider: 'mock-client-error', model: 'c-1' },
          { provider: 'mock', model: 'mock-1' },
        ],
      },
      { alias: 'midstream', targets: [{ provider: 'mock-midstream', model: 'mid-1' }] },
      { alias: 'unreachable', targets: [{ provider: 'unreachable', model: 'gpt-x' }] },
      { alias: 'hidden', targets: [{ provider: 'mock', model: 'mock-1' }] },
    ],
    templates: [
      {
        id: 'summarize',
        messages: [
          { role: 'system', content: 'You summarize text.' },
          { role: 'user', content: 'Summarize: {{text}}' },
        ],
      },
    ],
    tenants: [
      {
        id: 'demo',
        name: 'Demo',
        apiKeyHashes: [hashApiKey(DEMO_KEY)],
        allowedModels: [
          'default',
          'fallback',
          'broken',
          'down',
          'slow',
          'rejected',
          'midstream',
          'unreachable',
        ],
        rateLimit: { requestsPerMinute: 1000 },
        quota: { tokensPerDay: 1_000_000 },
      },
      {
        id: 'limited',
        name: 'Limited',
        apiKeyHashes: [hashApiKey(LIMITED_KEY)],
        allowedModels: ['default'],
        rateLimit: { requestsPerMinute: 2 },
        quota: { tokensPerDay: 10 },
      },
    ],
  };
}

export function testConfig(raw: Record<string, unknown> = rawTestConfig()): GatewayConfig {
  return parseConfig(raw, {});
}

export interface TestGateway {
  app: FastifyInstance;
  deps: GatewayDeps;
  clock: ManualClock;
  metrics: PromMetrics;
  /** Every log line written during the test, parsed. */
  logs: Record<string, unknown>[];
  rawLogs: string[];
}

export function createTestGateway(
  config: GatewayConfig = testConfig(),
  customize?: (deps: GatewayDeps) => GatewayDeps,
  options: Pick<BuildDepsOptions, 'tracer' | 'env'> = {},
): TestGateway {
  const rawLogs: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      rawLogs.push(chunk.toString('utf8'));
      callback();
    },
  });
  const clock = new ManualClock();
  const metrics = new PromMetrics();
  const base = buildDeps(config, {
    env: {},
    clock,
    random: () => 0,
    metrics,
    logger: createLogger({ level: 'debug', destination }),
    ...options,
  });
  const deps = customize ? customize(base) : base;
  const app = buildApp(deps);
  return {
    app,
    deps,
    clock,
    metrics,
    rawLogs,
    get logs() {
      return rawLogs.flatMap((line) =>
        line
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Record<string, unknown>),
      );
    },
  };
}

export function auth(key = DEMO_KEY): Record<string, string> {
  return { authorization: `Bearer ${key}` };
}

export function parseSse(body: string): string[] {
  return body
    .split('\n\n')
    .filter((block) => block.trim().length > 0)
    .map((block) => {
      if (!block.startsWith('data: ')) throw new Error(`unexpected SSE block: ${block}`);
      return block.slice('data: '.length);
    });
}

/** Reads a counter/gauge sample value from the Prometheus exposition. */
export async function metricValue(
  metrics: PromMetrics,
  name: string,
  labels: Record<string, string>,
): Promise<number | undefined> {
  const metric = await metrics.registry.getSingleMetric(name)?.get();
  const sample = metric?.values.find((v) =>
    Object.entries(labels).every(([k, value]) => String(v.labels[k]) === value),
  );
  return sample?.value;
}
