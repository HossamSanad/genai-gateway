import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type {
  ChatChunk,
  ChatRequest,
  ChatResponse,
  Tenant,
  ToolCall,
} from '../../src/domain/index.js';
import { PromMetrics } from '../../src/observability/index.js';
import {
  MaskingModule,
  MaskingSession,
  StreamUnmasker,
  jsonStringBody,
  type PipelineContext,
} from '../../src/pipeline/index.js';
import { metricValue } from '../helpers/fixtures.js';
import { charOf, chunkingArb } from '../helpers/pii-arbitraries.js';

const tenant: Tenant = {
  id: 't',
  name: 'T',
  allowedModels: [],
  rateLimit: { requestsPerMinute: 1 },
  quota: { tokensPerDay: 1 },
  pipeline: { masking: true, contentFilter: true },
};
const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
const TOKEN = '0badc0de';

function ctx(session?: MaskingSession): PipelineContext {
  const state = new Map<string, unknown>();
  if (session) state.set('masking', session);
  return { tenant, requestId: 'r', state };
}

function tokens(...first: string[]): () => string {
  let n = 0;
  return () => first.shift() ?? (n++).toString(16).padStart(8, '0');
}

function module(...first: string[]): MaskingModule {
  return new MaskingModule(new PromMetrics(), { token: tokens(...first) });
}

async function collect(chunks: AsyncIterable<ChatChunk>): Promise<ChatChunk[]> {
  const out: ChatChunk[] = [];
  for await (const chunk of chunks) out.push(chunk);
  return out;
}

async function* from(chunks: readonly ChatChunk[]): AsyncGenerator<ChatChunk> {
  for (const chunk of chunks) {
    await Promise.resolve();
    yield chunk;
  }
}

/** Text and per-index arguments assembled from a chunk list, plus each call's first fragment. */
function assemble(chunks: readonly ChatChunk[]) {
  let text = '';
  const calls = new Map<number, { id?: string; name?: string; arguments: string }>();
  for (const chunk of chunks) {
    if (chunk.type === 'delta') text += chunk.content;
    if (chunk.type !== 'tool_call_delta') continue;
    const call = calls.get(chunk.index);
    if (!call) {
      calls.set(chunk.index, {
        ...(chunk.id === undefined ? {} : { id: chunk.id }),
        ...(chunk.name === undefined ? {} : { name: chunk.name }),
        arguments: chunk.argumentsDelta,
      });
    } else {
      expect(chunk.id).toBeUndefined();
      expect(chunk.name).toBeUndefined();
      call.arguments += chunk.argumentsDelta;
    }
  }
  return { text, calls };
}

