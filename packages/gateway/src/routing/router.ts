import type { ModelConfig, ModelTarget, ResilienceConfig } from '../config/index.js';
import type { ChatChunk, ChatRequest, ChatResponse, Clock, RandomSource } from '../domain/index.js';
import { GatewayError, UpstreamError, type ErrorCode, type UpstreamErrorKind } from '../errors.js';
import type { Metrics, Tracer } from '../observability/index.js';
import type { CallContext, Provider, ProviderRegistry } from '../providers/index.js';
import { createCircuitBreaker, type CircuitBreaker } from './circuit-breaker.js';

export interface RouteMetadata {
  /** Id of the provider that produced the result. */
  providerId: string;
  /** Upstream model id of the target that produced the result. */
  upstreamModel: string;
  /** Upstream calls made for this request, including failed ones and retries. */
  attempts: number;
}

export interface RoutedResult<T> extends RouteMetadata {
  result: T;
}

export interface Router {
  hasAlias(alias: string): boolean;
  /** Resolves `alias` to its targets and returns the first successful response. */
  chat(alias: string, req: ChatRequest, ctx: CallContext): Promise<RoutedResult<ChatResponse>>;
  /**
   * Like `chat`, but resolves only once the first chunk has arrived, so that retry and fallback
   * remain possible until then. A failure after that ends the returned stream with a
   * GatewayError (`upstream_*`).
   */
  chatStream(
    alias: string,
    req: ChatRequest,
    ctx: CallContext,
  ): Promise<RoutedResult<AsyncIterable<ChatChunk>>>;
}

export interface RouterOptions {
  models: readonly ModelConfig[];
  providers: ProviderRegistry;
  resilience: ResilienceConfig;
  clock: Clock;
  /** Used for backoff jitter. */
  random: RandomSource;
  metrics: Metrics;
  tracer: Tracer;
  /** Defaults to `createCircuitBreaker(resilience.circuit, ...)`. */
  circuitBreaker?: CircuitBreaker;
}

type FailureKind = UpstreamErrorKind | 'circuit_open';

/** Safe-to-log summary of a failed target, attached as the `cause` of the routing error. */
export interface TargetFailure {
  provider: string;
  model: string;
  kind: FailureKind;
  status?: number;
}

/** One attempt in flight: its abort controller and timeout can outlive `attempt` for streams. */
interface Attempt {
  signal: AbortSignal;
  controller: AbortController;
  /** (Re)arms the attempt timeout. */
  armTimeout(): void;
  disarmTimeout(): void;
}

interface FirstChunk {
  iterator: AsyncIterator<ChatChunk>;
  first: IteratorResult<ChatChunk>;
  attempt: Attempt;
}

class AttemptTimeout extends Error {
  constructor() {
    super('upstream attempt timed out');
    this.name = 'AttemptTimeout';
  }
}

type UpstreamErrorCode = Extract<ErrorCode, `upstream_${string}`>;

const UPSTREAM_MESSAGES: Record<UpstreamErrorCode, string> = {
  upstream_error: 'The upstream provider returned an error.',
  upstream_unavailable: 'No upstream provider is currently available.',
  upstream_timeout: 'The upstream provider did not respond in time.',
};

export class ModelRouter implements Router {
  private readonly targetsByAlias: ReadonlyMap<string, readonly ModelTarget[]>;
  private readonly breaker: CircuitBreaker;

  constructor(private readonly options: RouterOptions) {
    this.targetsByAlias = new Map(options.models.map((model) => [model.alias, model.targets]));
    this.breaker =
      options.circuitBreaker ??
      createCircuitBreaker(options.resilience.circuit, {
        clock: options.clock,
        metrics: options.metrics,
      });
  }

  hasAlias(alias: string): boolean {
    return this.targetsByAlias.has(alias);
  }

  async chat(
    alias: string,
    req: ChatRequest,
    ctx: CallContext,
  ): Promise<RoutedResult<ChatResponse>> {
    return this.route(alias, ctx, async (provider, target, attempt) => {
      try {
        return await provider.chat(
          { ...req, model: target.model },
          { signal: attempt.signal, requestId: ctx.requestId },
        );
      } finally {
        attempt.disarmTimeout();
      }
    });
  }

