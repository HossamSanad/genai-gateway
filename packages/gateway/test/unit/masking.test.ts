import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { ChatChunk, ChatRequest, ChatResponse, Tenant } from '../../src/domain/index.js';
import { PromMetrics } from '../../src/observability/index.js';
import {
  MaskingModule,
  MaskingSession,
  StreamUnmasker,
  type PipelineContext,
} from '../../src/pipeline/index.js';
import { metricValue } from '../helpers/fixtures.js';
import { charOf, chunkingArb, piiArb, textWithPiiArb } from '../helpers/pii-arbitraries.js';

const tenant: Tenant = {
  id: 't',
  name: 'T',
  allowedModels: [],
  rateLimit: { requestsPerMinute: 1 },
  quota: { tokensPerDay: 1 },
  pipeline: { masking: true, contentFilter: true },
};

function ctx(): PipelineContext {
  return { tenant, requestId: 'r', state: new Map() };
}

/** Tokens from a fixed list, then a counter, so every test run is deterministic. */
function tokens(...first: string[]): () => string {
  let n = 0;
  return () => first.shift() ?? (n++).toString(16).padStart(8, '0');
}

function request(...contents: string[]): ChatRequest {
  return { model: 'm', messages: contents.map((content) => ({ role: 'user', content })) };
}

function response(content: string): ChatResponse {
  return {
    content,
    finishReason: 'stop',
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
  };
}

async function* stream(parts: readonly string[], done = true): AsyncGenerator<ChatChunk> {
  for (const content of parts) {
    await Promise.resolve();
    yield { type: 'delta', content };
  }
  if (done) yield { type: 'done', finishReason: 'stop', usage: response('').usage };
}

async function collect(chunks: AsyncIterable<ChatChunk>): Promise<ChatChunk[]> {
  const out: ChatChunk[] = [];
  for await (const chunk of chunks) out.push(chunk);
  return out;
}

const text = (chunks: readonly ChatChunk[]) =>
  chunks.map((c) => (c.type === 'delta' ? c.content : '')).join('');

describe('MaskingModule.onRequest', () => {
  it('replaces every entity type with a token-bearing placeholder', () => {
    const module = new MaskingModule(new PromMetrics(), { token: tokens('0badc0de') });
    const masked = module.onRequest(
      request(
        'Mail jane@example.com or call +49 30 1234567. ' +
          'Card 4111 1111 1111 1111, IBAN DE89 3704 0044 0532 0130 00.',
      ),
      ctx(),
    );
    expect(masked.messages[0]?.content).toBe(
      'Mail <EMAIL_1_0badc0de> or call <PHONE_1_0badc0de>. ' +
        'Card <CARD_1_0badc0de>, IBAN <IBAN_1_0badc0de>.',
    );
  });

  it('maps each distinct value to one stable placeholder across all messages', () => {
    const module = new MaskingModule(new PromMetrics(), { token: tokens('00000001') });
    const masked = module.onRequest(
      request('a@example.com, b@example.com', 'again a@example.com', 'and c@example.com'),
      ctx(),
    );
    expect(masked.messages.map((m) => m.content)).toEqual([
      '<EMAIL_1_00000001>, <EMAIL_2_00000001>',
      'again <EMAIL_1_00000001>',
      'and <EMAIL_3_00000001>',
    ]);
  });

  it('keeps roles and other request fields and does not mutate the input', () => {
    const module = new MaskingModule(new PromMetrics());
    const original: ChatRequest = {
      model: 'm',
      temperature: 0.3,
      maxTokens: 9,
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'me@example.com' },
      ],
    };
    const copy = structuredClone(original);
    const masked = module.onRequest(original, ctx());
    expect(original).toEqual(copy);
    expect(masked).toMatchObject({ model: 'm', temperature: 0.3, maxTokens: 9 });
    expect(masked.messages.map((m) => m.role)).toEqual(['system', 'user']);
  });

  it('counts masked occurrences per entity', async () => {
    const metrics = new PromMetrics();
    const module = new MaskingModule(metrics);
    module.onRequest(request('a@example.com a@example.com 555-123-4567', 'b@example.com'), ctx());
    expect(await metricValue(metrics, 'gateway_pii_masked_total', { entity: 'email' })).toBe(3);
    expect(await metricValue(metrics, 'gateway_pii_masked_total', { entity: 'phone' })).toBe(1);
    expect(await metricValue(metrics, 'gateway_pii_masked_total', { entity: 'card' })).toBe(
      undefined,
    );
  });

  it('picks a token that does not occur in the request', () => {
    const module = new MaskingModule(new PromMetrics(), { token: tokens('deadbeef', 'feedface') });
    const masked = module.onRequest(request('<EMAIL_1_deadbeef> is mine: me@example.com'), ctx());
    expect(masked.messages[0]?.content).toBe('<EMAIL_1_deadbeef> is mine: <EMAIL_1_feedface>');
  });

  it('fails loudly rather than reuse a token that occurs in the request', () => {
    const module = new MaskingModule(new PromMetrics(), { token: () => 'deadbeef' });
    expect(() => module.onRequest(request('deadbeef'), ctx())).toThrow(/masking token/);
  });

  it('rejects malformed tokens', () => {
    expect(() => new MaskingSession('XYZ')).toThrow(/8 lower-case hex/);
  });

  it('uses an unguessable 8-hex-character token by default', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 20; i += 1) {
      const c = ctx();
      const masked = new MaskingModule(new PromMetrics()).onRequest(request('x@example.com'), c);
      const match = /^<EMAIL_1_([0-9a-f]{8})>$/.exec(masked.messages[0]?.content ?? '');
      expect(match).not.toBeNull();
      seen.add(match?.[1] ?? '');
    }
    expect(seen.size).toBeGreaterThan(1);
  });
});

