import { startTimer, type Clock } from './clock.js';
import { GatewayAbortError, GatewayError, GatewayTimeoutError } from './errors.js';

type AbortKind = 'timeout' | 'user' | 'released';

/** The reason this client aborts a fetch with, so that the resulting error can be classified. */
class AbortMarker {
  constructor(
    readonly kind: AbortKind,
    readonly cause?: unknown,
  ) {}
}

const noop = (): void => undefined;

/**
 * One HTTP attempt: its abort controller, the caller's signal linked into it, and its timeout.
 * Every way the attempt can be cut short aborts the same controller, with a reason that says why.
 */
export class Call {
  readonly #controller = new AbortController();
  readonly #clock: Clock;
  readonly #unlink: () => void;
  #cancelTimer: () => void = noop;

  constructor(
    userSignal: AbortSignal | undefined,
    readonly timeoutMs: number,
    readonly attempt: number,
    clock: Clock,
  ) {
    this.#clock = clock;
    if (userSignal?.aborted) {
      this.abort('user', userSignal.reason);
      this.#unlink = noop;
    } else if (userSignal) {
      const onAbort = (): void => {
        this.abort('user', userSignal.reason);
      };
      userSignal.addEventListener('abort', onAbort, { once: true });
      this.#unlink = () => {
        userSignal.removeEventListener('abort', onAbort);
      };
    } else {
      this.#unlink = noop;
    }
    this.restartTimer();
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  abort(kind: AbortKind, cause?: unknown): void {
    this.#controller.abort(new AbortMarker(kind, cause));
  }

  restartTimer(): void {
    this.#cancelTimer();
    this.#cancelTimer = startTimer(this.#clock, this.timeoutMs, () => {
      this.abort('timeout');
    });
  }

  stopTimer(): void {
    this.#cancelTimer();
    this.#cancelTimer = noop;
  }

  /** Stops the timer and detaches from the caller's signal. */
  end(): void {
    this.stopTimer();
    this.#unlink();
  }

  /**
   * Maps an error raised while this attempt was in flight: a timeout or caller abort wins over
   * whatever the runtime threw for it, client errors pass through, anything else is `otherwise`.
   */
  classify(error: unknown, otherwise: (error: unknown) => GatewayError): GatewayError {
    const reason: unknown = this.#controller.signal.reason;
    if (reason instanceof AbortMarker) {
      if (reason.kind === 'timeout') return new GatewayTimeoutError(this.timeoutMs, this.attempt);
      if (reason.kind === 'user') return new GatewayAbortError({ cause: reason.cause });
    }
    if (error instanceof GatewayError) return error;
    return otherwise(error);
  }
}
