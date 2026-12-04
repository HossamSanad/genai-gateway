import { afterEach, describe, expect, it, vi } from 'vitest';
import { hashApiKey } from '../../src/auth/index.js';
import type { MockProviderConfig } from '../../src/config/index.js';
import {
  makeUsage,
  type ChatChunk,
  type ChatRequest,
  type ChatResponse,
} from '../../src/domain/index.js';
import type { ErrorEnvelope } from '../../src/errors.js';
import {
  MockProvider,
  ProviderRegistry,
  estimatePromptTokens,
  estimateTokens,
  type CallContext,
  type Provider,
} from '../../src/providers/index.js';
import { ModelRouter } from '../../src/routing/index.js';
import {
  auth,
  createTestGateway,
  metricValue,
  parseSse,
  rawTestConfig,
  testConfig,
  type TestGateway,
} from '../helpers/fixtures.js';

const UNMASKED_KEY = 'gk_test_unmasked_key';
const ECHO_PREFIX = 'This is a deterministic mock response from mock-1. You said: ';

/** Delegates to the mock provider and records exactly what it was asked and what it streamed. */
class RecordingProvider implements Provider {
  readonly id = 'mock';
  readonly requests: ChatRequest[] = [];
  readonly streamedDeltas: string[] = [];

  constructor(private readonly inner: Provider) {}

  chat(req: ChatRequest, ctx: CallContext): Promise<ChatResponse> {
    this.requests.push(structuredClone(req));
    return this.inner.chat(req, ctx);
  }

  async *chatStream(req: ChatRequest, ctx: CallContext): AsyncIterable<ChatChunk> {
    this.requests.push(structuredClone(req));
    for await (const chunk of this.inner.chatStream(req, ctx)) {
      if (chunk.type === 'delta') this.streamedDeltas.push(chunk.content);
      yield chunk;
    }
  }
}

function pipelineConfig() {
  const raw = rawTestConfig();
  const tenants = raw.tenants as Record<string, unknown>[];
  tenants.push({
    id: 'unmasked',
    name: 'Masking off',
    apiKeyHashes: [hashApiKey(UNMASKED_KEY)],
    allowedModels: ['default'],
    rateLimit: { requestsPerMinute: 1000 },
    quota: { tokensPerDay: 1_000_000 },
    pipeline: { masking: false },
  });
  raw.contentFilter = {
    rules: [
      {
        id: 'no-private-keys',
        pattern: 'BEGIN (RSA|EC|OPENSSH) PRIVATE KEY',
        flags: 'i',
        action: 'block',
        applyTo: 'both',
      },
      { id: 'no-codeword', pattern: 'PINEAPPLE', action: 'block', applyTo: 'output' },
      { id: 'mentions-acme', pattern: 'acme', flags: 'i', action: 'flag', applyTo: 'input' },
      { id: 'corp-domain', pattern: '@corp\\.example', action: 'block', applyTo: 'both' },
    ],
  };
  return testConfig(raw);
}

let gateway: TestGateway;
let provider: RecordingProvider;

afterEach(async () => {
  await gateway.app.close();
});

function start(inner?: Provider): void {
  const config = pipelineConfig();
  gateway = createTestGateway(config, (deps) => {
    const mockConfig = config.providers.find((p) => p.id === 'mock') as MockProviderConfig;
    provider = new RecordingProvider(
      inner ?? new MockProvider(mockConfig, { clock: deps.clock, random: () => 0 }),
    );
    return {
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
    };
  });
}

function chat(content: string, options: { stream?: boolean; key?: string } = {}) {
  return gateway.app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { 'content-type': 'application/json', ...auth(options.key) },
    payload: JSON.stringify({
      model: 'default',
      messages: [{ role: 'user', content }],
      ...(options.stream ? { stream: true } : {}),
    }),
  });
}

function completionText(res: { json: () => unknown }): string {
  const body = res.json() as { choices: { message: { content: string } }[] };
  return body.choices[0]?.message.content ?? '';
}

interface StreamChunk {
  choices: { delta: { content?: string }; finish_reason: string | null }[];
  usage?: Record<string, number>;
}