describe('MaskingModule.onRequest with tools', () => {
  const request = (
    messages: ChatRequest['messages'],
    tools?: ChatRequest['tools'],
  ): ChatRequest => ({
    model: 'm',
    messages,
    ...(tools ? { tools } : {}),
  });

  it('masks tool results, earlier arguments and text with one placeholder per value', () => {
    const metrics = new PromMetrics();
    const masking = new MaskingModule(metrics, { token: tokens(TOKEN) });
    const masked = masking.onRequest(
      request([
        { role: 'user', content: 'Find orders of jane@example.com' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'c1', name: 'find', arguments: '{"email":"jane@example.com"}' }],
        },
        { role: 'tool', toolCallId: 'c1', content: '{"owner":"jane@example.com","n":2}' },
        { role: 'tool', toolCallId: 'c2', content: 'Call +49 30 1234567 for jane@example.com' },
      ]),
      ctx(),
    );
    const placeholder = `<EMAIL_1_${TOKEN}>`;
    expect(masked.messages).toEqual([
      { role: 'user', content: `Find orders of ${placeholder}` },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'c1', name: 'find', arguments: `{"email":"${placeholder}"}` }],
      },
      { role: 'tool', toolCallId: 'c1', content: `{"owner":"${placeholder}","n":2}` },
      { role: 'tool', toolCallId: 'c2', content: `Call <PHONE_1_${TOKEN}> for ${placeholder}` },
    ]);
    return expect(
      metricValue(metrics, 'gateway_pii_masked_total', { entity: 'email' }),
    ).resolves.toBe(4);
  });

  it('masks decoded JSON values, so escapes cannot hide an address', () => {
    const masked = module(TOKEN).onRequest(
      request([
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'c', name: 'f', arguments: '{"to":"jane\\u0040example.com"}' }],
        },
        { role: 'tool', toolCallId: 'c', content: '{"to":"jane\\u0040example.com"}' },
      ]),
      ctx(),
    );
    const call = masked.messages[0];
    expect(call?.role === 'assistant' && call.toolCalls?.[0]?.arguments).toBe(
      `{"to":"<EMAIL_1_${TOKEN}>"}`,
    );
    expect(masked.messages[1]?.content).toBe(`{"to":"<EMAIL_1_${TOKEN}>"}`);
  });

  it('masks keys that are PII and card numbers written as JSON numbers; keeps other bytes', () => {
    const args =
      '{ "contacts": { "jane@example.com": "vip" }, "card": 4111111111111111, "id": 12345678901234567890, "ratio": 0.4111111111111111 }';
    const masked = module(TOKEN).onRequest(
      request([
        { role: 'assistant', content: '', toolCalls: [{ id: 'c', name: 'f', arguments: args }] },
        { role: 'tool', toolCallId: 'c', content: 'ok' },
      ]),
      ctx(),
    );
    const call = masked.messages[0];
    expect(call?.role === 'assistant' && call.toolCalls?.[0]?.arguments).toBe(
      `{ "contacts": { "<EMAIL_1_${TOKEN}>": "vip" }, "card": "<CARD_1_${TOKEN}>", "id": 12345678901234567890, "ratio": 0.4111111111111111 }`,
    );
  });

  it('masks arguments that are not valid JSON as plain text', () => {
    const masked = module(TOKEN).onRequest(
      request([{ role: 'tool', toolCallId: 'c', content: 'not json: jane@example.com' }]),
      ctx(),
    );
    expect(masked.messages[0]?.content).toBe(`not json: <EMAIL_1_${TOKEN}>`);
  });

  it('never masks tool definitions, names or call ids', () => {
    const tools = [
      {
        name: 'mail_jane',
        description: 'Writes to jane@example.com',
        parameters: {
          type: 'object',
          properties: { to: { type: 'string', default: 'jane@example.com' } },
        },
      },
    ];
    const masked = module(TOKEN).onRequest(
      request([{ role: 'user', content: 'hi' }], tools),
      ctx(),
    );
    expect(masked.tools).toEqual(tools);
  });

  it('re-draws the token when it occurs in arguments, ids or the decoded form of JSON', () => {
    const escaped = '\\u0030badc0de'; // decodes to 0badc0de
    for (const messages of [
      [{ role: 'tool', toolCallId: 'c', content: `{"x":"${escaped}"}` }],
      [{ role: 'tool', toolCallId: `id-${TOKEN}`, content: 'x' }],
      [
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'c', name: 'f', arguments: `{"x":"${TOKEN}"}` }],
        },
      ],
    ] as ChatRequest['messages'][]) {
      const c = ctx();
      module(TOKEN, '00000001').onRequest(request(messages), c);
      expect((c.state.get('masking') as MaskingSession).token).toBe('00000001');
    }
    const c = ctx();
    module(TOKEN, '00000001').onRequest(
      request([{ role: 'user', content: 'x' }], [{ name: 'f', description: `uses ${TOKEN}` }]),
      c,
    );
    expect((c.state.get('masking') as MaskingSession).token).toBe('00000001');
  });
});

