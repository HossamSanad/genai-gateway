import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatChunk, ChatRequest, ChatResponse } from '../../src/domain/index.js';
import { ProviderRegistry, type CallContext, type Provider } from '../../src/providers/index.js';
import { ModelRouter } from '../../src/routing/index.js';
import { DEMO_KEY, createTestGateway, metricValue, type TestGateway } from '../helpers/fixtures.js';

/** Sends one delta, then waits until the gateway aborts the call. */
class StallingProvider implements Provider {
  readonly id = 'mock';
  readonly aborted: Promise<unknown>;
  readonly called: Promise<void>;
  private resolveAborted!: (reason: unknown) => void;
  private resolveCalled!: () => void;

  constructor() {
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
    yield { type: 'delta', content: 'first' };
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

let gateway: TestGateway;

afterEach(async () => {
  await gateway.app.close();
});

function startGateway(provider: StallingProvider) {
  gateway = createTestGateway(undefined, (deps) => ({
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
  return gateway.app.listen({ host: '127.0.0.1', port: 0 }).then(() => {
    const { port } = gateway.app.server.address() as AddressInfo;
    return port;
  });
}

/** Opens a request over loopback; resolves with the client request once `ready` holds. */
function openRequest(port: number, stream: boolean) {
  const body = JSON.stringify({
    model: 'default',
    stream,
    messages: [{ role: 'user', content: 'hi' }],
  });
  const req = httpRequest({
    host: '127.0.0.1',
    port,
    method: 'POST',
    path: '/v1/chat/completions',
    headers: {
      authorization: `Bearer ${DEMO_KEY}`,
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
    },
  });
  req.on('error', () => undefined);
  req.end(body);
  return req;
}

describe('client disconnect', () => {
  it('aborts the upstream stream when the client goes away mid-stream', async () => {
    const provider = new StallingProvider();
    const port = await startGateway(provider);
    const req = openRequest(port, true);
    await new Promise<void>((resolve) => {
      req.on('response', (res) => {
        res.once('data', () => {
          resolve();
        });
      });
    });
    req.destroy();

    const reason = await provider.aborted;
    expect((reason as Error).name).toBe('ClientDisconnectedError');
    await expect
      .poll(() =>
        metricValue(gateway.metrics, 'gateway_chat_requests_total', {
          outcome: 'client_disconnected',
        }),
      )
      .toBe(1);
    await expect
      .poll(() => gateway.logs.find((l) => l.msg === 'request completed')?.status)
      .toBe(499);
  });

  it('aborts the upstream call when the client goes away before a non-streamed reply', async () => {
    const provider = new StallingProvider();
    const port = await startGateway(provider);
    const req = openRequest(port, false);
    await provider.called;
    req.destroy();
    const reason = await provider.aborted;
    expect((reason as Error).name).toBe('ClientDisconnectedError');
    await expect
      .poll(() => gateway.logs.find((l) => l.msg === 'request completed')?.status)
      .toBe(499);
  });
});