function streamed(body: string): { text: string; chunks: StreamChunk[]; events: string[] } {
  const events = parseSse(body);
  const chunks = events.filter((e) => e !== '[DONE]').map((e) => JSON.parse(e) as StreamChunk);
  const text = chunks.map((c) => c.choices[0]?.delta.content ?? '').join('');
  return { text, chunks, events };
}

const PII_PROMPT =
  'Contact jane.doe@example.com or +49 30 1234567, card 4111 1111 1111 1111, ' +
  'IBAN DE89 3704 0044 0532 0130 00, again jane.doe@example.com.';
const PII_VALUES = [
  'jane.doe@example.com',
  '+49 30 1234567',
  '4111 1111 1111 1111',
  'DE89 3704 0044 0532 0130 00',
];

describe('masking through the gateway', () => {
  it('wires templating, masking and the content filter in that order', () => {
    start();
    expect(gateway.deps.pipeline.moduleNames).toEqual(['templating', 'masking', 'contentFilter']);
  });

  it.each([false, true])(
    'the provider sees placeholders and the client gets the values back (stream: %s)',
    async (stream) => {
      start();
      const res = await chat(PII_PROMPT, { stream });
      expect(res.statusCode).toBe(200);

      const upstream = provider.requests[0]?.messages[0]?.content ?? '';
      for (const value of PII_VALUES) expect(upstream).not.toContain(value);
      expect(upstream).toMatch(
        /^Contact <EMAIL_1_([0-9a-f]{8})> or <PHONE_1_\1>, card <CARD_1_\1>, IBAN <IBAN_1_\1>, again <EMAIL_1_\1>\.$/,
      );

      const text = stream ? streamed(res.body).text : completionText(res);
      expect(text).toBe(ECHO_PREFIX + PII_PROMPT);

      for (const entity of ['email', 'phone', 'card', 'iban']) {
        expect(await metricValue(gateway.metrics, 'gateway_pii_masked_total', { entity })).toBe(
          entity === 'email' ? 2 : 1,
        );
      }
      const logs = gateway.rawLogs.join('');
      for (const value of PII_VALUES) expect(logs).not.toContain(value);
    },
  );

  it.each([false, true])(
    'a placeholder typed by the user round-trips unchanged (stream: %s)',
    async (stream) => {
      start();
      const prompt = 'I typed <EMAIL_1> and <EMAIL_1_00000000> myself; mine is me@example.com';
      const res = await chat(prompt, { stream });
      const text = stream ? streamed(res.body).text : completionText(res);
      expect(text).toBe(ECHO_PREFIX + prompt);
      const upstream = provider.requests[0]?.messages[0]?.content ?? '';
      expect(upstream).toMatch(
        /^I typed <EMAIL_1> and <EMAIL_1_00000000> myself; mine is <EMAIL_1_[0-9a-f]{8}>$/,
      );
    },
  );

  it('sends raw content upstream for a tenant with masking switched off', async () => {
    start();
    const res = await chat('mail me@example.com', { key: UNMASKED_KEY });
    expect(res.statusCode).toBe(200);
    expect(provider.requests[0]?.messages[0]?.content).toBe('mail me@example.com');
  });
});

