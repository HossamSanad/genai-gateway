import { afterEach, describe, expect, it } from 'vitest';
import { FakeUpstream } from '../helpers/fake-upstream.js';
import {
  auth,
  createTestGateway,
  metricValue,
  parseSse,
  rawTestConfig,
  testConfig,
  type TestGateway,
} from '../helpers/fixtures.js';
import { replayOllama, type OllamaFixture } from '../helpers/ollama-fixtures.js';

/**
 * The whole gateway (validation, masking, content filter, routing, the openai-compatible adapter)
 * against bytes captured from Ollama 0.40.19 with qwen2.5:1.5b (test/fixtures/ollama).
 */

let gateway: TestGateway;
let upstream: FakeUpstream;

afterEach(async () => {
  await gateway.app.close();
  await upstream.close();
});

const EMAIL = 'jane.doe@example.com';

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

async function start(fixture: OllamaFixture, toolChoice?: 'native' | 'emulated') {
  upstream = await FakeUpstream.start(replayOllama(fixture));
  const raw = rawTestConfig();
  raw.server = { port: 0, bodyLimitBytes: 65_536 };
  raw.providers = [
    ...(raw.providers as unknown[]),
    {
      id: 'ollama',
      type: 'openai-compatible',
      baseUrl: `${upstream.url}/v1`,
      ...(toolChoice ? { toolChoice } : {}),
    },
  ];
  raw.models = [
    ...(raw.models as unknown[]),
    {
      alias: 'local',
      targets: [
        { provider: 'ollama', model: 'qwen2.5:1.5b' },
        { provider: 'mock', model: 'mock-1' },
      ],
    },
  ];
  const tenants = raw.tenants as { allowedModels: string[] }[];
  tenants[0]?.allowedModels.push('local');
  raw.contentFilter = {
    rules: [{ id: 'no-keys', pattern: 'BEGIN (RSA|EC) PRIVATE KEY', action: 'block' }],
  };
  gateway = createTestGateway(testConfig(raw));
}

function chat(body: Record<string, unknown>) {
  return gateway.app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { 'content-type': 'application/json', ...auth() },
    payload: JSON.stringify({ model: 'local', ...body }),
  });
}

interface StreamedChunk {
  choices: {
    delta: {
      content?: string;
      tool_calls?: { index: number; id?: string; function: { name?: string; arguments: string } }[];
    };
    finish_reason: string | null;
  }[];
  usage?: unknown;
}

function assemble(body: string) {
  const events = parseSse(body);
  const chunks = events.slice(0, -1).map((e) => JSON.parse(e) as StreamedChunk);
  const calls: { id?: string; name?: string; arguments: string }[] = [];
  for (const chunk of chunks) {
    for (const fragment of chunk.choices[0]?.delta.tool_calls ?? []) {
      const call = (calls[fragment.index] ??= { arguments: '' });
      call.id ??= fragment.id;
      call.name ??= fragment.function.name;
      call.arguments += fragment.function.arguments;
    }
  }
  return {
    done: events.at(-1) === '[DONE]',
    text: chunks.map((c) => c.choices[0]?.delta.content ?? '').join(''),
    calls,
    finish: chunks.at(-1)?.choices[0]?.finish_reason,
    usage: chunks.at(-1)?.usage,
  };
}

