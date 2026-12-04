import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import type { Usage } from '../domain/index.js';

export type CircuitStateValue = 'closed' | 'half_open' | 'open';
export type RateLimitReason = 'rate_limit' | 'quota';
export type FilterStage = 'input' | 'output';
/**
 * Where time to first token is measured: `upstream` when the first chunk arrives from the
 * provider, `client` when the first content leaves for the client, after the output pipeline
 * (the content filter holds text back). `client` is what callers experience.
 */
export type TtftStage = 'upstream' | 'client';
/** Limit-store operations, for `gateway_limits_store_errors_total{op}`. */
export type LimitsStoreOp =
  'rate_limit' | 'quota_check' | 'quota_reserve' | 'quota_settle' | 'connection';

export const LIMITS_STORE_OPS: readonly LimitsStoreOp[] = [
  'rate_limit',
  'quota_check',
  'quota_reserve',
  'quota_settle',
  'connection',
];

/**
 * Label values known before any traffic, from config and code. `initialise` creates these series
 * at 0 so that `rate()` and `increase()` see their first increment: a counter that appears only
 * when it first goes to 1 has no earlier sample, so its first event is invisible to them.
 */
export interface KnownSeries {
  /** API route templates with their method, and every status they can answer with. */
  httpRoutes: readonly { route: string; method: string }[];
  httpStatuses: readonly number[];
  /** Provider ids, and every outcome an upstream attempt can have. */
  providers: readonly string[];
  upstreamOutcomes: readonly string[];
  /** Every (provider, model) routing target; its circuit starts closed. */
  targets: readonly { provider: string; model: string }[];
  tenants: readonly string[];
  contentFilterRules: readonly {
    rule: string;
    action: 'block' | 'flag';
    stages: readonly FilterStage[];
  }[];
  piiEntities: readonly string[];
  /** Every (model alias, provider) pair a request can be served by. */
  modelProviders: readonly { model: string; provider: string }[];
  /** Empty with the in-memory limit store. */
  limitsStoreOps: readonly LimitsStoreOp[];
}

export interface BuildInfo {
  version: string;
  /** Source revision (git commit) or `unknown`. */
  revision: string;
}

/**
 * The gateway's metrics, one method per metric so call sites cannot misspell names or labels.
 * Metric names and labels are part of the public contract (dashboards and alerts depend on them).
 */
export interface Metrics {
  /** `gateway_http_requests_total` and `gateway_http_request_duration_seconds`. */
  observeHttpRequest(
    labels: { route: string; method: string; status: number },
    durationSeconds: number,
  ): void;
  /** `gateway_chat_requests_total`; `outcome` is `success` or an error code. */
  countChatRequest(labels: {
    tenant: string;
    model: string;
    provider: string;
    outcome: string;
  }): void;
  /** `gateway_chat_time_to_first_token_seconds`. */
  observeTimeToFirstToken(
    labels: { model: string; provider: string; stage: TtftStage },
    seconds: number,
  ): void;
  /** `gateway_tokens_total`, split into `type="prompt"` and `type="completion"`. */
  countTokens(labels: { tenant: string; model: string; provider: string }, usage: Usage): void;
  /**
   * `gateway_tool_calls_total`: tool calls the upstream generated. Never labelled with the tool
   * name, which is client-supplied and unbounded.
   */
  countToolCalls(labels: { model: string; provider: string }, count: number): void;
  /** `gateway_upstream_attempts_total`;`outcome` is `success`, an UpstreamError kind or `circuit_open`. */
  countUpstreamAttempt(labels: { provider: string; outcome: string }): void;
  /** `gateway_circuit_state` gauge: 0 closed, 1 half-open, 2 open. */
  setCircuitState(labels: { provider: string; model: string }, state: CircuitStateValue): void;
  /** `gateway_rate_limited_total`. */
  countRateLimited(labels: { tenant: string; reason: RateLimitReason }): void;
  /** `gateway_content_filter_total`. */
  countContentFilter(labels: { rule: string; action: 'block' | 'flag'; stage: FilterStage }): void;
  /** `gateway_pii_masked_total`. */
  countPiiMasked(labels: { entity: string }, count?: number): void;
  /** `gateway_limits_store_errors_total`: failed or timed-out limit-store operations. */
  countLimitsStoreError(labels: { op: LimitsStoreOp }): void;
  /** `gateway_http_requests_in_flight` gauge. */
  adjustRequestsInFlight(delta: 1 | -1): void;
  /** `gateway_chat_active_streams` gauge: SSE responses currently open. */
  adjustActiveStreams(delta: 1 | -1): void;

