import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { ContentFilterRule } from '../../src/config/index.js';
import type { ChatChunk, ChatRequest, Tenant } from '../../src/domain/index.js';
import { GatewayError } from '../../src/errors.js';
import { PromMetrics, createLogger } from '../../src/observability/index.js';
import {
  ContentFilterModule,
  type ContentFilterOptions,
  type PipelineContext,
} from '../../src/pipeline/index.js';
import { metricValue } from '../helpers/fixtures.js';
import { chunkingArb } from '../helpers/pii-arbitraries.js';

const tenant: Tenant = {
  id: 't',
  name: 'T',
  allowedModels: [],
  rateLimit: { requestsPerMinute: 1 },
  quota: { tokensPerDay: 1 },
  pipeline: { masking: true, contentFilter: true },
};
const ctx = (): PipelineContext => ({ tenant, requestId: 'r', state: new Map() });
const usage = { promptTokens: 3, completionTokens: 4, totalTokens: 7 };

function rule(
  partial: Partial<ContentFilterRule> & { id: string; pattern: string },
): ContentFilterRule {
  return { flags: '', action: 'block', applyTo: 'both', ...partial };
}

function setup(rules: ContentFilterRule[], options?: ContentFilterOptions) {
  const metrics = new PromMetrics();
  const filter = new ContentFilterModule(
    rules,
    { metrics, logger: createLogger({ level: 'silent' }) },
    options,
  );
  return { filter, metrics };
}

async function* from(chunks: readonly ChatChunk[]): AsyncGenerator<ChatChunk> {
  for (const chunk of chunks) {
    await Promise.resolve();
    yield chunk;
  }
}

async function collect(chunks: AsyncIterable<ChatChunk>): Promise<ChatChunk[]> {
  const out: ChatChunk[] = [];
  for await (const chunk of chunks) out.push(chunk);
  return out;
}

const blocked = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return error instanceof GatewayError && error.code === 'content_filtered';
  }
  return false;
};

const secret = rule({ id: 'secret', pattern: 'rm -rf' });
const call = (args: string) => ({ id: 'c', name: 'shell', arguments: args });

describe('content filter on tool traffic (non-streaming)', () => {
  const request = (
    messages: ChatRequest['messages'],
    tools?: ChatRequest['tools'],
  ): ChatRequest => ({
    model: 'm',
    messages,
    ...(tools ? { tools } : {}),
  });

  it('applies input rules to tool results and earlier arguments, decoded', () => {
    const { filter } = setup([secret]);
    expect(
      blocked(() =>
        filter.onRequest(
          request([{ role: 'tool', toolCallId: 'c', content: 'run rm -rf /' }]),
          ctx(),
        ),
      ),
    ).toBe(true);
    // `\u002d` is `-`: the raw text has no match, the decoded view has.
    expect(
      blocked(() =>
        filter.onRequest(
          request([
            { role: 'assistant', content: '', toolCalls: [call('{"cmd":"rm \\u002drf /"}')] },
          ]),
          ctx(),
        ),
      ),
    ).toBe(true);
    expect(
      blocked(() =>
        filter.onRequest(
          request([{ role: 'tool', toolCallId: 'c', content: '{"out":"rm \\u002drf"}' }]),
          ctx(),
        ),
      ),
    ).toBe(true);
    expect(
      blocked(() =>
        filter.onRequest(
          request([{ role: 'assistant', content: '', toolCalls: [call('{"cmd":"ls"}')] }]),
          ctx(),
        ),
      ),
    ).toBe(false);
  });

  it('applies input rules to tool definitions, which the model reads as prompt', () => {
    const { filter } = setup([secret]);
    const user = [{ role: 'user' as const, content: 'hi' }];
    expect(
      blocked(() =>
        filter.onRequest(request(user, [{ name: 'f', description: 'may rm -rf' }]), ctx()),
      ),
    ).toBe(true);
    expect(
      blocked(() =>
        filter.onRequest(
          request(user, [{ name: 'f', parameters: { type: 'object', description: 'rm -rf' } }]),
          ctx(),
        ),
      ),
    ).toBe(true);
    expect(blocked(() => filter.onRequest(request(user, [{ name: 'f' }]), ctx()))).toBe(false);
  });

  it('applies output rules to generated arguments and records the stage', async () => {
    const { filter, metrics } = setup([secret]);
    expect(
      blocked(() =>
        filter.onResponse(
          {
            content: '',
            toolCalls: [call('{"cmd":"rm \\u002drf /"}')],
            finishReason: 'tool_calls',
            usage,
          },
          ctx(),
        ),
      ),
    ).toBe(true);
    expect(
      await metricValue(metrics, 'gateway_content_filter_total', {
        rule: 'secret',
        stage: 'output',
      }),
    ).toBe(1);
  });
});