describe('recorded Ollama traffic through the gateway', () => {
  it('a plain completion, with the usage Ollama reported', async () => {
    await start('chat');
    const res = await chat({
      messages: [{ role: 'user', content: 'Say hello in five words.' }],
      temperature: 0,
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-gateway-provider']).toBe('ollama');
    expect(res.json()).toMatchObject({
      choices: [{ message: { content: 'Hello there!' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 35, completion_tokens: 4, total_tokens: 39 },
    });
  });

  it('a stream whose usage comes in a separate chunk with empty choices', async () => {
    await start('chat-stream');
    const res = await chat({
      messages: [{ role: 'user', content: 'Say hello in five words.' }],
      stream: true,
      stream_options: { include_usage: true },
    });
    const sent = upstream.requests[0]?.body as Record<string, unknown>;
    expect(sent.stream_options).toEqual({ include_usage: true });
    expect(assemble(res.body)).toEqual({
      done: true,
      text: 'Hello there!',
      calls: [],
      finish: 'stop',
      usage: { prompt_tokens: 35, completion_tokens: 4, total_tokens: 39 },
    });
  });

  it('a tool call whose arguments hold the placeholder in \\u003c escapes: the client gets the address', async () => {
    await start('tool-call');
    const res = await chat({
      messages: [{ role: 'user', content: `Where is my order? My e-mail is ${EMAIL}.` }],
      tools,
    });
    const upstreamBody = JSON.stringify(upstream.requests[0]?.body);
    expect(upstreamBody).not.toContain(EMAIL);
    expect(upstreamBody).toMatch(/<EMAIL_1_[0-9a-f]{8}>/);
    expect(res.json()).toMatchObject({
      choices: [
        {
          message: {
            content: null,
            tool_calls: [
              {
                type: 'function',
                function: { name: 'lookup_order', arguments: JSON.stringify({ email: EMAIL }) },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
    });
  });

  it('streamed parallel calls, each whole in one fragment: both arrive, the address restored', async () => {
    await start('tool-call-stream');
    const res = await chat({
      messages: [
        {
          role: 'user',
          content: `Where is my order, and what time is it? My e-mail is ${EMAIL}. call:lookup_order email=${EMAIL} call:get_time`,
        },
      ],
      tools,
      stream: true,
    });
    expect(JSON.stringify(upstream.requests[0]?.body)).not.toContain(EMAIL);
    const result = assemble(res.body);
    expect(result).toMatchObject({ done: true, finish: 'tool_calls' });
    expect(result.calls).toEqual([
      {
        id: expect.stringMatching(/^call_/) as string,
        name: 'lookup_order',
        arguments: JSON.stringify({ email: EMAIL }),
      },
      { id: expect.stringMatching(/^call_/) as string, name: 'get_time', arguments: '{}' },
    ]);
    expect(result.usage).toEqual({ prompt_tokens: 230, completion_tokens: 44, total_tokens: 274 });
  });

  it('natively, tool_choice none reaches Ollama, which calls a tool anyway', async () => {
    await start('tool-choice-none');
    const res = await chat({
      messages: [{ role: 'user', content: `Where is my order? My e-mail is ${EMAIL}.` }],
      tools,
      tool_choice: 'none',
    });
    expect(upstream.requests[0]?.body).toMatchObject({ tool_choice: 'none' });
    expect(res.json()).toMatchObject({ choices: [{ finish_reason: 'tool_calls' }] });
  });

  it('emulated, tool_choice none offers Ollama no tools', async () => {
    await start('tool-choice-required', 'emulated');
    const res = await chat({
      messages: [{ role: 'user', content: 'What is 2 + 2? Answer in one word.' }],
      tools,
      tool_choice: 'none',
    });
    expect(upstream.requests[0]?.body).not.toHaveProperty('tools');
    expect(upstream.requests[0]?.body).not.toHaveProperty('tool_choice');
    expect(res.json()).toMatchObject({
      choices: [{ message: { content: '4' }, finish_reason: 'stop' }],
    });
  });

  it('a model that is not pulled is not_found: no retry, straight to the fallback', async () => {
    await start('model-not-found');
    const res = await chat({ messages: [{ role: 'user', content: 'Hi' }] });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-gateway-provider']).toBe('mock');
    expect(res.headers['x-gateway-attempts']).toBe('2');
    expect(upstream.requests).toHaveLength(1);
    expect(
      await metricValue(gateway.metrics, 'gateway_upstream_attempts_total', {
        provider: 'ollama',
        outcome: 'not_found',
      }),
    ).toBe(1);
  });
});