describe('restoring tool-call arguments', () => {
  function session(...values: string[]): MaskingSession {
    const s = new MaskingSession(TOKEN);
    for (const value of values) s.placeholderFor('EMAIL', value);
    return s;
  }
  const response = (toolCalls: ToolCall[], content = ''): ChatResponse => ({
    content,
    toolCalls,
    finishReason: 'tool_calls',
    usage,
  });

  it('inserts the value JSON-escaped, so the arguments stay valid and decode to it', () => {
    const value = 'a"b\\c\n😀\u0001';
    const s = session(value);
    const restored = new MaskingModule(new PromMetrics()).onResponse(
      response([{ id: 'c', name: 'f', arguments: `{"to":"<EMAIL_1_${TOKEN}>"}` }]),
      ctx(s),
    );
    const args = restored.toolCalls?.[0]?.arguments ?? '';
    expect(JSON.parse(args)).toEqual({ to: value });
    expect(args).toBe(`{"to":"${jsonStringBody(value)}"}`);
  });

  it('restores placeholders written with \\u003c / \\u003e escapes in arguments, not in text', () => {
    const s = session('jane@example.com');
    const forms = [
      `\\u003cEMAIL_1_${TOKEN}\\u003e`,
      `\\u003CEMAIL_1_${TOKEN}\\u003E`,
      `<EMAIL_1_${TOKEN}\\u003e`,
      `\\u003cEMAIL_1_${TOKEN}>`,
    ];
    for (const form of forms) {
      expect(s.unmask(`{"to":"${form}"}`, 'json')).toBe('{"to":"jane@example.com"}');
      expect(s.unmask(form)).toBe(form);
    }
    // Another request's token, or a mangled placeholder, is left alone.
    expect(s.unmask('{"to":"\\u003cEMAIL_1_00000000\\u003e"}', 'json')).toBe(
      '{"to":"\\u003cEMAIL_1_00000000\\u003e"}',
    );
    expect(s.unmask(`{"to":"<EMAIL_2_${TOKEN}>"}`, 'json')).toBe(`{"to":"<EMAIL_2_${TOKEN}>"}`);
  });

  it('restores text and every call, leaving arguments that are not JSON restorable too', () => {
    const s = session('jane@example.com');
    const restored = new MaskingModule(new PromMetrics()).onResponse(
      response(
        [
          { id: 'a', name: 'f', arguments: `{"to":"<EMAIL_1_${TOKEN}>"}` },
          { id: 'b', name: 'g', arguments: `{"to": <EMAIL_1_${TOKEN}>` },
        ],
        `Writing to <EMAIL_1_${TOKEN}>.`,
      ),
      ctx(s),
    );
    expect(restored).toMatchObject({
      content: 'Writing to jane@example.com.',
      toolCalls: [
        { id: 'a', name: 'f', arguments: '{"to":"jane@example.com"}' },
        { id: 'b', name: 'g', arguments: '{"to": jane@example.com' },
      ],
    });
  });
});

/**
 * A session over arbitrary values (quotes, backslashes, control and astral characters), and a
 * model output: text plus up to three calls whose arguments are JSON objects with string values
 * mixing ordinary text and placeholders in any of their written forms.
 */
