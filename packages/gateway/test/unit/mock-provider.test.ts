import { describe, expect, it } from 'vitest';
import { parseConfig, type MockProviderConfig } from '../../src/config/index.js';
import type { ChatChunk, ChatRequest } from '../../src/domain/index.js';
import { UpstreamError } from '../../src/errors.js';
import { MockProvider, estimatePromptTokens, estimateTokens } from '../../src/providers/index.js';
import { ManualClock, flushMicrotasks } from '../helpers/clock.js';
import { rawTestConfig } from '../helpers/fixtures.js';

function mockConfig(overrides: Partial<MockProviderConfig> = {}): MockProviderConfig {
  const raw = rawTestConfig();
  raw.providers = [{ id: 'mock', type: 'mock', ...overrides }];
  raw.models = [{ alias: 'default', targets: [{ provider: 'mock', model: 'm' }] }];
  (raw.tenants as { allowedModels: string[] }[]).forEach((t) => (t.allowedModels = ['default']));
  const provider = parseConfig(raw, {}).providers[0];
  if (provider?.type !== 'mock') throw new Error('expected mock');
  return provider;
}

const request: ChatRequest = {
  model: 'mock-1',
  messages: [
    { role: 'system', content: 'Be brief.' },
    { role: 'user', content: 'Hello there, world!' },
  ],
};

function ctx(signal = new AbortController().signal) {
  return { signal, requestId: 'r1' };
}

async function collect(stream: AsyncIterable<ChatChunk>): Promise<ChatChunk[]> {
  const chunks: ChatChunk[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

describe('token estimate', () => {
  it('counts alphanumeric runs and punctuation deterministically', () => {
    expect(estimateTokens('Hello there, world!')).toBe(5);
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('   ')).toBe(0);
    expect(estimatePromptTokens(request.messages)).toBe(3 + 1 + 5 + 1);
  });
});

describe('MockProvider', () => {
  const clock = new ManualClock();

  it('echoes the last user message deterministically', async () => {
    const provider = new MockProvider(mockConfig(), { clock, random: () => 0.5 });
    const first = await provider.chat(request, ctx());
    const second = await provider.chat(request, ctx());
    expect(first).toEqual(second);
    expect(first.content).toBe(
      'This is a deterministic mock response from mock-1. You said: Hello there, world!',
    );
    expect(first.finishReason).toBe('stop');
    expect(first.usage).toEqual({
      promptTokens: 10,
      completionTokens: estimateTokens(first.content),
      totalTokens: 10 + estimateTokens(first.content),
    });
  });

  it('handles a request without a user message', async () => {
    const provider = new MockProvider(mockConfig(), { clock, random: () => 0.5 });
    const res = await provider.chat({ model: 'm', messages: [] }, ctx());
    expect(res.content).toContain('(no user message)');
  });

  it('streams several deltas that concatenate to the non-streamed content, then done', async () => {
    const provider = new MockProvider(mockConfig(), { clock, random: () => 0.5 });
    const chunks = await collect(provider.chatStream(request, ctx()));
    const deltas = chunks.filter((c) => c.type === 'delta');
    expect(deltas.length).toBeGreaterThan(3);
    expect(chunks.at(-1)).toEqual({
      type: 'done',
      finishReason: 'stop',
      usage: (await provider.chat(request, ctx())).usage,
    });
    expect(deltas.map((d) => d.content).join('')).toBe(
      (await provider.chat(request, ctx())).content,
    );
  });

  it('truncates at maxTokens with finish reason "length"', async () => {
    const provider = new MockProvider(mockConfig(), { clock, random: () => 0.5 });
    const res = await provider.chat({ ...request, maxTokens: 4 }, ctx());
    expect(res.content).toBe('This is a deterministic');
    expect(res.finishReason).toBe('length');
    expect(res.usage.completionTokens).toBe(4);

    const chunks = await collect(provider.chatStream({ ...request, maxTokens: 4 }, ctx()));
    expect(chunks.at(-1)).toMatchObject({ type: 'done', finishReason: 'length' });
  });

  it('injects failures according to failRate and the injected random source', async () => {
    const config = mockConfig({ failRate: 0.3, failWith: 'rate_limited' });
    const failing = new MockProvider(config, { clock, random: () => 0.29 });
    const passing = new MockProvider(config, { clock, random: () => 0.3 });

    const error = await failing.chat(request, ctx()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
    expect(error).toMatchObject({ kind: 'rate_limited', status: 429, retryAfterMs: 1000 });
    await expect(passing.chat(request, ctx())).resolves.toBeDefined();
    await expect(collect(failing.chatStream(request, ctx()))).rejects.toBeInstanceOf(UpstreamError);
  });

  it.each([
    ['server', 500],
    ['auth', 401],
    ['not_found', 404],
    ['client', 400],
    ['network', undefined],
    ['timeout', undefined],
  ] as const)('failWith %s sets status %s', async (kind, status) => {
    const provider = new MockProvider(mockConfig({ failRate: 1, failWith: kind }), {
      clock,
      random: () => 0,
    });
    await expect(provider.chat(request, ctx())).rejects.toMatchObject({ kind, status });
  });

  it('fails mid-stream after the configured number of chunks', async () => {
    const provider = new MockProvider(mockConfig({ streamFailAfterChunks: 2 }), {
      clock,
      random: () => 0,
    });
    const seen: ChatChunk[] = [];
    const error = await (async () => {
      for await (const chunk of provider.chatStream(request, ctx())) seen.push(chunk);
    })().catch((e: unknown) => e);
    expect(seen).toHaveLength(2);
    expect(error).toMatchObject({ kind: 'server' });
  });

  it('waits latencyMs and chunkDelayMs on the injected clock', async () => {
    const manual = new ManualClock();
    const provider = new MockProvider(mockConfig({ latencyMs: 100, chunkDelayMs: 10 }), {
      clock: manual,
      random: () => 0,
    });
    let settled = false;
    const pending = provider.chat(request, ctx()).then((r) => {
      settled = true;
      return r;
    });
    await flushMicrotasks();
    manual.advance(99);
    await flushMicrotasks();
    expect(settled).toBe(false);
    manual.advance(1);
    await expect(pending).resolves.toMatchObject({ finishReason: 'stop' });

    const iterator = provider.chatStream(request, ctx())[Symbol.asyncIterator]();
    const first = iterator.next();
    await flushMicrotasks();
    manual.advance(100);
    expect((await first).value).toEqual({ type: 'delta', content: 'This' });
    const second = iterator.next();
    await flushMicrotasks();
    expect(manual.pendingTimers).toBe(1);
    manual.advance(10);
    expect((await second).value).toEqual({ type: 'delta', content: ' is' });
  });

  it('honours the abort signal during latency and between chunks', async () => {
    const manual = new ManualClock();
    const provider = new MockProvider(mockConfig({ latencyMs: 100, chunkDelayMs: 10 }), {
      clock: manual,
      random: () => 0,
    });
    const controller = new AbortController();
    const pending = provider.chat(request, ctx(controller.signal));
    await flushMicrotasks();
    const reason = new Error('client went away');
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(manual.pendingTimers).toBe(0);

    const streamController = new AbortController();
    const stream = provider.chatStream(request, ctx(streamController.signal));
    const iterator = stream[Symbol.asyncIterator]();
    const first = iterator.next();
    await flushMicrotasks();
    manual.advance(100);
    await first;
    const second = iterator.next();
    await flushMicrotasks();
    streamController.abort(reason);
    await expect(second).rejects.toBe(reason);

    await expect(provider.chat(request, ctx(AbortSignal.abort(reason)))).rejects.toBe(reason);
  });
});
