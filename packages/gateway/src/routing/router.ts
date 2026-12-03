import type { ModelConfig, ModelTarget, ResilienceConfig } from '../config/index.js';
import {
  sleep,
  type ChatChunk,
  type ChatRequest,
  type ChatResponse,
  type Clock,
  type RandomSource,
} from '../domain/index.js';
import { GatewayError, UpstreamError, type ErrorCode, type UpstreamErrorKind } from '../errors.js';
import type { Metrics, Tracer } from '../observability/index.js';
import type { CallContext, Provider, ProviderRegistry } from '../providers/index.js';
import { backoffDelay } from './backoff.js';
import {
  createCircuitBreaker,
  type CircuitBreaker,
  type CircuitPermit,
} from './circuit-breaker.js';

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
  /** The adapter's error message: operator-facing, never contains prompt or completion text. */
  detail?: string;
}

/** One attempt in flight: its abort controller, timeout and permit can outlive `attempt` for streams. */
interface Attempt {
  provider: Provider;
  target: ModelTarget;
  permit: CircuitPermit;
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

type AttemptCall<T> = (attempt: Attempt) => Promise<T>;

/** How an attempt ended, from the breaker's and the metrics' point of view. */
type AttemptOutcome = 'success' | UpstreamError | 'no_verdict';

class AttemptTimeout extends Error {
  constructor() {
    super('upstream attempt timed out');
    this.name = 'AttemptTimeout';
  }
}

/** The target's circuit was open before any attempt could be made. */
class CircuitOpen extends Error {
  constructor() {
    super('circuit open');
    this.name = 'CircuitOpen';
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
    return this.route(alias, ctx, true, async (attempt) => {
      try {
        return await attempt.provider.chat(
          { ...req, model: attempt.target.model },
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
    // A stream's verdict for the breaker and the attempt metric is known only when it ends, so
    // `route` leaves a successful attempt unsettled and `continueStream` settles it.
    const routed = await this.route(alias, ctx, false, async (attempt) => {
      const stream = attempt.provider.chatStream(
        { ...req, model: attempt.target.model },
        { signal: attempt.signal, requestId: ctx.requestId },
      );
      const iterator = stream[Symbol.asyncIterator]();
      try {
        const first = await iterator.next();
        // The time-to-first-chunk bound is met. The idle timer is armed only while waiting on
        // the upstream, never while the consumer is busy, so a slow consumer cannot time out.
        attempt.disarmTimeout();
        return { iterator, first, attempt } satisfies FirstChunk;
      } catch (error) {
        attempt.disarmTimeout();
        await iterator.return?.().catch(() => undefined);
        throw error;
      }
    });
    return { ...routed, result: this.continueStream(routed.result, ctx) };
  }

  /**
   * Tries the alias' targets in order and returns the first success. A target is retried while
   * its failures are retryable, then the next target is tried unless the failure is not
   * fallback-eligible (a `client` error would fail everywhere).
   */
  private async route<T>(
    alias: string,
    ctx: CallContext,
    settleOnSuccess: boolean,
    call: AttemptCall<T>,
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
      try {
        const result = await this.attemptTarget(
          provider,
          target,
          ctx,
          counter,
          settleOnSuccess,
          call,
        );
        return {
          result,
          providerId: provider.id,
          upstreamModel: target.model,
          attempts: counter.attempts,
        };
      } catch (error) {
        if (error instanceof CircuitOpen) {
          failures.push({ provider: provider.id, model: target.model, kind: 'circuit_open' });
          this.options.metrics.countUpstreamAttempt({
            provider: provider.id,
            outcome: 'circuit_open',
          });
          continue;
        }
        if (!(error instanceof UpstreamError)) throw error;
        failures.push(targetFailure(provider.id, target.model, error));
        if (!error.fallbackEligible) break;
      }
    }
    throw exhausted(failures, counter.attempts);
  }

  /**
   * Attempts one target up to `1 + maxRetries` times. Retries wait with full-jitter exponential
   * backoff (at least the upstream's `retry-after`, at most `backoffMaxMs`) and stop early when
   * the failure is not retryable, the client is gone, or the target's circuit has opened.
   */
  private async attemptTarget<T>(
    provider: Provider,
    target: ModelTarget,
    ctx: CallContext,
    counter: { attempts: number },
    settleOnSuccess: boolean,
    call: AttemptCall<T>,
  ): Promise<T> {
    const { resilience, clock, random } = this.options;
    let lastError: UpstreamError | undefined;
    for (let retry = 0; ; retry++) {
      const permit = this.breaker.tryAcquire(target);
      if (!permit) throw lastError ?? new CircuitOpen();
      counter.attempts += 1;
      try {
        return await this.attemptOnce(
          { provider, target, permit },
          ctx,
          counter.attempts,
          settleOnSuccess,
          call,
        );
      } catch (error) {
        if (!(error instanceof UpstreamError) || !error.retryable) throw error;
        if (retry >= resilience.maxRetries) throw error;
        lastError = error;
        // Rejects with the client's reason if it disconnects while we wait.
        await sleep(clock, backoffDelay(retry, resilience, random, error.retryAfterMs), ctx.signal);
      }
    }
  }

  /** One upstream call with its own timeout, span, metrics and circuit-breaker bookkeeping. */
  private attemptOnce<T>(
    { provider, target, permit }: Pick<Attempt, 'provider' | 'target' | 'permit'>,
    ctx: CallContext,
    attemptNumber: number,
    settleOnSuccess: boolean,
    call: AttemptCall<T>,
  ): Promise<T> {
    const attributes = {
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': provider.id,
      'gen_ai.request.model': target.model,
      'gateway.attempt': attemptNumber,
    };
    const name = `chat ${target.model}`;
    return this.options.tracer.inSpan(
      name,
      attributes,
      async (span) => {
        const attempt = this.startAttempt(provider, target, permit, ctx.signal);
        try {
          const result = await call(attempt);
          if (settleOnSuccess) this.settle(attempt, 'success');
          return result;
        } catch (error) {
          const failure = normalizeFailure(error, ctx.signal, attempt.signal);
          // Whatever the adapter left open under this attempt's signal is released now.
          attempt.controller.abort();
          this.settle(attempt, failure instanceof UpstreamError ? failure : 'no_verdict');
          if (failure instanceof UpstreamError) span.setAttributes({ 'error.type': failure.kind });
          throw failure;
        }
      },
      { kind: 'client' },
    );
  }

  /**
   * Reports an attempt's outcome. Client aborts, bugs and `client` errors are no verdict on the
   * target's health: they neither count towards opening the circuit nor close it, they only
   * free a half-open probe slot. `auth` and `not_found` do count: a target with a rejected
   * credential or an unknown model fails every request, so its circuit should open and stop
   * sending it traffic until a probe succeeds.
   */
  private settle(attempt: Attempt, outcome: AttemptOutcome): void {
    if (outcome === 'no_verdict') {
      attempt.permit.release();
      return;
    }
    const provider = attempt.provider.id;
    if (outcome === 'success') {
      attempt.permit.success();
      this.options.metrics.countUpstreamAttempt({ provider, outcome: 'success' });
      return;
    }
    if (outcome.countsAgainstTarget) attempt.permit.failure();
    else attempt.permit.release();
    this.options.metrics.countUpstreamAttempt({ provider, outcome: outcome.kind });
  }

  private startAttempt(
    provider: Provider,
    target: ModelTarget,
    permit: CircuitPermit,
    clientSignal: AbortSignal,
  ): Attempt {
    const controller = new AbortController();
    let cancelTimer: (() => void) | undefined;
    const attempt: Attempt = {
      provider,
      target,
      permit,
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
    ctx: CallContext,
  ): AsyncGenerator<ChatChunk> {
    let completed = false;
    let settled = false;
    try {
      let next = first;
      while (!next.done) {
        yield next.value;
        attempt.armTimeout();
        try {
          next = await iterator.next();
        } catch (error) {
          const failure = normalizeFailure(error, ctx.signal, attempt.signal);
          if (!(failure instanceof UpstreamError)) throw failure;
          settled = true;
          this.settle(attempt, failure);
          const code = upstreamErrorCode([failure.kind]);
          const cause = targetFailure(attempt.provider.id, attempt.target.model, failure);
          throw new GatewayError(code, UPSTREAM_MESSAGES[code], { cause: [cause] });
        } finally {
          attempt.disarmTimeout();
        }
      }
      completed = true;
      settled = true;
      this.settle(attempt, 'success');
    } finally {
      attempt.disarmTimeout();
      // The consumer stopped early (client disconnect), the client aborted, or a bug surfaced.
      if (!settled) this.settle(attempt, 'no_verdict');
      if (!completed) {
        attempt.controller.abort();
        await iterator.return?.().catch(() => undefined);
      }
    }
  }
}

function targetFailure(provider: string, model: string, error: UpstreamError): TargetFailure {
  return {
    provider,
    model,
    kind: error.kind,
    ...(error.status === undefined ? {} : { status: error.status }),
    detail: error.message,
  };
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