const scenarioArb = fc
  .array(
    fc.string({
      unit: fc.constantFrom('a', '"', '\\', '\n', '\u0001', '😀', 'é', '<', '>', ' '),
      minLength: 1,
      maxLength: 6,
    }),
    { minLength: 1, maxLength: 3 },
  )
  .chain((values) => {
    const session = new MaskingSession(TOKEN);
    const placeholders = values.map((value) => session.placeholderFor('EMAIL', value));
    const valueOf = new Map(placeholders.map((p, i) => [p, values[i] ?? '']));
    const indexArb = fc.nat({ max: placeholders.length - 1 });
    const plain = fc.string({ unit: charOf('xy <>"\\_E'), maxLength: 5 });
    // A piece of a JSON string value: [as written, as decoded].
    const jsonPiece = fc.oneof(
      plain.map((s) => [jsonStringBody(s), s] as const),
      fc
        .tuple(
          indexArb,
          fc.constantFrom('<', '\\u003c', '\\u003C'),
          fc.constantFrom('>', '\\u003e', '\\u003E'),
        )
        .map(([i, open, close]) => {
          const p = placeholders[i] ?? '';
          return [open + p.slice(1, -1) + close, valueOf.get(p) ?? ''] as const;
        }),
    );
    const callArb = fc
      .array(fc.tuple(fc.constantFrom('a', 'to', 'b\\"'), fc.array(jsonPiece, { maxLength: 4 })), {
        maxLength: 3,
      })
      .map((fields) => {
        const written = `{${fields.map(([k, parts]) => `"${k}":"${parts.map((p) => p[0]).join('')}"`).join(',')}}`;
        const expected = Object.fromEntries(
          fields.map(([k, parts]) => [
            JSON.parse(`"${k}"`) as string,
            parts.map((p) => p[1]).join(''),
          ]),
        );
        return { written, expected };
      });
    const textArb = fc
      .array(
        fc.oneof(
          plain,
          indexArb.map((i) => placeholders[i] ?? ''),
          indexArb.map((i) => (placeholders[i] ?? '').slice(0, 6)),
        ),
        { maxLength: 5 },
      )
      .map((parts) => parts.join(''));
    return fc.record({
      session: fc.constant(session),
      text: textArb,
      calls: fc.array(callArb, { maxLength: 3 }),
    });
  })
  .chain((scenario) =>
    fc.record({
      scenario: fc.constant(scenario),
      textChunks: chunkingArb(scenario.text),
      callChunks: fc.tuple(...scenario.calls.map((c) => chunkingArb(c.written)), fc.constant(null)),
      picks: fc.array(fc.nat(), { maxLength: 120 }),
    }),
  );

