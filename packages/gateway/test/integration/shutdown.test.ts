import { Agent, request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildAdminApp } from '../../src/app.js';
import type { ChatChunk, ChatRequest, ChatResponse } from '../../src/domain/index.js';
import { ProviderRegistry, type CallContext, type Provider } from '../../src/providers/index.js';
import { ModelRouter } from '../../src/routing/index.js';
import { DUPLICATE_SIGNAL_WINDOW_MS, GracefulShutdown } from '../../src/shutdown.js';
import {
  DEMO_KEY,
  createTestGateway,
  rawTestConfig,
  testConfig,
  type TestGateway,
} from '../helpers/fixtures.js';

const DELAY_MS = 1_000;
const GRACE_MS = 5_000;

/** Streams one delta, then holds the stream open until `release()`. */
class HeldStreamProvider implements Provider {
  readonly id = 'mock';
  private releaseStream!: () => void;
  private readonly released = new Promise<void>((resolve) => {
    this.releaseStream = resolve;
  });
  private startedStream!: () => void;
  readonly started = new Promise<void>((resolve) => {
    this.startedStream = resolve;
  });

  release(): void {
    this.releaseStream();
  }

  chat(): Promise<ChatResponse> {
    return Promise.resolve({
      content: 'ok',
      finishReason: 'stop',
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    });
  }

  async *chatStream(_req: ChatRequest, _ctx: CallContext): AsyncIterable<ChatChunk> {
    yield { type: 'delta', content: 'first' };
    this.startedStream();
    await this.released;
    yield { type: 'delta', content: ' last' };
    yield {
      type: 'done',
      finishReason: 'stop',
      usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
    };
  }
}

interface Running {
  gateway: TestGateway;
  admin: FastifyInstance;
  provider: HeldStreamProvider;
  shutdown: GracefulShutdown;
  exits: number[];
  port: number;
  adminPort: number;
  closedDeps: boolean;
}

let running: Running | undefined;

afterEach(async () => {
  if (!running) return;
  running.provider.release();
  await running.gateway.app.close();
  await running.admin.close();
  running = undefined;
});

async function start(): Promise<Running> {
  const raw = rawTestConfig();
  raw.server = { port: 0, shutdownDelayMs: DELAY_MS, shutdownGraceMs: GRACE_MS };
  const provider = new HeldStreamProvider();
  const gateway = createTestGateway(testConfig(raw), (deps) => ({
    ...deps,
    router: new ModelRouter({
      models: deps.config.models,
      providers: new ProviderRegistry([provider]),
      resilience: deps.config.resilience,
      clock: deps.clock,
      random: () => 0,
      metrics: deps.metrics,
      tracer: deps.tracer,
    }),
  }));
  const admin = buildAdminApp(gateway.deps);
  await gateway.app.listen({ host: '127.0.0.1', port: 0 });
  await admin.listen({ host: '127.0.0.1', port: 0 });
  const state: Running = {
    gateway,
    admin,
    provider,
    exits: [],
    port: (gateway.app.server.address() as AddressInfo).port,
    adminPort: (admin.server.address() as AddressInfo).port,
    closedDeps: false,
    shutdown: undefined as unknown as GracefulShutdown,
  };
  state.shutdown = new GracefulShutdown({
    app: gateway.app,
    admin,
    lifecycle: gateway.deps.lifecycle,
    clock: gateway.clock,
    logger: gateway.deps.logger,
    delayMs: DELAY_MS,
    graceMs: GRACE_MS,
    closeDeps: () => {
      state.closedDeps = true;
      return Promise.resolve();
    },
    exit: (code) => state.exits.push(code),
  });
  running = state;
  return state;
}

