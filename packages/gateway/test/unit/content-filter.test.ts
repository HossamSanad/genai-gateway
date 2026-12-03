import { Writable } from 'node:stream';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { ContentFilterRule } from '../../src/config/index.js';
import type { ChatChunk, ChatRequest, ChatResponse, Tenant } from '../../src/domain/index.js';
import { GatewayError } from '../../src/errors.js';
import { NoopTracer, PromMetrics, createLogger } from '../../src/observability/index.js';
import {
  ContentFilterModule,
  DEFAULT_HOLD_BACK_CHARS,
  MaskingModule,
  Pipeline,
  type ContentFilterOptions,
  type PipelineContext,
} from '../../src/pipeline/index.js';
import { metricValue } from '../helpers/fixtures.js';
import { charOf, chunkingArb } from '../helpers/pii-arbitraries.js';

const tenant = (pipeline: Tenant['pipeline'] = { masking: true, contentFilter: true }): Tenant => ({
  id: 't',
  name: 'T',
  allowedModels: [],
  rateLimit: { requestsPerMinute: 1 },
  quota: { tokensPerDay: 1 },
  pipeline,
});

function ctx(t: Tenant = tenant()): PipelineContext {
  return { tenant: t, requestId: 'req-1', state: new Map() };
}

function rule(
  partial: Partial<ContentFilterRule> & { id: string; pattern: string },
): ContentFilterRule {
  return { flags: '', action: 'block', applyTo: 'both', ...partial };
}

const usage = { promptTokens: 3, completionTokens: 4, totalTokens: 7 };

function request(...contents: string[]): ChatRequest {
  return { model: 'm', messages: contents.map((content) => ({ role: 'user', content })) };
}

function response(content: string): ChatResponse {
  return { content, finishReason: 'stop', usage };
}

async function* stream(parts: readonly string[], done = true): AsyncGenerator<ChatChunk> {
  for (const content of parts) {
    await Promise.resolve();
    yield { type: 'delta', content };
  }
  if (done) yield { type: 'done', finishReason: 'stop', usage };
}

async function collect(chunks: AsyncIterable<ChatChunk>): Promise<ChatChunk[]> {
  const out: ChatChunk[] = [];
  for await (const chunk of chunks) out.push(chunk);
  return out;
}

const deltas = (chunks: readonly ChatChunk[]) =>
  chunks.flatMap((c) => (c.type === 'delta' ? [c.content] : []));

function setup(rules: ContentFilterRule[], options?: ContentFilterOptions) {
  const lines: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      lines.push(chunk.toString('utf8'));
      callback();
    },
  });
  const metrics = new PromMetrics();
  const logger = createLogger({ level: 'debug', destination });
  const filter = new ContentFilterModule(rules, { metrics, logger }, options);
  return { filter, metrics, lines };
}

const count = (metrics: PromMetrics, labels: Record<string, string>) =>
  metricValue(metrics, 'gateway_content_filter_total', labels);