  /** Creates the known series at 0 (see `KnownSeries`). Called once at startup. */
  initialise(known: KnownSeries): void;

  readonly contentType: string;
  /** Prometheus text exposition of every registered metric. */
  render(): Promise<string>;
}

const CIRCUIT_STATE_VALUES: Record<CircuitStateValue, number> = {
  closed: 0,
  half_open: 1,
  open: 2,
};

export interface PromMetricsOptions {
  /** Also export Node.js process metrics (event loop lag, heap, ...). Off in tests. */
  collectProcessMetrics?: boolean;
  /** Exported as `gateway_build_info`. */
  buildInfo?: BuildInfo;
}

export class PromMetrics implements Metrics {
  readonly registry = new Registry();

  private readonly httpRequests: Counter<'route' | 'method' | 'status'>;
  private readonly httpDuration: Histogram<'route'>;
  private readonly chatRequests: Counter<'tenant' | 'model' | 'provider' | 'outcome'>;
  private readonly timeToFirstToken: Histogram<'model' | 'provider' | 'stage'>;
  private readonly tokens: Counter<'tenant' | 'model' | 'provider' | 'type'>;
  private readonly toolCalls: Counter<'model' | 'provider'>;
  private readonly upstreamAttempts: Counter<'provider' | 'outcome'>;
  private readonly circuitState: Gauge<'provider' | 'model'>;
  private readonly rateLimited: Counter<'tenant' | 'reason'>;
  private readonly contentFilter: Counter<'rule' | 'action' | 'stage'>;
  private readonly piiMasked: Counter<'entity'>;
  private readonly limitsStoreErrors: Counter<'op'>;
  private readonly requestsInFlight: Gauge;
  private readonly activeStreams: Gauge;

