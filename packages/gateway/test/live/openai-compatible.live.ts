/**
 * Live tests: the gateway in front of a real OpenAI-compatible server and model. Not part of
 * `npm test` or CI (a separate Vitest config, `npm run test:live`), and skipped unless
 * LIVE_OPENAI_COMPAT_BASE_URL and LIVE_MODEL are set. Models are not deterministic, so the
 * assertions are the gateway's invariants (what the provider may see, what the client must get
 * back, protocol shape), not the model's wording; rates are printed, not asserted.
 *
 *   LIVE_OPENAI_COMPAT_BASE_URL=http://localhost:11434/v1 LIVE_MODEL=qwen2.5:1.5b \
 *   LIVE_TOOL_CHOICE=emulated npm run test:live
 *
 * Optional: LIVE_OPENAI_COMPAT_API_KEY (sent as a bearer token), LIVE_TOOL_CHOICE (`native`
 * by default, `emulated` for Ollama), LIVE_RUNS (repetitions of the masking and tool runs, 5).
 */
import { createServer, request as httpRequest, type Server } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { hashApiKey } from '../../src/auth/index.js';
import { parseConfig } from '../../src/config/index.js';
import { buildDeps } from '../../src/container.js';
import { createLogger, PromMetrics } from '../../src/observability/index.js';

const baseUrl = process.env.LIVE_OPENAI_COMPAT_BASE_URL ?? '';
const model = process.env.LIVE_MODEL ?? '';
const toolChoice = process.env.LIVE_TOOL_CHOICE === 'emulated' ? 'emulated' : 'native';
const runs = Number(process.env.LIVE_RUNS ?? 5);
const enabled = baseUrl !== '' && model !== '';

const KEY = 'gk_live_test_key';
const EMAIL = 'jane.doe@example.com';
const IBAN = 'DE89 3704 0044 0532 0130 00';
const CARD = '4111 1111 1111 1111';