describe('content filter through the gateway', () => {
  function expectFiltered(res: { statusCode: number; json: () => unknown }): void {
    expect(res.statusCode).toBe(400);
    const body = res.json() as ErrorEnvelope;
    expect(body.error).toMatchObject({ code: 'content_filtered', type: 'invalid_request_error' });
    expect(body.error.message).not.toMatch(/private key|PINEAPPLE|corp/i);
  }

  it.each([false, true])(
    'rejects blocked input with content_filtered before calling the provider (stream: %s)',
    async (stream) => {
      start();
      const res = await chat('here: -----BEGIN RSA PRIVATE KEY----- abc', { stream });
      expectFiltered(res);
      expect(provider.requests).toHaveLength(0);
      expect(
        await metricValue(gateway.metrics, 'gateway_content_filter_total', {
          rule: 'no-private-keys',
          action: 'block',
          stage: 'input',
        }),
      ).toBe(1);
      expect(
        await metricValue(gateway.metrics, 'gateway_chat_requests_total', {
          tenant: 'demo',
          outcome: 'content_filtered',
        }),
      ).toBe(1);
      const logs = gateway.logs;
      expect(logs.some((l) => l.rule === 'no-private-keys' && l.stage === 'input')).toBe(true);
      expect(gateway.rawLogs.join('')).not.toMatch(/PRIVATE KEY/);
    },
  );

  it('records flag rules and serves the request', async () => {
    start();
    const res = await chat('what about ACME corp?');
    expect(res.statusCode).toBe(200);
    expect(
      await metricValue(gateway.metrics, 'gateway_content_filter_total', {
        rule: 'mentions-acme',
        action: 'flag',
        stage: 'input',
      }),
    ).toBe(1);
  });

  it('rejects blocked non-streaming output with content_filtered', async () => {
    start();
    const res = await chat('please say PINEAPPLE now');
    expectFiltered(res);
    expect(provider.requests).toHaveLength(1);
    expect(
      await metricValue(gateway.metrics, 'gateway_content_filter_total', {
        rule: 'no-codeword',
        action: 'block',
        stage: 'output',
      }),
    ).toBe(1);
  });

  it('terminates a stream with finish_reason content_filter before the blocked text', async () => {
    start();
    const res = await chat('please say PINEAPPLE now', { stream: true });
    expect(res.statusCode).toBe(200);
    const { text, chunks, events } = streamed(res.body);
    expect(text).toBe(`${ECHO_PREFIX}please say `);
    expect(chunks.at(-1)?.choices[0]?.finish_reason).toBe('content_filter');
    // Everything the upstream produced before the block, including the held-back and blocked
    // text the client never saw.
    expect(provider.streamedDeltas.join('')).toContain('PINEAPPLE');
    expect(events.at(-1)).toBe('[DONE]');
    expect(res.body).not.toContain('PINEAPPLE');
    expect(
      await metricValue(gateway.metrics, 'gateway_content_filter_total', {
        rule: 'no-codeword',
        action: 'block',
        stage: 'output',
      }),
    ).toBe(1);
  });

  it.each([false, true])(
    'charges nothing and releases the reservation when the input is blocked (stream: %s)',
    async (stream) => {
      start();
      const settle = vi.spyOn(gateway.deps.quotaStore, 'settle');
      expectFiltered(await chat('-----BEGIN RSA PRIVATE KEY-----', { stream }));
      expect(provider.requests).toHaveLength(0);
      expect(settle).toHaveBeenCalledOnce();
      expect(settle.mock.calls[0]?.[1]).toBe(0);
      expect((await gateway.deps.quotaStore.check('demo', 1_000_000)).used).toBe(0);
    },
  );

  it('charges the provider-reported usage when non-streaming output is blocked', async () => {
    start();
    const content = 'please say PINEAPPLE now';
    expectFiltered(await chat(content));
    const promptTokens = estimatePromptTokens([{ role: 'user', content }]);
    const completionTokens = estimateTokens(`${ECHO_PREFIX}${content}`);
    expect((await gateway.deps.quotaStore.check('demo', 1_000_000)).used).toBe(
      promptTokens + completionTokens,
    );
    const access = gateway.logs.find((l) => l.msg === 'request completed');
    expect(access).toMatchObject({ status: 400, promptTokens, completionTokens });
    expect(access?.usageEstimated).toBeUndefined();
  });

  it('charges the prompt plus everything generated before the block when a stream is cut', async () => {
    start();
    const content = 'please say PINEAPPLE now';
    const res = await chat(content, { stream: true });
    const { chunks } = streamed(res.body);
    expect(chunks.at(-1)?.choices[0]?.finish_reason).toBe('content_filter');

    const promptTokens = estimatePromptTokens([{ role: 'user', content }]);
    const completionTokens = estimateTokens(provider.streamedDeltas.join(''));
    // The upstream call was abandoned at the block, before the mock's final chunk.
    expect(provider.streamedDeltas.join('')).not.toContain(' now');
    expect(chunks.at(-1)?.usage).toEqual({
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    });
    expect((await gateway.deps.quotaStore.check('demo', 1_000_000)).used).toBe(
      promptTokens + completionTokens,
    );
    const access = gateway.logs.find((l) => l.msg === 'request completed');
    expect(access).toMatchObject({ promptTokens, completionTokens, usageEstimated: true });
  });

  it('estimates a cut stream from the whole generated text, not per chunk, when chunks split words', async () => {
    const splitting: Provider = {
      id: 'mock',
      chat: () => Promise.reject(new Error('not used')),
      async *chatStream() {
        await Promise.resolve();
        yield* [
          { type: 'delta', content: 'Hel' },
          { type: 'delta', content: 'lo wor' },
          { type: 'delta', content: 'ld PINE' },
          { type: 'delta', content: 'APPLE' },
        ] satisfies ChatChunk[];
        yield { type: 'delta', content: ' never reached' };
      },
    };
    start(splitting);
    const content = 'hi';
    const res = await chat(content, { stream: true });
    const { chunks } = streamed(res.body);
    expect(chunks.at(-1)?.choices[0]?.finish_reason).toBe('content_filter');
    // "Hello", "world", "PINEAPPLE": the per-chunk sum would have charged 6.
    expect(estimateTokens(provider.streamedDeltas.join(''))).toBe(3);
    expect(chunks.at(-1)?.usage?.completion_tokens).toBe(3);
  });

  it('records time to first token for the client after the filter hold-back, and for the upstream before it', async () => {
    const slow: Provider = {
      id: 'mock',
      chat: () => Promise.reject(new Error('not used')),
      async *chatStream() {
        // The first two characters arrive at once; the filter holds them back (32 characters)
        // until more text has arrived half a second later.
        yield { type: 'delta', content: 'Hi' } satisfies ChatChunk;
        await Promise.resolve();
        gateway.clock.advance(500);
        yield { type: 'delta', content: ', this sentence is longer than the hold-back.' };
        yield {
          type: 'done',
          finishReason: 'stop',
          usage: { promptTokens: 1, completionTokens: 12, totalTokens: 13 },
        } satisfies ChatChunk;
      },
    };
    start(slow);
    const res = await chat('hello', { stream: true });
    expect(streamed(res.body).text).toBe('Hi, this sentence is longer than the hold-back.');
    const exposition = await gateway.metrics.render();
    const sum = (stage: string) =>
      new RegExp(
        `gateway_chat_time_to_first_token_seconds_sum\\{model="default",provider="mock",stage="${stage}"\\} ([0-9.]+)`,
      ).exec(exposition)?.[1];
    expect(sum('upstream')).toBe('0');
    expect(sum('client')).toBe('0.5');
  });

  it('charges the upstream usage when the upstream itself ends a stream as content_filter', async () => {
    const upstream: Provider = {
      id: 'mock',
      chat: () => Promise.reject(new Error('not used')),
      // eslint-disable-next-line @typescript-eslint/require-await
      async *chatStream() {
        yield { type: 'delta', content: 'partial answer' };
        yield { type: 'done', finishReason: 'content_filter', usage: makeUsage(7, 3) };
      },
    };
    start(upstream);
    const res = await chat('hello', { stream: true });
    const { chunks, text } = streamed(res.body);
    expect(text).toBe('partial answer');
    expect(chunks.at(-1)?.choices[0]?.finish_reason).toBe('content_filter');
    expect(chunks.at(-1)?.usage).toEqual({
      prompt_tokens: 7,
      completion_tokens: 3,
      total_tokens: 10,
    });
    expect((await gateway.deps.quotaStore.check('demo', 1_000_000)).used).toBe(10);
    const access = gateway.logs.find((l) => l.msg === 'request completed');
    expect(access?.usageEstimated).toBeUndefined();
  });

  it.each([false, true])(
    'filters see masked text: PII never trips a rule aimed at raw values (stream: %s)',
    async (stream) => {
      start();
      // Masking runs before the input filter and unmasking after the output filter, so the
      // address is a placeholder whenever a filter looks at it.
      const masked = await chat('mail ops@corp.example', { stream });
      expect(masked.statusCode).toBe(200);
      const text = stream ? streamed(masked.body).text : completionText(masked);
      expect(text).toBe(`${ECHO_PREFIX}mail ops@corp.example`);
      // With masking off, the same rule sees the raw address.
      expectFiltered(await chat('mail ops@corp.example', { stream, key: UNMASKED_KEY }));
    },
  );
});