describe('content filter on streamed tool calls', () => {
  const fragment = (index: number, argumentsDelta: string, first = false): ChatChunk => ({
    type: 'tool_call_delta',
    index,
    ...(first ? { id: `c${index}`, name: 'shell' } : {}),
    argumentsDelta,
  });
  const done: ChatChunk = { type: 'done', finishReason: 'tool_calls', usage };

  it('ends the stream with content_filter on a match in arguments, delivering held text but no more of the call', async () => {
    const { filter } = setup([secret], { holdBackChars: 4 });
    const out = await collect(
      filter.onStream(
        from([
          { type: 'delta', content: 'Running now' },
          fragment(0, '{"cmd":', true),
          fragment(0, '"rm \\u002d'),
          fragment(0, 'rf /"}'),
          done,
        ]),
        ctx(),
      ),
    );
    // The match spans 11 characters as written (`rm -rf`), more than holdBackChars + 1, so
    // its start was already delivered; the guarantee is in characters as received.
    expect(out).toEqual([
      { type: 'delta', content: 'Running' },
      fragment(0, '{"c', true),
      fragment(0, 'md":"rm \\u'),
      { type: 'delta', content: ' now' },
      {
        type: 'done',
        finishReason: 'content_filter',
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      },
    ]);
  });

  it('never delivers a match of up to holdBackChars + 1 characters of arguments', () => {
    const caseArb = fc
      .tuple(
        fc.string({ unit: fc.constantFrom('a', ' ', '"', '{'), maxLength: 30 }),
        fc.string({ unit: fc.constantFrom('a', ' ', '}'), maxLength: 30 }),
      )
      .chain(([before, after]) => {
        const args = `${before}rm -rf${after}`;
        return fc.tuple(fc.constant(before), fc.constant(args), chunkingArb(args));
      });
    return fc.assert(
      fc.asyncProperty(caseArb, async ([before, args, pieces]) => {
        const { filter } = setup([secret], { holdBackChars: 5 });
        const chunks: ChatChunk[] = pieces.map((p, i) => fragment(0, p, i === 0));
        const out = await collect(filter.onStream(from([...chunks, done]), ctx()));
        const delivered = out
          .flatMap((c) => (c.type === 'tool_call_delta' ? [c.argumentsDelta] : []))
          .join('');
        expect(out.at(-1)).toMatchObject({ finishReason: 'content_filter' });
        expect(delivered.length).toBeLessThanOrEqual(before.length);
        expect(args.startsWith(delivered)).toBe(true);
      }),
    );
  });

  it('holds arguments back per call, releases earlier calls when a new one starts, flushes at done', async () => {
    const { filter } = setup([secret], { holdBackChars: 3 });
    const out = await collect(
      filter.onStream(
        from([fragment(0, '{"a":1}', true), fragment(1, '{"b":2}', true), done]),
        ctx(),
      ),
    );
    expect(out).toEqual([
      fragment(0, '{"a"', true),
      fragment(0, ':1}'),
      fragment(1, '{"b"', true),
      fragment(1, ':2}'),
      done,
    ]);
  });

  it('keeps one window per call: a match split across two calls is no match', async () => {
    const { filter } = setup([secret], { holdBackChars: 0 });
    const out = await collect(
      filter.onStream(from([fragment(0, '"rm ', true), fragment(1, '-rf"', true), done]), ctx()),
    );
    expect(out.at(-1)).toEqual(done);
  });

  it('counts a flag rule once per stream across text and calls', async () => {
    const { filter, metrics } = setup([rule({ id: 'f', pattern: 'x', action: 'flag' })]);
    const out = await collect(
      filter.onStream(
        from([
          { type: 'delta', content: 'x' },
          fragment(0, '"x"', true),
          fragment(1, '"x"', true),
          done,
        ]),
        ctx(),
      ),
    );
    expect(out.at(-1)).toEqual(done);
    expect(await metricValue(metrics, 'gateway_content_filter_total', { rule: 'f' })).toBe(1);
  });

  it('flushes held arguments when the stream ends without done', async () => {
    const { filter } = setup([secret], { holdBackChars: 10 });
    const out = await collect(filter.onStream(from([fragment(0, '{}', true)]), ctx()));
    expect(out).toEqual([fragment(0, '', true), fragment(0, '{}')]);
  });
});
