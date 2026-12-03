import { afterEach, describe, expect, it } from 'vitest';
import { hashApiKey } from '../../src/auth/index.js';
import type { MockProviderConfig } from '../../src/config/index.js';
import type { ChatChunk, ChatRequest, ChatResponse } from '../../src/domain/index.js';
import type { ErrorEnvelope } from '../../src/errors.js';
import {
  MockProvider,
  ProviderRegistry,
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

/** Delegates to the mock provider and records exactly what it was asked. */
class RecordingProvider implements Provider {
  readonly id = 'mock';
  readonly requests: ChatRequest[] = [];

  constructor(private readonly inner: Provider) {}

  chat(req: ChatRequest, ctx: CallContext): Promise<ChatResponse> {
    this.requests.push(structuredClone(req));
    return this.inner.chat(req, ctx);
  }

  chatStream(req: ChatRequest, ctx: CallContext): AsyncIterable<ChatChunk> {
    this.requests.push(structuredClone(req));
    return this.inner.chatStream(req, ctx);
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

function start(): void {
  const config = pipelineConfig();
  gateway = createTestGateway(config, (deps) => {
    const mockConfig = config.providers.find((p) => p.id === 'mock') as MockProviderConfig;
    provider = new RecordingProvider(
      new MockProvider(mockConfig, { clock: deps.clock, random: () => 0 }),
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
    expect(chunks.at(-1)?.usage).toEqual({
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
    });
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