describe('streamed unmasking of text and tool calls', () => {
  it('equals the non-streamed result for any chunking and any interleaving', async () => {
    await fc.assert(
      fc.asyncProperty(scenarioArb, async ({ scenario, textChunks, callChunks, picks }) => {
        const { session, text, calls } = scenario;
        const channels: ChatChunk[][] = [
          textChunks.map((content) => ({ type: 'delta', content })),
          ...calls.map((_, i) => {
            const pieces = (callChunks[i] as string[] | undefined) ?? [];
            return pieces.map((argumentsDelta, j): ChatChunk => ({
              type: 'tool_call_delta',
              index: i,
              ...(j === 0 ? { id: `call_${i}`, name: `tool_${i}` } : {}),
              argumentsDelta,
            }));
          }),
        ];
        const merged: ChatChunk[] = [];
        const next = channels.map(() => 0);
        for (let p = 0; ; p += 1) {
          const open = channels.flatMap((c, i) => ((next[i] ?? 0) < c.length ? [i] : []));
          if (open.length === 0) break;
          const channel = open[(picks[p] ?? 0) % open.length] ?? 0;
          const chunk = channels[channel]?.[next[channel] ?? 0];
          if (chunk) merged.push(chunk);
          next[channel] = (next[channel] ?? 0) + 1;
        }
        merged.push({ type: 'done', finishReason: 'tool_calls', usage });

        const masking = new MaskingModule(new PromMetrics());
        const c = ctx(session);
        const out = await collect(masking.onStream(from(merged), c));
        const toolCalls = calls.map((call, i) => ({
          id: `call_${i}`,
          name: `tool_${i}`,
          arguments: call.written,
        }));
        const whole = masking.onResponse(
          { content: text, toolCalls, finishReason: 'tool_calls', usage },
          c,
        );

        expect(out.at(-1)?.type).toBe('done');
        const streamed = assemble(out.slice(0, -1));
        expect(streamed.text).toBe(whole.content);
        expect(streamed.calls.size).toBe(calls.length);
        for (const [i, call] of calls.entries()) {
          const got = streamed.calls.get(i);
          expect(got).toMatchObject({ id: `call_${i}`, name: `tool_${i}` });
          expect(got?.arguments).toBe(whole.toolCalls?.[i]?.arguments);
          expect(JSON.parse(got?.arguments ?? '')).toEqual(call.expected);
        }
        // A call's first fragment is passed on as soon as it arrives.
        const firstOut = out.findIndex((chunk) => chunk.type === 'tool_call_delta');
        const firstIn = merged.findIndex((chunk) => chunk.type === 'tool_call_delta');
        if (firstIn >= 0) {
          expect(out[firstOut]).toMatchObject({ id: (merged[firstIn] as { id: string }).id });
        }
      }),
      { numRuns: 300 },
    );
  });

  it('JSON hold-back is minimal and never cuts a placeholder in any written form', () => {
    const session = new MaskingSession(TOKEN);
    session.placeholderFor('EMAIL', 'a"b');
    const forms = session.forms('json');
    const longest = Math.max(...forms.map((f) => f.length));
    const completionArb = fc
      .array(
        fc.oneof(
          fc.constantFrom(...forms),
          fc
            .tuple(fc.constantFrom(...forms), fc.nat())
            .map(([f, n]) => f.slice(0, 1 + (n % (f.length - 1)))),
          fc.string({ unit: charOf('ab\\u003<>"'), maxLength: 6 }),
        ),
        { maxLength: 10 },
      )
      .map((parts) => parts.join(''));
    fc.assert(
      fc.property(
        completionArb.chain((completion) =>
          fc.record({ completion: fc.constant(completion), chunks: chunkingArb(completion) }),
        ),
        ({ completion, chunks }) => {
          const unmasker = new StreamUnmasker(session, 'json');
          let received = '';
          let emitted = '';
          for (const chunk of chunks) {
            received += chunk;
            emitted += unmasker.push(chunk);
            let required = 0;
            for (let p = 0; p < received.length; p += 1) {
              const suffix = received.slice(p);
              if (forms.some((f) => f.length > suffix.length && f.startsWith(suffix))) {
                required = suffix.length;
                break;
              }
            }
            expect(unmasker.held).toBe(required);
            expect(unmasker.held).toBeLessThan(longest);
          }
          expect(emitted + unmasker.flush()).toBe(session.unmask(completion, 'json'));
        },
      ),
    );
  });

  it('passes a first fragment on even while its arguments are held back', async () => {
    const session = new MaskingSession(TOKEN);
    session.placeholderFor('EMAIL', 'jane@example.com');
    const out = await collect(
      new MaskingModule(new PromMetrics()).onStream(
        from([
          { type: 'tool_call_delta', index: 0, id: 'c', name: 'f', argumentsDelta: '{"to":"<EMA' },
          { type: 'tool_call_delta', index: 1, id: 'd', name: 'g', argumentsDelta: '{}' },
          { type: 'tool_call_delta', index: 0, argumentsDelta: `IL_1_${TOKEN}>"}` },
          { type: 'done', finishReason: 'tool_calls', usage },
        ]),
        ctx(session),
      ),
    );
    expect(out).toEqual([
      { type: 'tool_call_delta', index: 0, id: 'c', name: 'f', argumentsDelta: '{"to":"' },
      { type: 'tool_call_delta', index: 1, id: 'd', name: 'g', argumentsDelta: '{}' },
      { type: 'tool_call_delta', index: 0, argumentsDelta: 'jane@example.com"}' },
      { type: 'done', finishReason: 'tool_calls', usage },
    ]);
  });

  it('flushes held text before held arguments, and both when the stream ends without done', async () => {
    const session = new MaskingSession(TOKEN);
    session.placeholderFor('EMAIL', 'jane@example.com');
    const out = await collect(
      new MaskingModule(new PromMetrics()).onStream(
        from([
          { type: 'tool_call_delta', index: 0, id: 'c', name: 'f', argumentsDelta: '{"to":"<EMA' },
          { type: 'delta', content: 'see <EM' },
        ]),
        ctx(session),
      ),
    );
    expect(out).toEqual([
      { type: 'tool_call_delta', index: 0, id: 'c', name: 'f', argumentsDelta: '{"to":"' },
      { type: 'delta', content: 'see ' },
      { type: 'delta', content: '<EM' },
      { type: 'tool_call_delta', index: 0, argumentsDelta: '<EMA' },
    ]);
  });
});
