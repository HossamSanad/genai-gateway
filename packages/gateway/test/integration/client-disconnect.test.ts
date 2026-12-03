import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatChunk, ChatRequest, ChatResponse } from '../../src/domain/index.js';
import { ProviderRegistry, type CallContext, type Provider } from '../../src/providers/index.js';
import { ModelRouter } from '../../src/routing/index.js';
import { estimatePromptTokens, estimateTokens } from '../../src/providers/index.js';
import { DEMO_KEY, createTestGateway, metricValue, type TestGateway } from '../helpers/fixtures.js';

/** Sends its deltas, then waits until the gateway aborts the call; never reports usage. */
class StallingProvider implements Provider {
  readonly id = 'mock';
  readonly aborted: Promise<unknown>;
  readonly called: Promise<void>;
  private resolveAborted!: (reason: unknown) => void;
  private resolveCalled!: () => void;

  constructor(private readonly deltas: readonly string[] = ['first']) {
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
    for (const content of this.deltas) yield { type: 'delta', content };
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

  // The prompt the requests above send, and what the quota must charge for it.
  const promptTokens = estimatePromptTokens([{ role: 'user', content: 'hi' }]);

  it('charges the quota for what was streamed when the client disconnects mid-stream', async () => {
    const deltas = ['first', ' second chunk'];
    const provider = new StallingProvider(deltas);
    const port = await startGateway(provider);
    const req = openRequest(port, true);
    await new Promise<void>((resolve) => {
      req.on('response', (res) => {
        let received = '';
        res.on('data', (data: Buffer) => {
          received += data.toString();
          if (received.includes('second chunk')) resolve();
        });
      });
    });
    // While the stream is open, the reservation (prompt + default completion budget) is held.
    const reserved = promptTokens + gateway.deps.config.limits.quotaReserveCompletionTokens;
    expect((await gateway.deps.quotaStore.check('demo', 1_000_000)).used).toBe(reserved);

    req.destroy();
    await provider.aborted;
    const streamed = deltas.reduce((sum, delta) => sum + estimateTokens(delta), 0);
    await expect
      .poll(async () => (await gateway.deps.quotaStore.check('demo', 1_000_000)).used)
      .toBe(promptTokens + streamed);
    const access = await vi.waitFor(() => {
      const line = gateway.logs.find((l) => l.msg === 'request completed');
      if (!line) throw new Error('no access log yet');
      return line;
    });
    expect(access).toMatchObject({
      status: 499,
      promptTokens,
      completionTokens: streamed,
      usageEstimated: true,
    });
    expect(await metricValue(gateway.metrics, 'gateway_tokens_total', { type: 'completion' })).toBe(
      streamed,
    );
  });

  it('charges the prompt when the client disconnects before a non-streamed reply', async () => {
    const provider = new StallingProvider();
    const port = await startGateway(provider);
    const req = openRequest(port, false);
    await provider.called;
    req.destroy();
    await provider.aborted;
    await expect
      .poll(async () => (await gateway.deps.quotaStore.check('demo', 1_000_000)).used)
      .toBe(promptTokens);
  });
});