describe('ContentFilterModule input stage', () => {
  it('blocks on the first matching block rule, without echoing the match', async () => {
    const { filter, metrics, lines } = setup([
      rule({ id: 'no-keys', pattern: 'BEGIN (RSA|EC) PRIVATE KEY', flags: 'i' }),
      rule({ id: 'no-secret', pattern: 'secret' }),
    ]);
    let thrown: unknown;
    try {
      filter.onRequest(request('hello', 'here: begin rsa private key and a secret'), ctx());
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(GatewayError);
    expect((thrown as GatewayError).code).toBe('content_filtered');
    expect((thrown as GatewayError).message).not.toMatch(/rsa|secret|no-keys/i);
    expect(await count(metrics, { rule: 'no-keys', action: 'block', stage: 'input' })).toBe(1);
    expect(await count(metrics, { rule: 'no-secret', action: 'block', stage: 'input' })).toBe(
      undefined,
    );
    const log = lines.join('');
    expect(log).toContain('"rule":"no-keys"');
    expect(log).toContain('"requestId":"req-1"');
    expect(log).not.toMatch(/private key|secret"/i);
  });

  it('records flag rules and lets the request through unchanged', async () => {
    const { filter, metrics } = setup([
      rule({ id: 'mentions-competitor', pattern: 'acme', flags: 'i', action: 'flag' }),
    ]);
    const req = request('ACME is great', 'acme again');
    expect(filter.onRequest(req, ctx())).toBe(req);
    expect(
      await count(metrics, { rule: 'mentions-competitor', action: 'flag', stage: 'input' }),
    ).toBe(1);
  });

  it('only applies rules to their configured stage', () => {
    const { filter } = setup([
      rule({ id: 'out-only', pattern: 'x', applyTo: 'output' }),
      rule({ id: 'in-only', pattern: 'y', applyTo: 'input' }),
    ]);
    expect(() => filter.onRequest(request('x'), ctx())).not.toThrow();
    expect(() => filter.onRequest(request('y'), ctx())).toThrow(GatewayError);
    expect(() => filter.onResponse(response('y'), ctx())).not.toThrow();
    expect(() => filter.onResponse(response('x'), ctx())).toThrow(GatewayError);
  });

  it('evaluates each message separately, never across message boundaries', () => {
    const { filter } = setup([rule({ id: 'r', pattern: 'ab' })]);
    expect(() => filter.onRequest(request('a', 'b'), ctx())).not.toThrow();
  });
});

describe('ContentFilterModule output stage (non-streaming)', () => {
  it('blocks with content_filtered and counts the output stage', async () => {
    const { filter, metrics } = setup([rule({ id: 'r', pattern: 'forbidden' })]);
    expect(() => filter.onResponse(response('a forbidden word'), ctx())).toThrow(
      expect.objectContaining({ code: 'content_filtered' }),
    );
    expect(await count(metrics, { rule: 'r', action: 'block', stage: 'output' })).toBe(1);
    const ok = response('fine');
    expect(filter.onResponse(ok, ctx())).toBe(ok);
  });
});

describe('ContentFilterModule output stage (streaming)', () => {
  it('passes the stream through untouched when there are no output rules', () => {
    const { filter } = setup([rule({ id: 'r', pattern: 'x', applyTo: 'input' })]);
    const chunks = stream(['a']);
    expect(filter.onStream(chunks, ctx())).toBe(chunks);
  });

  it('terminates with content_filter on a match spanning chunks, before any of it is sent', async () => {
    const { filter, metrics } = setup([rule({ id: 'r', pattern: 'forbidden' })], {
      holdBackChars: 10,
    });
    const out = await collect(
      filter.onStream(stream(['Hello there, this is for', 'bid', 'den text', ' and more']), ctx()),
    );
    expect(deltas(out).join('')).toBe('Hello there, this is ');
    expect(out.at(-1)).toEqual({
      type: 'done',
      finishReason: 'content_filter',
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    });
    expect(await count(metrics, { rule: 'r', action: 'block', stage: 'output' })).toBe(1);
  });

  it('stops reading the upstream once blocked', async () => {
    const { filter } = setup([rule({ id: 'r', pattern: 'stop' })]);
    let pulled = 0;
    async function* upstream(): AsyncGenerator<ChatChunk> {
      for (const content of ['a', 'stop', 'b', 'c']) {
        pulled += 1;
        await Promise.resolve();
        yield { type: 'delta', content };
      }
    }
    await collect(filter.onStream(upstream(), ctx()));
    expect(pulled).toBe(2);
  });

  it('delivers text no older than the hold-back immediately', async () => {
    const { filter } = setup([rule({ id: 'r', pattern: 'zzz' })], { holdBackChars: 3 });
    const out = await collect(filter.onStream(stream(['abcdef', 'gh', 'i']), ctx()));
    expect(deltas(out)).toEqual(['abc', 'de', 'f', 'ghi']);
    expect(out.at(-1)).toEqual({ type: 'done', finishReason: 'stop', usage });
  });

  it('with no hold-back, still detects a split match but cannot recall what was sent', async () => {
    const { filter } = setup([rule({ id: 'r', pattern: 'forbidden' })], { holdBackChars: 0 });
    const out = await collect(filter.onStream(stream(['xx forb', 'idden yy']), ctx()));
    expect(deltas(out)).toEqual(['xx forb']);
    expect(out.at(-1)).toMatchObject({ type: 'done', finishReason: 'content_filter' });
  });

  it('cuts at the earliest blocked match even if a later rule reports it', async () => {
    const { filter, metrics } = setup(
      [rule({ id: 'first', pattern: 'bbb' }), rule({ id: 'second', pattern: 'aaa' })],
      { holdBackChars: 20 },
    );
    const out = await collect(filter.onStream(stream(['x aaa y bbb z']), ctx()));
    expect(deltas(out).join('')).toBe('x ');
    expect(await count(metrics, { rule: 'first', action: 'block', stage: 'output' })).toBe(1);
  });

  it('counts a flag rule once per stream and keeps streaming', async () => {
    const { filter, metrics } = setup([rule({ id: 'f', pattern: 'hm', action: 'flag' })]);
    const out = await collect(filter.onStream(stream(['hm ', 'hm ', 'h', 'm']), ctx()));
    expect(deltas(out).join('')).toBe('hm hm hm');
    expect(await count(metrics, { rule: 'f', action: 'flag', stage: 'output' })).toBe(1);
  });

  it('flushes the held-back tail at the end of a stream without done', async () => {
    const { filter } = setup([rule({ id: 'r', pattern: 'zzz' })]);
    const out = await collect(filter.onStream(stream(['abc', ''], false), ctx()));
    expect(out).toEqual([{ type: 'delta', content: 'abc' }]);
  });

  it('finds matches far beyond the hold-back within the scan window on long streams', async () => {
    const { filter } = setup([rule({ id: 'r', pattern: 'BEGIN[^]{0,200}END' })], {
      holdBackChars: 4,
      scanWindowChars: 300,
    });
    const filler = Array.from({ length: 500 }, () => 'lorem ipsum ');
    const out = await collect(
      filter.onStream(
        stream([...filler, 'BEGIN', ...Array.from({ length: 15 }, () => '..........'), 'END']),
        ctx(),
      ),
    );
    expect(out.at(-1)).toMatchObject({ finishReason: 'content_filter' });
  });

  it('keeps word-boundary context before the scan window', async () => {
    // The window (3) only covers "cat"; the preserved context tells "concat" from " cat".
    const options = { holdBackChars: 0, scanWindowChars: 3 };
    const rules = [rule({ id: 'r', pattern: '\\bcat\\b' })];
    const inWord = await collect(
      setup(rules, options).filter.onStream(stream(['con', 'c', 'a', 't', ' ']), ctx()),
    );
    expect(inWord.at(-1)).toMatchObject({ finishReason: 'stop' });
    const standalone = await collect(
      setup(rules, options).filter.onStream(stream(['the ', 'c', 'a', 't', ' ']), ctx()),
    );
    expect(standalone.at(-1)).toMatchObject({ finishReason: 'content_filter' });
  });

  it('evaluates assertions after the match against the text received so far', async () => {
    // Documented limitation: "cat" at the end of the received text is a whole word until "s"
    // arrives, so a trailing \\b (or $, or a lookahead) can fire earlier than it would on the
    // complete text.
    const { filter } = setup([rule({ id: 'r', pattern: '\\bcat\\b' })], { holdBackChars: 0 });
    const out = await collect(filter.onStream(stream(['a cat', 's']), ctx()));
    expect(out.at(-1)).toMatchObject({ finishReason: 'content_filter' });
    expect(() => filter.onResponse(response('a cats'), ctx())).not.toThrow();
  });

  it('validates its options', () => {
    const deps = { metrics: new PromMetrics(), logger: createLogger({ level: 'silent' }) };
    expect(() => new ContentFilterModule([], deps, { holdBackChars: -1 })).toThrow(RangeError);
    expect(() => new ContentFilterModule([], deps, { scanWindowChars: 0 })).toThrow(RangeError);
    expect(
      () => new ContentFilterModule([], deps, { holdBackChars: 10, scanWindowChars: 5 }),
    ).toThrow(RangeError);
    expect(DEFAULT_HOLD_BACK_CHARS).toBeGreaterThan(0);
  });
});

describe('content filter and masking ordering', () => {
  // The order buildDeps wires: masking before the filter inbound, so the filter runs first
  // outbound and unmasking last.
  function pipeline(rules: ContentFilterRule[]) {
    const metrics = new PromMetrics();
    let n = 0;
    return new Pipeline(
      [
        new MaskingModule(metrics, { token: () => (n++).toString(16).padStart(8, 'a') }),
        new ContentFilterModule(rules, { metrics, logger: createLogger({ level: 'silent' }) }),
      ],
      new NoopTracer(),
    );
  }

  it('the input filter sees the masked request, not raw PII', async () => {
    const p = pipeline([rule({ id: 'raw-email', pattern: '@example\\.com', applyTo: 'input' })]);
    await expect(p.processRequest(request('me@example.com'), ctx())).resolves.toBeDefined();
    const unmasked = ctx(tenant({ masking: false, contentFilter: true }));
    await expect(p.processRequest(request('me@example.com'), unmasked)).rejects.toThrow(
      GatewayError,
    );
  });

  it('the output filter sees the provider output before unmasking', async () => {
    const p = pipeline([rule({ id: 'raw-email', pattern: '@example\\.com', applyTo: 'output' })]);
    const c = ctx();
    const masked = await p.processRequest(request('me@example.com'), c);
    const placeholder = masked.messages[0]?.content ?? '';
    // The model echoes the placeholder; unmasking restores the address after the filter ran.
    const res = await p.processResponse(response(`hi ${placeholder}`), c);
    expect(res.content).toBe('hi me@example.com');
    const out = await collect(p.processStream(stream(['hi ', placeholder]), c));
    expect(deltas(out).join('')).toBe('hi me@example.com');
    expect(out.at(-1)).toMatchObject({ finishReason: 'stop' });
  });

  it('a block in the stream still flushes text unmasked and ends with content_filter', async () => {
    const p = pipeline([rule({ id: 'stop', pattern: 'STOP', applyTo: 'output' })]);
    const c = ctx();
    const masked = await p.processRequest(request('me@example.com'), c);
    const placeholder = masked.messages[0]?.content ?? '';
    const out = await collect(p.processStream(stream([`to ${placeholder} `, 'ST', 'OP']), c));
    expect(deltas(out).join('')).toBe('to me@example.com ');
    expect(out.at(-1)).toMatchObject({ finishReason: 'content_filter' });
  });
});

describe('content filter properties', () => {
  const alphabet = charOf('abcxy12 ');
  const textArb = fc.string({ unit: alphabet, maxLength: 60 });
  // Patterns with their longest possible match; none needs context after the match.
  const patternArb = fc.constantFrom(
    ['abc', 3],
    ['x1', 2],
    ['cab', 3],
    ['a b', 3],
    ['y\\d{2}', 3],
    ['[xy]{3}', 3],
    ['1 ?2c', 4],
    ['a[^a]*a', 60],
  ) as fc.Arbitrary<[string, number]>;

  it('streaming gives the same block/allow decision as non-streaming for any chunking', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc
          .record({ pattern: patternArb, text: textArb, flagFirst: fc.boolean() })
          .chain((v) =>
            fc.record({ v: fc.constant(v), holdBack: fc.integer({ min: 0, max: v.pattern[1] }) }),
          ),
        async ({
          v: {
            pattern: [pattern, maxMatch],
            text,
            flagFirst,
          },
          holdBack,
        }) => {
          const rules = [
            ...(flagFirst ? [rule({ id: 'f', pattern: 'b', action: 'flag' })] : []),
            rule({ id: 'r', pattern }),
          ];
          const nonStreaming = (() => {
            try {
              setup(rules).filter.onResponse(response(text), ctx());
              return 'allow';
            } catch {
              return 'block';
            }
          })();
          // The scan window is exactly the longest match: the tightest setting that must work.
          const options = { holdBackChars: holdBack, scanWindowChars: maxMatch };
          await fc.assert(
            fc.asyncProperty(chunkingArb(text), async (chunks) => {
              const { filter } = setup(rules, options);
              const out = await collect(filter.onStream(stream(chunks), ctx()));
              const last = out.at(-1);
              const decision =
                last?.type === 'done' && last.finishReason === 'content_filter' ? 'block' : 'allow';
              expect(decision).toBe(nonStreaming);
            }),
            { numRuns: 10 },
          );
        },
      ),
      { numRuns: 80 },
    );
  });

  it('a blocked phrase of up to holdBackChars + 1 chars is never partially delivered', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc
          .record({
            phrase: fc.string({ unit: charOf('ab'), minLength: 1, maxLength: 6 }),
            text: fc.string({ unit: charOf('ab '), maxLength: 40 }),
          })
          .chain((v) => fc.record({ v: fc.constant(v), chunks: chunkingArb(v.text) })),
        async ({ v: { phrase, text }, chunks }) => {
          const { filter } = setup([rule({ id: 'r', pattern: phrase })], {
            holdBackChars: phrase.length - 1,
          });
          const out = await collect(filter.onStream(stream(chunks), ctx()));
          const at = text.indexOf(phrase);
          // Exactly the text before the first occurrence is delivered, nothing of the phrase.
          expect(deltas(out).join('')).toBe(at >= 0 ? text.slice(0, at) : text);
          expect(out.at(-1)).toMatchObject({ finishReason: at >= 0 ? 'content_filter' : 'stop' });
        },
      ),
    );
  });
});
