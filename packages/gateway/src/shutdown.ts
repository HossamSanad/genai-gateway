import type { FastifyInstance } from 'fastify';
import { sleep, type Clock } from './domain/index.js';
import type { Logger } from './observability/index.js';

export type LifecyclePhase = 'serving' | 'unready' | 'draining';

/**
 * Where the process is in its shutdown, shared by the readiness probe, the request hooks and
 * `GracefulShutdown`:
 *
 * - `serving`: normal operation.
 * - `unready`: a stop signal arrived. `/readyz` answers 503 and the listener still accepts and
 *   serves every request normally, but each response closes its connection, so keep-alive clients
 *   reconnect (through a load balancer that no longer routes here) instead of reusing it.
 * - `draining`: the listener is closed. Requests already in flight finish; a request that still
 *   arrives on an open connection is refused with `503 shutting_down`.
 */
export class ServerLifecycle {
  private current: LifecyclePhase = 'serving';
  private requests = 0;

  get phase(): LifecyclePhase {
    return this.current;
  }

  /** True from the stop signal on. */
  get stopping(): boolean {
    return this.current !== 'serving';
  }

  /** True once the listener has stopped accepting connections. */
  get draining(): boolean {
    return this.current === 'draining';
  }

  /** API requests (not probes or scrapes) currently being handled. */
  get inFlight(): number {
    return this.requests;
  }

  beginShutdown(): void {
    if (this.current === 'serving') this.current = 'unready';
  }

  beginDrain(): void {
    this.current = 'draining';
  }

  requestStarted(): void {
    this.requests += 1;
  }

  requestFinished(): void {
    this.requests -= 1;
  }
}

export interface GracefulShutdownOptions {
  /** The public listener. */
  app: FastifyInstance;
  /** The operational listener (`server.adminPort`), closed after the public one has drained. */
  admin?: FastifyInstance;
  lifecycle: ServerLifecycle;
  clock: Clock;
  logger: Logger;
  /** `server.shutdownDelayMs`: how long the listener keeps accepting after the signal. */
  delayMs: number;
  /** `server.shutdownGraceMs`: how long the drain (and closing the dependencies) may take. */
  graceMs: number;
  /** Closes the limit store and flushes telemetry; runs after both listeners have closed. */
  closeDeps: () => Promise<void>;
  /** `process.exit` in production. */
  exit: (code: number) => void;
}

/**
 * Repeats of the stop signal within this window are the same request, not an order to force
 * the exit: a terminal's Ctrl-C reaches every process in the foreground group, so under `npm start`
 * the gateway gets SIGINT from the terminal and again, a millisecond later, forwarded by npm.
 */
export const DUPLICATE_SIGNAL_WINDOW_MS = 500;

/**
 * The two-step shutdown run on SIGTERM or SIGINT:
 *
 * 1. Readiness turns 503 at once, while the listener keeps accepting and serving for `delayMs`:
 *    the time a load balancer needs to notice and stop sending traffic. Requests that arrive
 *    meanwhile are served normally (with `connection: close`).
 * 2. The listener closes and idle connections are closed; in-flight requests and streams finish,
 *    each connection closing as soon as its response has been sent. When nothing is left the
 *    admin listener closes, then the dependencies, and the process exits 0. If that takes longer
 *    than `graceMs`, it exits 1.
 *
 * A second signal exits 1 immediately (unless it is a duplicate, see
 * `DUPLICATE_SIGNAL_WINDOW_MS`).
 */
export class GracefulShutdown {
  private startedAt: number | undefined;
  private exited = false;

  constructor(private readonly options: GracefulShutdownOptions) {}

  /** Handles a stop signal. Resolves when the sequence it started has ended (for tests). */
  onSignal(signal: string): Promise<void> {
    const { logger, clock } = this.options;
    if (this.startedAt === undefined) {
      this.startedAt = clock.now();
      return this.run(signal);
    }
    if (clock.now() - this.startedAt < DUPLICATE_SIGNAL_WINDOW_MS) {
      logger.debug({ signal }, 'repeated stop signal ignored');
      return Promise.resolve();
    }
    logger.warn({ signal }, 'second stop signal; exiting without completing the drain');
    this.exit(1);
    return Promise.resolve();
  }

  private async run(signal: string): Promise<void> {
    const { app, admin, lifecycle, clock, logger, delayMs, graceMs } = this.options;
    lifecycle.beginShutdown();
    logger.info(
      { signal, shutdownDelayMs: delayMs },
      'shutting down: readiness is 503, still serving until the delay ends',
    );
    await sleep(clock, delayMs);
    if (this.exited) return;

    lifecycle.beginDrain();
    logger.info(
      { inFlight: lifecycle.inFlight, shutdownGraceMs: graceMs },
      'listener closed; draining in-flight requests',
    );
    const cancelGrace = clock.setTimeout(() => {
      if (lifecycle.inFlight > 0) {
        logger.warn(
          { shutdownGraceMs: graceMs, inFlight: lifecycle.inFlight },
          'grace period elapsed; exiting with requests in flight',
        );
      } else {
        logger.warn(
          { shutdownGraceMs: graceMs },
          'grace period elapsed while closing connections and dependencies',
        );
      }
      this.exit(1);
    }, graceMs);

    try {
      // Stops accepting and closes idle keep-alive connections; resolves once every connection
      // has closed (see the drain hooks in app.ts for connections that become idle later).
      await app.close();
      // The admin listener closes last, so probes keep reporting shutting_down during the drain.
      await admin?.close();
      await this.options.closeDeps();
    } catch (error) {
      cancelGrace();
      logger.error({ err: error }, 'error during shutdown');
      this.exit(1);
      return;
    }
    cancelGrace();
    logger.info('shutdown complete');
    this.exit(0);
  }

  private exit(code: number): void {
    if (this.exited) return;
    this.exited = true;
    this.options.exit(code);
  }
}