const tools = [
  {
    type: 'function',
    function: {
      name: 'lookup_order',
      description: 'Finds the orders placed with an e-mail address.',
      parameters: {
        type: 'object',
        properties: { email: { type: 'string', description: 'The customer e-mail address' } },
        required: ['email'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_time',
      description: 'Returns the current time in UTC.',
      parameters: { type: 'object', properties: {} },
    },
  },
];

interface Exchange {
  request: string;
  response: string;
}

/** Everything the gateway sent upstream and received back, by request. */
const exchanges: Exchange[] = [];

let proxy: Server | undefined;
let proxyBaseUrl = '';

/**
 * A recording proxy between the gateway and the server: what the provider receives and returns
 * is then observed on the wire, independent of the gateway's own code.
 */
async function startRecordingProxy(): Promise<void> {
  const target = new URL(baseUrl);
  const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
  const server = createServer((req, res) => {
    const exchange: Exchange = { request: '', response: '' };
    exchanges.push(exchange);
    const sent: Buffer[] = [];
    req.on('data', (chunk: Buffer) => sent.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(sent);
      exchange.request = body.toString('utf8');
      const upstream = send(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port,
          path: req.url,
          method: req.method,
          headers: { ...req.headers, host: target.host },
        },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
          const received: Buffer[] = [];
          upstreamRes.on('data', (chunk: Buffer) => {
            received.push(chunk);
            res.write(chunk);
          });
          upstreamRes.on('end', () => {
            exchange.response = Buffer.concat(received).toString('utf8');
            res.end();
          });
          upstreamRes.on('error', () => res.destroy());
        },
      );
      upstream.on('error', () => res.destroy());
      // The gateway gave up (client disconnect, timeout): so does the proxy.
      res.on('close', () => {
        if (!res.writableFinished) upstream.destroy();
      });
      upstream.end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  proxy = server;
  const { port } = server.address() as AddressInfo;
  proxyBaseUrl = `http://127.0.0.1:${port}${target.pathname.replace(/\/+$/, '')}`;
}

function config(timeoutMs: number) {
  return parseConfig(
    {
      server: {
        port: 0,
        host: '127.0.0.1',
        bodyLimitBytes: 262_144,
        socketIdleTimeoutMs: timeoutMs + 60_000,
      },
      providers: [
        {
          id: 'live',
          type: 'openai-compatible',
          baseUrl: proxyBaseUrl,
          toolChoice,
          ...(process.env.LIVE_OPENAI_COMPAT_API_KEY ? { apiKeyEnv: 'LIVE_KEY' } : {}),
        },
        { id: 'mock', type: 'mock' },
      ],
      models: [
        { alias: 'live', targets: [{ provider: 'live', model }] },
        {
          alias: 'live-fallback',
          targets: [
            { provider: 'live', model },
            { provider: 'mock', model: 'mock-1' },
          ],
        },
        {
          alias: 'missing-model',
          targets: [
            { provider: 'live', model: 'genai-gateway-live-test-no-such-model' },
            { provider: 'mock', model: 'mock-1' },
          ],
        },
      ],
      resilience: { timeoutMs, maxRetries: 1, backoffBaseMs: 50, backoffMaxMs: 200 },
      templates: [
        {
          id: 'summarize',
          messages: [
            { role: 'system', content: 'You summarize text in three short bullet points.' },
            { role: 'user', content: '{{text}}' },
          ],
        },
      ],
      contentFilter: {
        rules: [{ id: 'no-keys', pattern: 'BEGIN (RSA|EC|OPENSSH) PRIVATE KEY', action: 'block' }],
      },
      tenants: [
        {
          id: 'live',
          name: 'Live',
          apiKeyHashes: [hashApiKey(KEY)],
          allowedModels: ['live', 'live-fallback', 'missing-model'],
          rateLimit: { requestsPerMinute: 10_000 },
          quota: { tokensPerDay: 100_000_000 },
          pipeline: { masking: true, contentFilter: true },
        },
      ],
    },
    {},
  );
}

interface Gateway {
  url: string;
  logs: string[];
  close: () => Promise<void>;
}

async function startGateway(timeoutMs: number): Promise<Gateway> {
  const logs: string[] = [];
  const deps = buildDeps(config(timeoutMs), {
    env: { LIVE_KEY: process.env.LIVE_OPENAI_COMPAT_API_KEY ?? '' },
    metrics: new PromMetrics(),
    logger: createLogger({
      level: 'info',
      destination: new Writable({
        write(chunk: Buffer, _encoding, callback) {
          logs.push(chunk.toString('utf8'));
          callback();
        },
      }),
    }),
  });
  const app = buildApp(deps);
  await app.listen({ host: '127.0.0.1', port: 0 });
  const { port } = app.server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, logs, close: () => app.close() };
}

interface Completion {
  choices: {
    message: {
      content: string | null;
      tool_calls?: { id: string; function: { name: string; arguments: string } }[];
    };
    finish_reason: string;
  }[];
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

interface Streamed {
  status: number;
  headers: Headers;
  events: string[];
  text: string;
  contentChunks: number;
  firstContentMs: number | undefined;
  calls: { id?: string; name?: string; arguments: string }[];
  finish: string | undefined;
  usage: Completion['usage'] | undefined;
}

let gateway: Gateway;

function post(body: Record<string, unknown>, signal?: AbortSignal) {
  return fetch(`${gateway.url}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
}

async function complete(body: Record<string, unknown>) {
  const res = await post(body);
  return { res, body: (await res.json()) as Completion };
}

async function stream(body: Record<string, unknown>): Promise<Streamed> {
  const started = performance.now();
  const res = await post({ ...body, stream: true });
  const result: Streamed = {
    status: res.status,
    headers: res.headers,
    events: [],
    text: '',
    contentChunks: 0,
    firstContentMs: undefined,
    calls: [],
    finish: undefined,
    usage: undefined,
  };
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const bytes of res.body ?? []) {
    buffer += decoder.decode(bytes as Uint8Array, { stream: true });
    let end: number;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const data = buffer.slice(0, end).replace(/^data: /, '');
      buffer = buffer.slice(end + 2);
      result.events.push(data);
      if (data === '[DONE]') continue;
      const chunk = JSON.parse(data) as {
        choices?: {
          delta: {
            content?: string;
            tool_calls?: {
              index: number;
              id?: string;
              function: { name?: string; arguments: string };
            }[];
          };
          finish_reason: string | null;
        }[];
        usage?: Completion['usage'];
      };
      const choice = chunk.choices?.[0];
      if (chunk.usage) result.usage = chunk.usage;
      if (choice?.finish_reason) result.finish = choice.finish_reason;
      if (choice?.delta.content) {
        result.firstContentMs ??= performance.now() - started;
        result.contentChunks += 1;
        result.text += choice.delta.content;
      }
      for (const fragment of choice?.delta.tool_calls ?? []) {
        const call = (result.calls[fragment.index] ??= { arguments: '' });
        call.id ??= fragment.id;
        call.name ??= fragment.function.name;
        call.arguments += fragment.function.arguments;
      }
    }
  }
  return result;
}

/** Waits for the proxy to finish recording the last response. */
async function settled(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 50));
}

function upstreamSince(mark: number): Exchange[] {
  return exchanges.slice(mark);
}

/**
 * Placeholders of the given requests, written intact (plain or JSON-escaped): the gateway must
 * have restored every one of them. A placeholder the model mangled cannot be, and is not matched.
 */
function intactPlaceholders(sent: readonly Exchange[]): RegExp {
  const tokens = new Set(
    sent.flatMap(({ request }) =>
      [...request.matchAll(/<[A-Z]+_\d+_([0-9a-f]{8})>/g)].map((m) => m[1]),
    ),
  );
  const alternatives = [...tokens].join('|') || 'no-placeholder-was-sent';
  return new RegExp(`(<|\\\\u003c)[A-Z]+_\\d+_(${alternatives})(>|\\\\u003e)`);
}

function expectNoRawPii(sent: readonly Exchange[]): void {
  expect(sent.length).toBeGreaterThan(0);
  for (const { request } of sent) {
    for (const value of [EMAIL, IBAN, CARD, '4111111111111111']) {
      expect(request).not.toContain(value);
    }
  }
}

const report: string[] = [];

describe.skipIf(!enabled)(`live openai-compatible server (${model} at ${baseUrl})`, () => {
  beforeAll(async () => {
    await startRecordingProxy();
    gateway = await startGateway(120_000);
    // Loads the model, so later timings do not include the load.
    await complete({ model: 'live', messages: [{ role: 'user', content: 'Hi' }], max_tokens: 5 });
  }, 300_000);

  afterAll(async () => {
    await gateway.close();
    proxy?.closeAllConnections();
    proxy?.close();
    process.stdout.write(
      `\nLive results (${model}, toolChoice ${toolChoice}):\n${report.join('\n')}\n`,
    );
  });

  it('non-streamed: an answer and the usage the server reported', async () => {
    const { res, body } = await complete({
      model: 'live',
      temperature: 0,
      messages: [{ role: 'user', content: 'Name three primary colours.' }],
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-gateway-provider')).toBe('live');
    expect(body.choices[0]?.message.content?.length).toBeGreaterThan(0);
    expect(body.choices[0]?.finish_reason).toBe('stop');
    expect(body.usage.prompt_tokens).toBeGreaterThan(0);
    expect(body.usage.completion_tokens).toBeGreaterThan(0);
  });

  it('streamed: chunks as they come, usage on the last chunk, then [DONE]', async () => {
    const mark = exchanges.length;
    const result = await stream({
      model: 'live',
      temperature: 0,
      messages: [
        { role: 'user', content: 'Write about 80 words on why bridges need maintenance.' },
      ],
    });
    await settled();
    expect(result.status).toBe(200);
    expect(result.events.at(-1)).toBe('[DONE]');
    expect(result.contentChunks).toBeGreaterThan(5);
    expect(result.finish).toBe('stop');
    expect(result.usage?.completion_tokens).toBeGreaterThan(0);
    const upstreamUsage = (upstreamSince(mark)[0]?.response ?? '')
      .split('\n')
      .filter((line) => line.startsWith('data: {'))
      .map((line) => (JSON.parse(line.slice(6)) as { usage?: Completion['usage'] }).usage)
      .find((usage) => usage !== undefined);
    report.push(
      `- stream: ${result.contentChunks} content chunks, first after ${Math.round(result.firstContentMs ?? 0)} ms, ` +
        `usage ${JSON.stringify(result.usage)}, ${upstreamUsage ? 'as the server reported' : 'estimated: the server reported none'}`,
    );
    if (upstreamUsage) {
      expect(result.usage?.prompt_tokens).toBe(upstreamUsage.prompt_tokens);
      expect(result.usage?.completion_tokens).toBe(upstreamUsage.completion_tokens);
    }
  });

  it('a prompt template', async () => {
    const { res, body } = await complete({
      model: 'live',
      template: {
        id: 'summarize',
        variables: { text: 'Gateways centralise authentication, rate limits and routing.' },
      },
    });
    expect(res.status).toBe(200);
    expect(body.choices[0]?.message.content?.length).toBeGreaterThan(0);
  });

  it('masking: the server never sees the values; every placeholder it returns is restored', async () => {
    const mark = exchanges.length;
    let restored = 0;
    for (let i = 0; i < runs; i += 1) {
      const { body } = await complete({
        model: 'live',
        messages: [
          {
            role: 'user',
            content: `Repeat these three values back exactly as written, one per line, with nothing else:\n${EMAIL}\n${IBAN}\n${CARD}`,
          },
        ],
      });
      const content = body.choices[0]?.message.content ?? '';
      await settled();
      expect(content).not.toMatch(intactPlaceholders(upstreamSince(mark)));
      if ([EMAIL, IBAN, CARD].every((value) => content.includes(value))) restored += 1;
    }
    await settled();
    expectNoRawPii(upstreamSince(mark));
    report.push(`- masking round trip: all three values back in ${restored} of ${runs} runs`);
  });

  it('tool calls, non-streamed and streamed: the client gets the address, the server a placeholder', async () => {
    const mark = exchanges.length;
    let calls = 0;
    let realAddress = 0;
    for (let i = 0; i < runs; i += 1) {
      const ask = {
        model: 'live',
        tools,
        messages: [{ role: 'user', content: `Where is my order? My e-mail is ${EMAIL}.` }],
      };
      const { body } = await complete(ask);
      const streamed = await stream(ask);
      expect(streamed.events.at(-1)).toBe('[DONE]');
      const results = [
        {
          finish: body.choices[0]?.finish_reason,
          calls: (body.choices[0]?.message.tool_calls ?? []).map((c) => c.function),
        },
        { finish: streamed.finish, calls: streamed.calls },
      ];
      for (const result of results) {
        if (result.calls.length === 0) continue;
        calls += 1;
        expect(result.finish).toBe('tool_calls');
        for (const call of result.calls) {
          expect(call.name).toMatch(/^(lookup_order|get_time)$/);
          await settled();
          expect(call.arguments).not.toMatch(intactPlaceholders(upstreamSince(mark)));
          // Arguments stay valid JSON after restoring.
          const args = JSON.parse(call.arguments) as Record<string, unknown>;
          if (call.name === 'lookup_order' && args.email === EMAIL) realAddress += 1;
        }
      }
    }
    await settled();
    expectNoRawPii(upstreamSince(mark));
    expect(calls).toBeGreaterThan(0);
    report.push(
      `- tool calls: ${calls} of ${2 * runs} answers called a tool; lookup_order got the real address in ${realAddress}`,
    );
  });

  it('an agent loop runs to a text answer; the tool gets the real address', async () => {
    const mark = exchanges.length;
    const messages: Record<string, unknown>[] = [
      { role: 'user', content: `Where is my order, and what time is it? My e-mail is ${EMAIL}.` },
    ];
    const received: string[] = [];
    let answer: string | undefined;
    for (let turn = 0; turn < 4 && answer === undefined; turn += 1) {
      const result = await stream({ model: 'live', tools, messages });
      expect(result.events.at(-1)).toBe('[DONE]');
      if (result.finish !== 'tool_calls') {
        answer = result.text;
        break;
      }
      messages.push({
        role: 'assistant',
        content: result.text || null,
        tool_calls: result.calls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: call.arguments },
        })),
      });
      for (const call of result.calls) {
        received.push(call.arguments);
        const args = JSON.parse(call.arguments) as { email?: string };
        const output =
          call.name === 'lookup_order'
            ? { email: args.email, orders: args.email === EMAIL ? [{ id: 'A-1042' }] : [] }
            : { utc: '2026-12-04T05:10' };
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(output) });
      }
    }
    await settled();
    expect(answer).toBeDefined();
    expect(received.join(' ')).not.toMatch(intactPlaceholders(upstreamSince(mark)));
    expectNoRawPii(upstreamSince(mark));
    report.push(
      `- agent loop: tool arguments ${received.join(' ') || '(the model answered without a call)'}`,
    );
  });

  it('tool_choice none: no call comes back; parallel_tool_calls false: at most one', async () => {
    const both = `Where is my order, and what time is it? My e-mail is ${EMAIL}.`;
    for (let i = 0; i < runs; i += 1) {
      const none = await complete({
        model: 'live',
        tools,
        tool_choice: 'none',
        messages: [{ role: 'user', content: both }],
      });
      expect(none.body.choices[0]?.message.tool_calls).toBeUndefined();
      const single = await stream({
        model: 'live',
        tools,
        parallel_tool_calls: false,
        messages: [{ role: 'user', content: both }],
      });
      expect(single.calls.length).toBeLessThanOrEqual(1);
    }
  });

  it('a model the server does not have is not_found and falls back at once', async () => {
    const res = await post({ model: 'missing-model', messages: [{ role: 'user', content: 'Hi' }] });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-gateway-provider')).toBe('mock');
    expect(res.headers.get('x-gateway-attempts')).toBe('2');
  });

  it('a client that disconnects mid-stream is recorded as 499', async () => {
    const controller = new AbortController();
    const res = await post(
      {
        model: 'live',
        stream: true,
        messages: [{ role: 'user', content: 'Write a 1000-word essay on the history of bridges.' }],
      },
      controller.signal,
    );
    const reader = res.body?.getReader();
    await reader?.read();
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(gateway.logs.join('')).toMatch(/"status":499/);
  });

  it('a per-attempt timeout shorter than the first token falls back to the mock', async () => {
    const strict = await startGateway(1);
    try {
      const res = await fetch(`${strict.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'live-fallback',
          messages: [{ role: 'user', content: 'Write a haiku about rivers.' }],
        }),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('x-gateway-provider')).toBe('mock');
      // One try and one retry on the live target, then the mock.
      expect(res.headers.get('x-gateway-attempts')).toBe('3');
    } finally {
      await strict.close();
    }
  });
});