interface Response {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function send(
  port: number,
  path: string,
  options: { agent?: Agent | false; method?: string; body?: unknown } = {},
): Promise<Response> {
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        agent: options.agent ?? false,
        headers: {
          authorization: `Bearer ${DEMO_KEY}`,
          ...(payload ? { 'content-type': 'application/json' } : {}),
        },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (body += chunk));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

const streamBody = { model: 'default', stream: true, messages: [{ role: 'user', content: 'hi' }] };

/** Resolves once `predicate` holds, polling on real time; fails after `timeoutMs`. */
async function eventually(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not reached in time');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('graceful shutdown', () => {
  it('stays unready but serving during the delay, then drains and exits 0 without waiting for keep-alive', async () => {
    const { gateway, port, adminPort, provider, shutdown, exits } = await start();
    // A keep-alive client with a stream in flight when the signal arrives.
    const keepAlive = new Agent({ keepAlive: true });
    const stream = send(port, '/v1/chat/completions', {
      agent: keepAlive,
      method: 'POST',
      body: streamBody,
    });
    await provider.started;

    const done = shutdown.onSignal('SIGTERM');
    const ready = await send(adminPort, '/readyz');
    expect(ready.status).toBe(503);
    expect(JSON.parse(ready.body)).toMatchObject({ status: 'shutting_down' });

    // During the delay a new request is served normally, and its connection is not kept.
    const served = await send(port, '/v1/models');
    expect(served.status).toBe(200);
    expect(served.headers.connection).toBe('close');
    expect(exits).toEqual([]);

    gateway.clock.advance(DELAY_MS);
    await flush();
    expect(gateway.deps.lifecycle.draining).toBe(true);
    await expect(send(port, '/v1/models')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    // The admin listener still answers while the main one drains.
    expect((await send(adminPort, '/readyz')).status).toBe(503);

    provider.release();
    const result = await stream;
    expect(result.body.trimEnd().endsWith('data: [DONE]')).toBe(true);
    // The stream's connection would otherwise stay open as an idle keep-alive connection until
    // keepAliveTimeoutMs (5 s); the drain must end as soon as the stream has.
    const startedWaiting = Date.now();
    await done;
    expect(Date.now() - startedWaiting).toBeLessThan(1_000);
    expect(exits).toEqual([0]);
    expect(running?.closedDeps).toBe(true);
    expect(gateway.clock.pendingTimers).toBe(0);
    expect(gateway.logs.map((l) => l.msg)).toContain('shutdown complete');
    expect(gateway.logs.some((l) => String(l.msg).startsWith('grace period'))).toBe(false);
    keepAlive.destroy();
  });

  it('answers a request arriving on an open connection during the drain with shutting_down', async () => {
    const { gateway, port, shutdown, exits } = await start();
    // A connection that has started sending its request before the drain: not idle, so it is
    // not closed, and the request completes during the drain.
    let serverSide: Socket | undefined;
    gateway.app.server.once('connection', (accepted: Socket) => (serverSide = accepted));
    const socket = connect(port, '127.0.0.1');
    let raw = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => (raw += chunk));
    const closed = new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.once('close', () => {
        resolve();
      });
    });
    await new Promise<void>((resolve) => socket.once('connect', resolve));
    const requestLine = 'GET /v1/models HTTP/1.1\r\nhost: localhost\r\n';
    socket.write(requestLine);
    // Until the server has read these bytes, the connection counts as idle and would be closed.
    await eventually(() => (serverSide?.bytesRead ?? 0) >= requestLine.length);

    const done = shutdown.onSignal('SIGTERM');
    gateway.clock.advance(DELAY_MS);
    await eventually(() => !gateway.app.server.listening);
    socket.write(`authorization: Bearer ${DEMO_KEY}\r\nx-request-id: late-1\r\n\r\n`);
    await closed;

    const [head = '', body = ''] = raw.split('\r\n\r\n');
    expect(head).toMatch(/^HTTP\/1\.1 503 /);
    expect(head.toLowerCase()).toContain('connection: close');
    expect(head.toLowerCase()).toContain('x-request-id: late-1');
    expect(JSON.parse(body)).toEqual({
      error: {
        type: 'api_error',
        code: 'shutting_down',
        message: 'This replica is shutting down; retry the request.',
        request_id: 'late-1',
      },
    });
    await done;
    expect(exits).toEqual([0]);
  });

  it('exits 1 and reports what is still in flight when the grace period runs out', async () => {
    const { gateway, port, provider, shutdown, exits } = await start();
    const stream = send(port, '/v1/chat/completions', { method: 'POST', body: streamBody });
    await provider.started;

    void shutdown.onSignal('SIGTERM');
    gateway.clock.advance(DELAY_MS);
    await flush();
    gateway.clock.advance(GRACE_MS - 1);
    expect(exits).toEqual([]);
    gateway.clock.advance(1);
    expect(exits).toEqual([1]);
    expect(gateway.logs.find((l) => String(l.msg).startsWith('grace period'))).toMatchObject({
      msg: 'grace period elapsed; exiting with requests in flight',
      inFlight: 1,
    });
    provider.release();
    await stream;
  });

  it('exits 1 immediately on a second signal', async () => {
    const { gateway, shutdown, exits } = await start();
    const first = shutdown.onSignal('SIGTERM');
    gateway.clock.advance(DUPLICATE_SIGNAL_WINDOW_MS);
    await shutdown.onSignal('SIGINT');
    expect(exits).toEqual([1]);
    gateway.clock.advance(DELAY_MS);
    await first;
    // The interrupted sequence neither drains nor exits a second time.
    expect(exits).toEqual([1]);
    expect(gateway.deps.lifecycle.draining).toBe(false);
  });

  it('treats a repeat of the signal within the duplicate window as the same request', async () => {
    // Ctrl-C under `npm start`: SIGINT from the terminal, then the same signal forwarded by npm.
    const { gateway, shutdown, exits } = await start();
    const done = shutdown.onSignal('SIGINT');
    gateway.clock.advance(DUPLICATE_SIGNAL_WINDOW_MS - 1);
    await shutdown.onSignal('SIGINT');
    expect(exits).toEqual([]);
    gateway.clock.advance(DELAY_MS);
    await done;
    expect(exits).toEqual([0]);
    expect(gateway.logs.map((l) => l.msg)).toContain('repeated stop signal ignored');
  });

  it('does not count probes and scrapes as requests in flight', async () => {
    const { gateway, adminPort, port, provider } = await start();
    const stream = send(port, '/v1/chat/completions', { method: 'POST', body: streamBody });
    await provider.started;
    const metrics = await send(adminPort, '/metrics');
    expect(metrics.body).toContain('gateway_http_requests_in_flight 1');
    expect(gateway.deps.lifecycle.inFlight).toBe(1);
    provider.release();
    await stream;
    expect((await send(adminPort, '/metrics')).body).toContain('gateway_http_requests_in_flight 0');
  });
});