  async chatStream(
    alias: string,
    req: ChatRequest,
    ctx: CallContext,
  ): Promise<RoutedResult<AsyncIterable<ChatChunk>>> {
    const routed = await this.route(alias, ctx, async (provider, target, attempt) => {
      const stream = provider.chatStream(
        { ...req, model: target.model },
        { signal: attempt.signal, requestId: ctx.requestId },
      );
      const iterator = stream[Symbol.asyncIterator]();
      try {
        const first = await iterator.next();
        return { iterator, first, attempt } satisfies FirstChunk;
      } catch (error) {
        attempt.disarmTimeout();
        await iterator.return?.().catch(() => undefined);
        throw error;
      }
    });
    const target = { provider: routed.providerId, model: routed.upstreamModel };
    return { ...routed, result: this.continueStream(routed.result, target, ctx) };
  }

  /**
   * Tries the alias' targets in order and returns the first success. Retryable failures fall back
   * to the next target; a `client` failure stops immediately because it would fail everywhere.
   */
  private async route<T>(
    alias: string,
    ctx: CallContext,
    call: (provider: Provider, target: ModelTarget, attempt: Attempt) => Promise<T>,
  ): Promise<RoutedResult<T>> {
    const targets = this.targetsByAlias.get(alias);
    if (!targets) {
      throw new GatewayError('model_not_found', `Model "${alias}" does not exist.`);
    }
    const failures: TargetFailure[] = [];
    const counter = { attempts: 0 };
    for (const target of targets) {
      const provider = this.options.providers.get(target.provider);
      if (!provider) {
        throw new Error(`Provider "${target.provider}" is not registered`);
      }
      if (!this.breaker.tryAcquire(target)) {
        failures.push({ provider: provider.id, model: target.model, kind: 'circuit_open' });
        this.options.metrics.countUpstreamAttempt({
          provider: provider.id,
          outcome: 'circuit_open',
        });
        continue;
      }
      try {
        const result = await this.attemptTarget(provider, target, ctx, counter, call);
        return {
          result,
          providerId: provider.id,
          upstreamModel: target.model,
          attempts: counter.attempts,
        };
      } catch (error) {
        if (!(error instanceof UpstreamError)) throw error;
        failures.push({
          provider: provider.id,
          model: target.model,
          kind: error.kind,
          ...(error.status === undefined ? {} : { status: error.status }),
        });
        if (!error.retryable) break;
      }
    }
    throw exhausted(failures, counter.attempts);
  }

  // HANDOFF(routing): retry the same target on retryable UpstreamError kinds with exponential
  // backoff and full jitter (this.options.random), honouring `retryAfterMs`, up to
  // `resilience.maxRetries`, waiting with `sleep(this.options.clock, ms, ctx.signal)`.
  // Phase 1 makes exactly one attempt per target.
  private async attemptTarget<T>(
    provider: Provider,
    target: ModelTarget,
    ctx: CallContext,
    counter: { attempts: number },
    call: (provider: Provider, target: ModelTarget, attempt: Attempt) => Promise<T>,
  ): Promise<T> {
    counter.attempts += 1;
    return this.attemptOnce(provider, target, ctx, counter.attempts, call);
  }