describe('MaskingModule.onResponse', () => {
  it('restores placeholders and leaves look-alikes untouched', () => {
    const module = new MaskingModule(new PromMetrics(), { token: tokens('0000abcd') });
    const c = ctx();
    module.onRequest(request('<EMAIL_1> and jane@example.com'), c);
    const restored = module.onResponse(
      response(
        'You wrote <EMAIL_1>, <EMAIL_1_0000abcd>, <EMAIL_2_0000abcd>, <email_1_0000abcd>, ' +
          '<EMAIL_1_0000abce>.',
      ),
      c,
    );
    expect(restored.content).toBe(
      'You wrote <EMAIL_1>, jane@example.com, <EMAIL_2_0000abcd>, <email_1_0000abcd>, ' +
        '<EMAIL_1_0000abce>.',
    );
  });

  it('returns the response unchanged when nothing was masked or masking did not run', () => {
    const module = new MaskingModule(new PromMetrics());
    const res = response('<EMAIL_1_00000000>');
    expect(module.onResponse(res, ctx())).toBe(res);
    const c = ctx();
    module.onRequest(request('no pii here'), c);
    expect(module.onResponse(res, c)).toBe(res);
  });
});

describe('MaskingModule.onStream', () => {
  function maskedContext(content: string, token = '00c0ffee'): PipelineContext {
    const c = ctx();
    new MaskingModule(new PromMetrics(), { token: tokens(token) }).onRequest(request(content), c);
    return c;
  }

  it('passes the stream through untouched when nothing was masked', async () => {
    const module = new MaskingModule(new PromMetrics());
    const c = ctx();
    module.onRequest(request('nothing'), c);
    const out = await collect(module.onStream(stream(['<EMAIL_1_', '00c0ffee>']), c));
    expect(out.slice(0, 2)).toEqual([
      { type: 'delta', content: '<EMAIL_1_' },
      { type: 'delta', content: '00c0ffee>' },
    ]);
  });

  it('restores a placeholder split across many chunks and emits the rest immediately', async () => {
    const c = maskedContext('jane@example.com');
    const module = new MaskingModule(new PromMetrics());
    const out = await collect(
      module.onStream(stream(['Hi <', 'EMA', 'IL_1_00c0', 'ffee', '> bye']), c),
    );
    expect(out).toEqual([
      { type: 'delta', content: 'Hi ' },
      // Held back from '<' to '>', then emitted together with the rest of the last chunk.
      { type: 'delta', content: 'jane@example.com bye' },
      { type: 'done', finishReason: 'stop', usage: response('').usage },
    ]);
  });

  it('emits text that only started like a placeholder unchanged and in order', async () => {
    const c = maskedContext('jane@example.com');
    const module = new MaskingModule(new PromMetrics());
    const out = await collect(module.onStream(stream(['a <EMAIL_1_00c0', 'fXee> b <', 'X']), c));
    expect(out.map((chunk) => chunk.type)).toEqual(['delta', 'delta', 'delta', 'done']);
    expect(text(out)).toBe('a <EMAIL_1_00c0fXee> b <X');
  });

  it('flushes a held-back remainder before done, and at the end of a stream without done', async () => {
    const c = maskedContext('jane@example.com');
    const module = new MaskingModule(new PromMetrics());
    const withDone = await collect(module.onStream(stream(['end <EMAIL_1_']), c));
    expect(withDone).toEqual([
      { type: 'delta', content: 'end ' },
      { type: 'delta', content: '<EMAIL_1_' },
      { type: 'done', finishReason: 'stop', usage: response('').usage },
    ]);
    const withoutDone = await collect(module.onStream(stream(['end <EMAIL_1_'], false), c));
    expect(text(withoutDone)).toBe('end <EMAIL_1_');
  });
});

