/**
 * Starts the real gateway in-process on 127.0.0.1:0, wired like production apart from an injected
 * clock, a fixed random source and a silent logger.
 */
import type { AddressInfo } from 'node:net';
import { buildApp } from '@genai-gateway/server/src/app.js';
import { hashApiKey } from '@genai-gateway/server/src/auth/index.js';
import { parseConfig } from '@genai-gateway/server/src/config/index.js';
import { buildDeps, type GatewayDeps } from '@genai-gateway/server/src/container.js';
import type {
  ChatChunk,
  ChatRequest,
  ChatResponse,
} from '@genai-gateway/server/src/domain/index.js';
import { createLogger, PromMetrics } from '@genai-gateway/server/src/observability/index.js';
import {
  ProviderRegistry,
  type CallContext,
  type Provider,
} from '@genai-gateway/server/src/providers/index.js';
import { ModelRouter } from '@genai-gateway/server/src/routing/index.js';
import { ManualClock } from './clock.js';

export const DEMO_KEY = 'gk_sdk_test_demo_key';
/** Two requests per minute. */
export const LIMITED_KEY = 'gk_sdk_test_limited_key';
/** A daily quota of 10 tokens. */
export const FRUGAL_KEY = 'gk_sdk_test_frugal_key';

const PRIVATE_KEY_RULE = 'BEGIN (RSA|EC|OPENSSH) PRIVATE KEY';

export function rawConfig(): Record<string, unknown> {
  return {
    server: { port: 0, bodyLimitBytes: 4096 },
    providers: [
      { id: 'mock', type: 'mock' },
      { id: 'mock-server-error', type: 'mock', failRate: 1, failWith: 'server' },
      { id: 'mock-network', type: 'mock', failRate: 1, failWith: 'network' },
      { id: 'mock-timeout', type: 'mock', failRate: 1, failWith: 'timeout' },
      { id: 'mock-midstream', type: 'mock', streamFailAfterChunks: 10 },
    ],
    models: [
      { alias: 'default', targets: [{ provider: 'mock', model: 'mock-1' }] },
      {
        alias: 'resilient',
        targets: [
          { provider: 'mock-server-error', model: 'flaky-1' },
          { provider: 'mock', model: 'mock-1' },
        ],
      },
      { alias: 'broken', targets: [{ provider: 'mock-server-error', model: 'bad-1' }] },
      { alias: 'down', targets: [{ provider: 'mock-network', model: 'down-1' }] },
      { alias: 'slow', targets: [{ provider: 'mock-timeout', model: 'slow-1' }] },
      { alias: 'midstream', targets: [{ provider: 'mock-midstream', model: 'mid-1' }] },
      { alias: 'hidden', targets: [{ provider: 'mock', model: 'mock-1' }] },
    ],
    // One gateway attempt per target and a breaker that never opens keep error codes stable no
    // matter how often the SDK retries.
    resilience: { maxRetries: 0, circuit: { failureThreshold: 1000 } },
    templates: [
      {
        id: 'summarize',
        messages: [
          { role: 'system', content: 'You summarize text.' },
          { role: 'user', content: 'Summarize: {{text}}' },
        ],
      },
    ],
    contentFilter: {
      rules: [
        {
          id: 'no-secrets',
          pattern: PRIVATE_KEY_RULE,
          flags: 'i',
          action: 'block',
          applyTo: 'both',
        },
      ],
    },
    tenants: [
      {
        id: 'demo',
        name: 'Demo',
        apiKeyHashes: [hashApiKey(DEMO_KEY)],
        allowedModels: ['default', 'resilient', 'broken', 'down', 'slow', 'midstream'],
        rateLimit: { requestsPerMinute: 1000 },
        quota: { tokensPerDay: 1_000_000 },
      },
      {
        id: 'limited',
        name: 'Limited',
        apiKeyHashes: [hashApiKey(LIMITED_KEY)],
        allowedModels: ['default'],
        rateLimit: { requestsPerMinute: 2 },
        quota: { tokensPerDay: 1_000_000 },
      },
      {
        id: 'frugal',
        name: 'Frugal',
        apiKeyHashes: [hashApiKey(FRUGAL_KEY)],
        allowedModels: ['default'],
        rateLimit: { requestsPerMinute: 1000 },
        quota: { tokensPerDay: 10 },
      },
    ],
  };
}

export interface RunningGateway {
  /** Base URL for the SDK, e.g. `http://127.0.0.1:53211`. */
  url: string;
  clock: ManualClock;
  deps: GatewayDeps;
  close(): Promise<void>;
}

export interface StartOptions {
  clock?: ManualClock;
  /** Serves every alias's `mock` targets with this provider instead of the mock. */
  provider?: Provider;
  customize?: (deps: GatewayDeps) => GatewayDeps;
}

export async function startGateway(options: StartOptions = {}): Promise<RunningGateway> {
  const clock = options.clock ?? new ManualClock();
  const config = parseConfig(rawConfig(), {});
  let deps = buildDeps(config, {
    env: {},
    clock,
    random: () => 0,
    metrics: new PromMetrics(),
    logger: createLogger({ level: 'silent' }),
  });
  const { provider } = options;
  if (provider) {
    deps = {
      ...deps,
      router: new ModelRouter({
        models: config.models,
        providers: new ProviderRegistry([provider]),
        resilience: config.resilience,
        clock,
        random: () => 0,
        metrics: deps.metrics,
        tracer: deps.tracer,
      }),
    };
  }
  if (options.customize) deps = options.customize(deps);
  const app = buildApp(deps);
  await app.listen({ host: '127.0.0.1', port: 0 });
  const { port } = app.server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    clock,
    deps,
    close: async () => {
      await app.close();
      await deps.close();
    },
  };
}

/**
 * Longer than the content filter's streaming hold-back (32 characters), so the gateway delivers
 * part of it before the provider stalls.
 */
export const LONG_DELTA = 'A first delta that is longer than the output filter hold-back window. ';

/**
 * A provider (registered as `mock`) that streams its deltas and then hangs until the gateway
 * aborts the call, recording the abort. Non-streamed calls hang from the start.
 */
export class StallingProvider implements Provider {
  readonly id = 'mock';
  readonly aborted: Promise<unknown>;
  readonly called: Promise<void>;
  private resolveAborted!: (reason: unknown) => void;
  private resolveCalled!: () => void;

  constructor(private readonly deltas: readonly string[] = [LONG_DELTA]) {
    this.aborted = new Promise((resolve) => {
      this.resolveAborted = resolve;
    });
    this.called = new Promise((resolve) => {
      this.resolveCalled = resolve;
    });
  }

  chat(_req: ChatRequest, ctx: CallContext): Promise<ChatResponse> {
    this.resolveCalled();
    return this.stall(ctx.signal);
  }

  async *chatStream(_req: ChatRequest, ctx: CallContext): AsyncIterable<ChatChunk> {
    this.resolveCalled();
    for (const content of this.deltas) yield { type: 'delta', content };
    await this.stall(ctx.signal);
  }

  private stall(signal: AbortSignal): Promise<never> {
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        this.resolveAborted(signal.reason);
        reject(signal.reason as Error);
      });
    });
  }
}

/** A provider with a bug: it throws something that is not an upstream error. */
export class BuggyProvider implements Provider {
  readonly id = 'mock';

  chat(): Promise<ChatResponse> {
    return Promise.reject(new TypeError('provider bug'));
  }

  // eslint-disable-next-line require-yield -- fails before producing anything
  async *chatStream(): AsyncIterable<ChatChunk> {
    await Promise.resolve();
    throw new TypeError('provider bug');
  }
}