  /** One upstream call with its own timeout, span, metrics and circuit-breaker bookkeeping. */
  private attemptOnce<T>(
    provider: Provider,
    target: ModelTarget,
    ctx: CallContext,
    attemptNumber: number,
    call: (provider: Provider, target: ModelTarget, attempt: Attempt) => Promise<T>,
  ): Promise<T> {
    const attributes = {
      'gen_ai.system': provider.id,
      'gen_ai.request.model': target.model,
      'gateway.attempt': attemptNumber,
    };
    return this.options.tracer.inSpan('gen_ai.upstream.attempt', attributes, async (span) => {
      const attempt = this.startAttempt(ctx.signal);
      try {
        const result = await call(provider, target, attempt);
        this.breaker.onSuccess(target);
        this.options.metrics.countUpstreamAttempt({ provider: provider.id, outcome: 'success' });
        return result;
      } catch (error) {
        const failure = normalizeFailure(error, ctx.signal, attempt.signal);
        if (failure instanceof UpstreamError) {
          this.breaker.onFailure(target);
          this.options.metrics.countUpstreamAttempt({
            provider: provider.id,
            outcome: failure.kind,
          });
          span.setAttributes({ 'error.type': failure.kind });
        }
        throw failure;
      }
    });
  }

  private startAttempt(clientSignal: AbortSignal): Attempt {
    const controller = new AbortController();
    let cancelTimer: (() => void) | undefined;
    const attempt: Attempt = {
      signal: AbortSignal.any([clientSignal, controller.signal]),
      controller,
      armTimeout: () => {
        cancelTimer?.();
        cancelTimer = this.options.clock.setTimeout(() => {
          controller.abort(new AttemptTimeout());
        }, this.options.resilience.timeoutMs);
      },
      disarmTimeout: () => {
        cancelTimer?.();
        cancelTimer = undefined;
      },
    };
    attempt.armTimeout();
    return attempt;
  }

  /**
   * Re-yields the stream after its first chunk. From here on the attempt timeout acts as an idle
   * timeout between chunks, and a failure can no longer fall back: it ends the stream with a
   * GatewayError that the route turns into an SSE error event.
   */
  private async *continueStream(
    { iterator, first, attempt }: FirstChunk,
    target: ModelTarget,
    ctx: CallContext,
  ): AsyncGenerator<ChatChunk> {
    let completed = false;
    try {
      let next = first;
      while (!next.done) {
        attempt.disarmTimeout();
        yield next.value;
        attempt.armTimeout();
        try {
          next = await iterator.next();
        } catch (error) {
          const failure = normalizeFailure(error, ctx.signal, attempt.signal);
          if (!(failure instanceof UpstreamError)) throw failure;
          this.breaker.onFailure(target);
          this.options.metrics.countUpstreamAttempt({
            provider: target.provider,
            outcome: failure.kind,
          });
          const code = upstreamErrorCode([failure.kind]);
          const cause: TargetFailure = { ...target, kind: failure.kind };
          throw new GatewayError(code, UPSTREAM_MESSAGES[code], { cause: [cause] });
        }
      }
      completed = true;
    } finally {
      attempt.disarmTimeout();
      if (!completed) {
        // The consumer stopped early (client disconnect) or the upstream failed: release it.
        attempt.controller.abort();
        await iterator.return?.().catch(() => undefined);
      }
    }
  }
}

/**
 * Classifies a failed attempt. A client abort is passed through untouched (it is not an
 * upstream failure); our own timeout becomes `UpstreamError('timeout')`.
 */
function normalizeFailure(
  error: unknown,
  clientSignal: AbortSignal,
  attemptSignal: AbortSignal,
): unknown {
  if (clientSignal.aborted) return clientSignal.reason;
  if (attemptSignal.aborted && attemptSignal.reason instanceof AttemptTimeout) {
    return new UpstreamError('timeout', 'upstream attempt timed out', { cause: error });
  }
  return error;
}

function upstreamErrorCode(failures: readonly FailureKind[]): UpstreamErrorCode {
  if (failures.length > 0 && failures.every((kind) => kind === 'timeout')) {
    return 'upstream_timeout';
  }
  if (failures.every((kind) => kind === 'network' || kind === 'circuit_open')) {
    return 'upstream_unavailable';
  }
  return 'upstream_error';
}

function exhausted(failures: readonly TargetFailure[], attempts: number): GatewayError {
  const code = upstreamErrorCode(failures.map((failure) => failure.kind));
  return new GatewayError(code, UPSTREAM_MESSAGES[code], {
    headers: { 'x-gateway-attempts': String(attempts) },
    cause: failures,
  });
}
