import { ApiKeyAuthenticator } from './auth/index.js';
import type { Env, GatewayConfig } from './config/index.js';
import { systemClock, systemRandom, type Clock, type RandomSource } from './domain/index.js';
import {
  InMemoryQuotaStore,
  InMemoryRateLimiter,
  type QuotaStore,
  type RateLimiter,
} from './limits/index.js';
import {
  NoopTracer,
  PromMetrics,
  createLogger,
  type Logger,
  type Metrics,
  type Tracer,
} from './observability/index.js';
import {
  ContentFilterModule,
  MaskingModule,
  Pipeline,
  TemplatingModule,
} from './pipeline/index.js';
import { createProviderRegistry } from './providers/index.js';
import { ModelRouter, type Router } from './routing/index.js';

/** Readiness flag flipped at shutdown so load balancers stop routing traffic here. */
export class Readiness {
  private draining = false;

  get ready(): boolean {
    return !this.draining;
  }

  startDraining(): void {
    this.draining = true;
  }
}

/** Everything `buildApp` needs. Tests construct it with `buildDeps` and override parts. */
export interface GatewayDeps {
  config: GatewayConfig;
  logger: Logger;
  metrics: Metrics;
  tracer: Tracer;
  clock: Clock;
  authenticator: ApiKeyAuthenticator;
  rateLimiter: RateLimiter;
  quotaStore: QuotaStore;
  pipeline: Pipeline;
  router: Router;
  readiness: Readiness;
}

export interface BuildDepsOptions {
  /** Source of provider credentials. Defaults to `process.env`. */
  env?: Env;
  clock?: Clock;
  random?: RandomSource;
  fetch?: typeof globalThis.fetch;
  logger?: Logger;
  metrics?: Metrics;
  tracer?: Tracer;
}

/** Wires the concrete implementations. Pure apart from reading `options.env`; starts nothing. */
export function buildDeps(config: GatewayConfig, options: BuildDepsOptions = {}): GatewayDeps {
  const clock = options.clock ?? systemClock;
  const random = options.random ?? systemRandom;
  const logger = options.logger ?? createLogger();
  const metrics = options.metrics ?? new PromMetrics({ collectProcessMetrics: true });
  const tracer = options.tracer ?? new NoopTracer();

  const providers = createProviderRegistry(config.providers, {
    env: options.env ?? process.env,
    clock,
    random,
    fetch: options.fetch ?? globalThis.fetch,
  });

  // Inbound order; the output stage runs in reverse (output filter, then unmasking).
  const pipeline = new Pipeline(
    [
      new TemplatingModule(config.templates),
      new MaskingModule(metrics),
      new ContentFilterModule(config.contentFilter.rules, { metrics, logger }),
    ],
    tracer,
  );

  return {
    config,
    logger,
    metrics,
    tracer,
    clock,
    authenticator: new ApiKeyAuthenticator(config.tenants),
    rateLimiter: new InMemoryRateLimiter(clock),
    quotaStore: new InMemoryQuotaStore(clock),
    pipeline,
    router: new ModelRouter({
      models: config.models,
      providers,
      resilience: config.resilience,
      clock,
      random,
      metrics,
      tracer,
    }),
    readiness: new Readiness(),
  };
}
