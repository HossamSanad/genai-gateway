import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ManualClock } from './clock.js';

export interface RecordedRequest {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: unknown;
  /** Resolves when the connection closes before the response was fully written. */
  aborted: Promise<void>;
  /** Whether the connection was closed before the response finished. */
  readonly wasAborted: boolean;
}

export type UpstreamHandler = (req: RecordedRequest, res: ServerResponse) => void | Promise<void>;

/**
 * A real HTTP server on 127.0.0.1 that answers with scripted handlers, one per request (the last
 * repeats), and records every request it received.
 */
export class FakeUpstream {
  readonly requests: RecordedRequest[] = [];
  private handlers: UpstreamHandler[] = [];
  private waiters: { count: number; resolve: () => void }[] = [];

  private constructor(private readonly server: Server) {}

  static async start(...handlers: UpstreamHandler[]): Promise<FakeUpstream> {
    const server = createServer();
    const upstream = new FakeUpstream(server);
    upstream.handlers = handlers;
    server.on('request', (req, res) => {
      void upstream.onRequest(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return upstream;
  }

  get url(): string {
    const { port } = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${port}`;
  }

  /** Replaces the handler script. */
  respond(...handlers: UpstreamHandler[]): void {
    this.handlers = handlers;
  }

  /** Resolves once at least `count` requests have arrived (their bodies fully read). */
  waitForRequests(count: number): Promise<void> {
    if (this.requests.length >= count) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push({ count, resolve }));
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => {
      this.server.close(() => {
        resolve();
      });
    });
  }

  private async onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString('utf8');
    let wasAborted = false;
    const aborted = new Promise<void>((resolve) => {
      res.once('close', () => {
        if (!res.writableFinished) {
          wasAborted = true;
          resolve();
        }
      });
    });
    const recorded: RecordedRequest = {
      method: req.method ?? '',
      path: req.url ?? '',
      headers: req.headers,
      body: text ? (JSON.parse(text) as unknown) : undefined,
      aborted,
      get wasAborted() {
        return wasAborted;
      },
    };
    this.requests.push(recorded);
    const handler = this.handlers.length > 1 ? this.handlers.shift() : this.handlers[0];
    for (const waiter of this.waiters.filter((w) => this.requests.length >= w.count)) {
      waiter.resolve();
    }
    this.waiters = this.waiters.filter((w) => this.requests.length < w.count);
    if (!handler) {
      res.statusCode = 500;
      res.end();
      return;
    }
    await handler(recorded, res);
  }
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return (_req: RecordedRequest, res: ServerResponse): void => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
}

/** Writes each string as its own chunk (flushed separately), then ends unless `end` is false. */
export function sse(parts: readonly string[], options: { end?: boolean } = {}) {
  return async (_req: RecordedRequest, res: ServerResponse): Promise<void> => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    for (const part of parts) {
      await new Promise<void>((resolve) => {
        res.write(part, () => {
          resolve();
        });
      });
    }
    if (options.end !== false) res.end();
  };
}

/** Sends `parts` as SSE, then destroys the socket without finishing the chunked body. */
export function sseThenDrop(parts: readonly string[]) {
  return async (req: RecordedRequest, res: ServerResponse): Promise<void> => {
    await sse(parts, { end: false })(req, res);
    res.socket?.destroy();
  };
}

/** Never answers; the request stays open until the client gives up. */
export function hang() {
  return (): void => undefined;
}

export const dataEvent = (payload: unknown): string =>
  `data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`;

/**
 * A ManualClock that also records the delay of every timer it was asked to schedule and knows
 * which delays are still pending, so a test can wait for e.g. a backoff sleep to be scheduled.
 */
export class RecordingClock extends ManualClock {
  readonly requested: number[] = [];
  private readonly pending = new Map<number, number>();
  private nextTimer = 0;

  override setTimeout(callback: () => void, ms: number): () => void {
    this.requested.push(ms);
    const id = this.nextTimer++;
    this.pending.set(id, ms);
    const cancel = super.setTimeout(() => {
      this.pending.delete(id);
      callback();
    }, ms);
    return () => {
      this.pending.delete(id);
      cancel();
    };
  }

  /** Delays of the timers that have neither fired nor been cancelled. */
  get pendingDelays(): number[] {
    return [...this.pending.values()];
  }
}

/** Polls (on real time, via the event loop) until `condition` holds; for loopback I/O only. */
export async function until(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not reached');
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** A port on 127.0.0.1 that nothing listens on (bound, then released). */
export async function closedPortUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  return `http://127.0.0.1:${port}`;
}