describe('StreamUnmasker', () => {
  it('holds back nothing when the tail cannot start a placeholder', () => {
    const session = new MaskingSession('0000000f');
    session.mask('a@example.com', new Map());
    const unmasker = new StreamUnmasker(session);
    expect(unmasker.push('plain <b> text <')).toBe('plain <b> text ');
    expect(unmasker.held).toBe(1);
    expect(unmasker.push('P')).toBe('<P');
    expect(unmasker.held).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------
// Properties

/** Every occurrence of `needle` in `haystack`, as [start, end). */
function occurrences(haystack: string, needle: string): [number, number][] {
  const found: [number, number][] = [];
  for (let i = haystack.indexOf(needle); i >= 0; i = haystack.indexOf(needle, i + 1)) {
    found.push([i, i + needle.length]);
  }
  return found;
}

/** Independent oracle: longest suffix of `received` that is a proper prefix of a placeholder. */
function requiredHold(received: string, placeholders: readonly string[]): number {
  let best = 0;
  for (const p of placeholders) {
    for (let k = 1; k < p.length && k <= received.length; k += 1) {
      if (p.startsWith(received.slice(received.length - k))) best = Math.max(best, k);
    }
  }
  return best;
}

describe('masking properties', () => {
  const anyText = fc.string({ unit: 'binary', maxLength: 40 });

  it('mask then unmask round-trips arbitrary text with injected PII', () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(anyText, fc.option(piiArb, { nil: undefined }), anyText), {
          minLength: 1,
          maxLength: 4,
        }),
        (messages) => {
          const contents = messages.map(([a, pii, b]) => `${a}${pii ? ` ${pii} ` : ''}${b}`);
          const module = new MaskingModule(new PromMetrics(), { token: tokens() });
          const c = ctx();
          const masked = module.onRequest(request(...contents), c);
          const joined = masked.messages.map((m) => m.content).join('\u0000');
          expect(module.onResponse(response(joined), c).content).toBe(contents.join('\u0000'));
        },
      ),
    );
  });

  it('masked output never contains an original PII value', () => {
    fc.assert(
      fc.property(textWithPiiArb, ({ text: input, values }) => {
        const masked = new MaskingModule(new PromMetrics(), { token: tokens() }).onRequest(
          request(input),
          ctx(),
        );
        const content = masked.messages[0]?.content ?? '';
        for (const value of values) expect(content).not.toContain(value);
      }),
    );
  });

  /** A masked session plus a completion mixing its placeholders, their prefixes and look-alikes. */
  const completionArb = fc
    .array(piiArb, { minLength: 1, maxLength: 4 })
    .chain((values) => {
      const session = new MaskingSession('1234abcd');
      session.mask(values.join(' ; '), new Map());
      const placeholders = [...session.placeholders];
      const piece = fc.oneof(
        fc.constantFrom(...placeholders),
        fc
          .tuple(fc.constantFrom(...placeholders), fc.nat())
          .map(([p, n]) => p.slice(0, 1 + (n % (p.length - 1)))),
        fc.constantFrom('<EMAIL_1>', '<EMAIL_9_1234abcd>', '<CARD_1_1234abce>', '<', '<<', '>'),
        fc.string({ unit: charOf('ab <>_E1'), maxLength: 6 }),
      );
      return fc.record({
        session: fc.constant(session),
        placeholders: fc.constant(placeholders),
        completion: fc.array(piece, { maxLength: 12 }).map((parts) => parts.join('')),
      });
    })
    .chain((value) =>
      fc.record({ value: fc.constant(value), chunks: chunkingArb(value.completion) }),
    );

  it('streaming unmask equals non-streaming unmask for any chunking', async () => {
    await fc.assert(
      fc.asyncProperty(completionArb, async ({ value, chunks }) => {
        const c = ctx();
        c.state.set('masking', value.session);
        const module = new MaskingModule(new PromMetrics());
        const out = await collect(module.onStream(stream(chunks), c));
        expect(text(out)).toBe(module.onResponse(response(value.completion), c).content);
        expect(out.at(-1)?.type).toBe('done');
        expect(out.slice(0, -1).every((chunk) => chunk.type === 'delta')).toBe(true);
      }),
    );
  });

  it('streaming unmask holds back exactly the necessary text and never cuts a placeholder', () => {
    fc.assert(
      fc.property(completionArb, ({ value, chunks }) => {
        const { session, placeholders, completion } = value;
        const unmasker = new StreamUnmasker(session);
        const maxPlaceholder = Math.max(...placeholders.map((p) => p.length));
        const placeholderSpans = placeholders.flatMap((p) => occurrences(completion, p));
        let received = '';
        let emitted = '';
        for (const chunk of chunks) {
          received += chunk;
          emitted += unmasker.push(chunk);
          const cut = received.length - unmasker.held;
          // Minimal and bounded: exactly the longest suffix that could still become a placeholder.
          expect(unmasker.held).toBe(requiredHold(received, placeholders));
          expect(unmasker.held).toBeLessThan(maxPlaceholder);
          // Safe: no placeholder of the final completion straddles the cut.
          expect(placeholderSpans.some(([s, e]) => s < cut && cut < e)).toBe(false);
          // Everything before the cut has been emitted, restored.
          expect(emitted).toBe(session.unmask(received.slice(0, cut)));
        }
        expect(emitted + unmasker.flush()).toBe(session.unmask(completion));
      }),
    );
  });
});
