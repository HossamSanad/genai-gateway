import { ApiKeyAuthenticator } from './auth/index.js';
import { ConfigError, type Env, type GatewayConfig } from './config/index.js';
import { systemClock, systemRandom, type Clock, type RandomSource } from './domain/index.js';
import { CLIENT_CLOSED_STATUS, ERROR_CODES, UPSTREAM_ERROR_KINDS } from './errors.js';
import {
  GuardedQuotaStore,
  GuardedRateLimiter,
  InMemoryQuotaStore,
  InMemoryRateLimiter,
  RedisLimitsConnection,
  RedisQuotaStore,
  RedisRateLimiter,
  StoreErrorReporter,
  type QuotaStore,
  type RateLimiter,
} from './limits/index.js';
import {
  LIMITS_STORE_OPS,
  NoopTracer,
  PromMetrics,
  createLogger,
  createOtlpTracer,
  readBuildInfo,
  withTracePropagation,
  type FilterStage,
  type KnownSeries,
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
import { ServerLifecycle } from './shutdown.js';

/** A dependency that must be healthy before this replica takes traffic. */
export interface ReadinessCheck {
  readonly name: string;
  /** Whether this check lets the replica be ready. */
  ready(): boolean;
  /** Current state for the `/readyz` body, e.g. `up` or `down`. */
  state(): string;
}

export interface ReadinessReport {
  status: 'ready' | 'starting' | 'shutting_down';
  checks: Record<string, string>;
}

/**
 * Readiness: `shutting_down` from the stop signal on (see `ServerLifecycle`), so load balancers
 * stop routing here, and otherwise gated by checks.
 */
export class Readiness {
  private readonly checks: ReadinessCheck[] = [];

  constructor(private readonly lifecycle: ServerLifecycle) {}

  get ready(): boolean {
    return this.report().status === 'ready';
  }

  addCheck(check: ReadinessCheck): void {
    this.checks.push(check);
  }

  report(): ReadinessReport {
    const checks = Object.fromEntries(this.checks.map((c) => [c.name, c.state()]));
    if (this.lifecycle.stopping) return { status: 'shutting_down', checks };
    return { status: this.checks.every((c) => c.ready()) ? 'ready' : 'starting', checks };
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
  /** Shutdown phase, shared by readiness, the request hooks and the shutdown sequence. */
  lifecycle: ServerLifecycle;
  /** Opens connections (the limit store). Never throws: an unreachable store is retried. */
  start(): Promise<void>;
  /** Closes connections and flushes buffered telemetry. Called after the server has closed. */
  close(): Promise<void>;
}

export interface BuildDepsOptions {
  /** Source of provider credentials, the Redis URL and OTEL_* settings. Defaults to `process.env`. */
  env?: Env;
  clock?: Clock;
  random?: RandomSource;
  fetch?: typeof globalThis.fetch;
  logger?: Logger;
  metrics?: Metrics;
  tracer?: Tracer;
}

interface Limits {
  rateLimiter: RateLimiter;
  quotaStore: QuotaStore;
  connection?: RedisLimitsConnection;
}

function createLimits(
  config: GatewayConfig,
  deps: { env: Env; clock: Clock; metrics: Metrics; logger: Logger },
): Limits {
  const { limits } = config;
  if (limits.store === 'memory' || !limits.redis) {
    return {
      rateLimiter: new InMemoryRateLimiter(deps.clock),
      quotaStore: new InMemoryQuotaStore(deps.clock),
    };
  }
  const redisConfig = limits.redis;
  const url = deps.env[redisConfig.urlEnv];
  if (!url) {
    throw new ConfigError('environment', [
      `limits.redis.urlEnv: environment variable ${redisConfig.urlEnv} is not set`,
    ]);
  }
  const reporter = new StoreErrorReporter(deps);
  const connection = new RedisLimitsConnection(url, redisConfig, {
    onError: (error) => {
      reporter.report('connection', error);
    },
  });
  return {
    connection,
    rateLimiter: new GuardedRateLimiter(
      new RedisRateLimiter(connection.redis, redisConfig.keyPrefix),
      limits.onStoreError.rateLimit,
      reporter,
    ),
    quotaStore: new GuardedQuotaStore(
      new RedisQuotaStore(connection.redis, redisConfig.keyPrefix, deps.clock),
      limits.onStoreError.quota,
      reporter,
      deps.clock,
    ),
  };
}

/**
 * Every label combination that is known from config and code before the first request, so the
 * counters can start at 0. Deliberately not `gateway_chat_requests_total`: its labels are the
 * product of tenants, models, providers and outcomes, which can be large; the alerts and SLOs use
 * `gateway_http_requests_total` instead.
 */
export function knownSeries(config: GatewayConfig): KnownSeries {
  const stages: Record<'input' | 'output' | 'both', FilterStage[]> = {
    input: ['input'],
    output: ['output'],
    both: ['input', 'output'],
  };
  const errorStatuses = Object.values(ERROR_CODES).map((entry) => entry.status);
  return {
    httpRoutes: [
      { route: '/v1/chat/completions', method: 'POST' },
      { route: '/v1/models', method: 'GET' },
    ],
    httpStatuses: [...new Set([200, CLIENT_CLOSED_STATUS, ...errorStatuses])].sort((a, b) => a - b),
    providers: config.providers.map((provider) => provider.id),
    upstreamOutcomes: ['success', ...UPSTREAM_ERROR_KINDS, 'circuit_open'],
    targets: config.models.flatMap((model) =>
      model.targets.map(({ provider, model: upstream }) => ({ provider, model: upstream })),
    ),
    tenants: config.tenants.map((tenant) => tenant.id),
    contentFilterRules: config.contentFilter.rules.map((rule) => ({
      rule: rule.id,
      action: rule.action,
      stages: stages[rule.applyTo],
    })),
    piiEntities: ['email', 'phone', 'iban', 'card'],
    modelProviders: [
      ...new Map(
        config.models.flatMap((model) =>
          model.targets.map(
            ({ provider }) =>
              [`${model.alias}\0${provider}`, { model: model.alias, provider }] as const,
          ),
        ),
      ).values(),
    ],
    limitsStoreOps: config.limits.store === 'redis' ? LIMITS_STORE_OPS : [],
  };
}

/** Wires the concrete implementations. Pure apart from reading `options.env`; starts nothing. */
export function buildDeps(config: GatewayConfig, options: BuildDepsOptions = {}): GatewayDeps {
  const env = options.env ?? process.env;
  const clock = options.clock ?? systemClock;
  const random = options.random ?? systemRandom;
  const logger = options.logger ?? createLogger();
  const buildInfo = readBuildInfo(env);
  const metrics = options.metrics ?? new PromMetrics({ collectProcessMetrics: true, buildInfo });
  metrics.initialise(knownSeries(config));
  const otlpTracer =
    options.tracer === undefined &&
    (env.OTEL_EXPORTER_OTLP_ENDPOINT ?? env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT)
      ? createOtlpTracer(env, buildInfo, {
          trustIncomingContext: config.tracing.trustIncomingContext,
        })
      : undefined;
  const tracer = options.tracer ?? otlpTracer ?? new NoopTracer();

  const providers = createProviderRegistry(config.providers, {
    env,
    clock,
    random,
    fetch: withTracePropagation(options.fetch ?? globalThis.fetch, tracer),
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

  const limits = createLimits(config, { env, clock, metrics, logger });
  const lifecycle = new ServerLifecycle();
  const readiness = new Readiness(lifecycle);
  const connection = limits.connection;
  if (connection) {
    // Gate only on "reachable once since start": that stops a rollout whose new replicas cannot
    // reach Redis (bad URL, network policy). A later outage hits every replica alike, so failing
    // readiness then would take the whole fleet out of rotation; onStoreError decides instead.
    readiness.addCheck({
      name: 'limitsStore',
      ready: () => connection.everReachable,
      state: () => (connection.connected ? 'up' : 'down'),
    });
  }

  return {
    config,
    logger,
    metrics,
    tracer,
    clock,
    authenticator: new ApiKeyAuthenticator(config.tenants),
    rateLimiter: limits.rateLimiter,
    quotaStore: limits.quotaStore,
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
    readiness,
    lifecycle,
    start: async () => {
      if (connection && !(await connection.connect())) {
        logger.warn('limit store unreachable at startup; retrying in the background');
      }
    },
    close: async () => {
      await Promise.all([connection?.close(), otlpTracer?.shutdown()]);
    },
  };
}