  constructor(options: PromMetricsOptions = {}) {
    const registers = [this.registry];
    if (options.collectProcessMetrics) {
      collectDefaultMetrics({ register: this.registry, prefix: 'gateway_' });
    }
    this.httpRequests = new Counter({
      name: 'gateway_http_requests_total',
      help: 'HTTP requests handled, by route template, method and status code.',
      labelNames: ['route', 'method', 'status'],
      registers,
    });
    this.httpDuration = new Histogram({
      name: 'gateway_http_request_duration_seconds',
      help: 'HTTP request duration in seconds, by route template.',
      labelNames: ['route'],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60],
      registers,
    });
    this.chatRequests = new Counter({
      name: 'gateway_chat_requests_total',
      help: 'Chat completion requests, by tenant, model alias, provider and outcome.',
      labelNames: ['tenant', 'model', 'provider', 'outcome'],
      registers,
    });
    this.timeToFirstToken = new Histogram({
      name: 'gateway_chat_time_to_first_token_seconds',
      help: 'Time from request start to the first streamed token, in seconds: when it arrives from the provider (stage="upstream") and when it leaves for the client after the output pipeline (stage="client").',
      labelNames: ['model', 'provider', 'stage'],
      buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 4, 8, 16, 32],
      registers,
    });
    this.tokens = new Counter({
      name: 'gateway_tokens_total',
      help: 'Tokens consumed, by tenant, model alias, provider and type (prompt or completion).',
      labelNames: ['tenant', 'model', 'provider', 'type'],
      registers,
    });
    this.toolCalls = new Counter({
      name: 'gateway_tool_calls_total',
      help: 'Tool calls generated by the upstream, by model alias and provider.',
      labelNames: ['model', 'provider'],
      registers,
    });
    this.upstreamAttempts = new Counter({
      name: 'gateway_upstream_attempts_total',
      help: 'Upstream call attempts, by provider and outcome.',
      labelNames: ['provider', 'outcome'],
      registers,
    });
    this.circuitState = new Gauge({
      name: 'gateway_circuit_state',
      help: 'Circuit breaker state per target: 0 closed, 1 half-open, 2 open.',
      labelNames: ['provider', 'model'],
      registers,
    });
    this.rateLimited = new Counter({
      name: 'gateway_rate_limited_total',
      help: 'Requests rejected by the rate limiter or the token quota.',
      labelNames: ['tenant', 'reason'],
      registers,
    });
    this.contentFilter = new Counter({
      name: 'gateway_content_filter_total',
      help: 'Content filter rule matches, by rule id, action and stage.',
      labelNames: ['rule', 'action', 'stage'],
      registers,
    });
    this.piiMasked = new Counter({
      name: 'gateway_pii_masked_total',
      help: 'PII values masked, by entity type.',
      labelNames: ['entity'],
      registers,
    });
    this.limitsStoreErrors = new Counter({
      name: 'gateway_limits_store_errors_total',
      help: 'Limit-store (rate limit / quota) operations that failed or timed out, by operation.',
      labelNames: ['op'],
      registers,
    });
    this.requestsInFlight = new Gauge({
      name: 'gateway_http_requests_in_flight',
      help: 'HTTP requests currently being handled.',
      registers,
    });
    this.activeStreams = new Gauge({
      name: 'gateway_chat_active_streams',
      help: 'Streaming chat completions currently open.',
      registers,
    });
    const buildInfo = new Gauge({
      name: 'gateway_build_info',
      help: 'Constant 1, labelled with the running build.',
      labelNames: ['version', 'revision', 'nodejs_version'],
      registers,
    });
    buildInfo.set(
      {
        version: options.buildInfo?.version ?? 'unknown',
        revision: options.buildInfo?.revision ?? 'unknown',
        nodejs_version: process.versions.node,
      },
      1,
    );
  }

  get contentType(): string {
    return this.registry.contentType;
  }

  observeHttpRequest(
    labels: { route: string; method: string; status: number },
    durationSeconds: number,
  ): void {
    this.httpRequests.inc({ ...labels, status: String(labels.status) });
    this.httpDuration.observe({ route: labels.route }, durationSeconds);
  }

  countChatRequest(labels: {
    tenant: string;
    model: string;
    provider: string;
    outcome: string;
  }): void {
    this.chatRequests.inc(labels);
  }

  observeTimeToFirstToken(
    labels: { model: string; provider: string; stage: TtftStage },
    seconds: number,
  ): void {
    this.timeToFirstToken.observe(labels, seconds);
  }

  countTokens(labels: { tenant: string; model: string; provider: string }, usage: Usage): void {
    this.tokens.inc({ ...labels, type: 'prompt' }, usage.promptTokens);
    this.tokens.inc({ ...labels, type: 'completion' }, usage.completionTokens);
  }

  countToolCalls(labels: { model: string; provider: string }, count: number): void {
    this.toolCalls.inc(labels, count);
  }

  countUpstreamAttempt(labels: { provider: string; outcome: string }): void {
    this.upstreamAttempts.inc(labels);
  }

  setCircuitState(labels: { provider: string; model: string }, state: CircuitStateValue): void {
    this.circuitState.set(labels, CIRCUIT_STATE_VALUES[state]);
  }

  countRateLimited(labels: { tenant: string; reason: RateLimitReason }): void {
    this.rateLimited.inc(labels);
  }

  countContentFilter(labels: { rule: string; action: 'block' | 'flag'; stage: FilterStage }): void {
    this.contentFilter.inc(labels);
  }

  countPiiMasked(labels: { entity: string }, count = 1): void {
    this.piiMasked.inc(labels, count);
  }

  countLimitsStoreError(labels: { op: LimitsStoreOp }): void {
    this.limitsStoreErrors.inc(labels);
  }

  adjustRequestsInFlight(delta: 1 | -1): void {
    this.requestsInFlight.inc(delta);
  }

  adjustActiveStreams(delta: 1 | -1): void {
    this.activeStreams.inc(delta);
  }

  initialise(known: KnownSeries): void {
    for (const { route, method } of known.httpRoutes) {
      for (const status of known.httpStatuses) {
        this.httpRequests.inc({ route, method, status: String(status) }, 0);
      }
    }
    for (const provider of known.providers) {
      for (const outcome of known.upstreamOutcomes)
        this.upstreamAttempts.inc({ provider, outcome }, 0);
    }
    for (const target of known.targets) this.circuitState.set(target, CIRCUIT_STATE_VALUES.closed);
    for (const tenant of known.tenants) {
      this.rateLimited.inc({ tenant, reason: 'rate_limit' }, 0);
      this.rateLimited.inc({ tenant, reason: 'quota' }, 0);
    }
    for (const { rule, action, stages } of known.contentFilterRules) {
      for (const stage of stages) this.contentFilter.inc({ rule, action, stage }, 0);
    }
    for (const entity of known.piiEntities) this.piiMasked.inc({ entity }, 0);
    for (const labels of known.modelProviders) this.toolCalls.inc(labels, 0);
    for (const op of known.limitsStoreOps) this.limitsStoreErrors.inc({ op }, 0);
  }

  render(): Promise<string> {
    return this.registry.metrics();
  }
}
