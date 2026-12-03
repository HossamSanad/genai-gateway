import { describe, expect, it } from 'vitest';
import type { ChatChunk, ChatRequest, ChatResponse, Tenant } from '../../src/domain/index.js';
import { NoopTracer, PromMetrics, createLogger } from '../../src/observability/index.js';
import {
  ContentFilterModule,
  MaskingModule,
  Pipeline,
  isModuleEnabled,
  type PipelineContext,
  type PipelineModule,
} from '../../src/pipeline/index.js';

function tenant(pipeline: Tenant['pipeline'] = { masking: true, contentFilter: true }): Tenant {
  return {
    id: 't',
    name: 'T',
    allowedModels: [],
    rateLimit: { requestsPerMinute: 1 },
    quota: { tokensPerDay: 1 },
    pipeline,
  };
}

function ctx(t: Tenant = tenant()): PipelineContext {
  return { tenant: t, requestId: 'r', state: new Map() };
}

/** Appends its name to message content / response content / each delta, and records calls. */
function tagging(name: string, calls: string[]): PipelineModule {
  return {
    name,
    onRequest: async (req) => {
      calls.push(`${name}:request`);
      await Promise.resolve();
      return {
        ...req,
        messages: req.messages.map((m) => ({ ...m, content: `${m.content}>${name}` })),
      };
    },
    onResponse: (res) => {
      calls.push(`${name}:response`);
      return { ...res, content: `${res.content}<${name}` };
    },
    onStream: async function* (chunks) {
      calls.push(`${name}:stream`);
      for await (const chunk of chunks) {
        yield chunk.type === 'delta' ? { ...chunk, content: `${chunk.content}<${name}` } : chunk;
      }
    },
  };
}

const request: ChatRequest = { model: 'm', messages: [{ role: 'user', content: 'in' }] };
const response: ChatResponse = {
  content: 'out',
  finishReason: 'stop',
  usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
};

async function* source(): AsyncGenerator<ChatChunk> {
  const chunks: ChatChunk[] = [
    { type: 'delta', content: 'a' },
    { type: 'done', finishReason: 'stop', usage: response.usage },
  ];
  for (const chunk of chunks) {
    await Promise.resolve(); // like a real provider, chunks arrive asynchronously
    yield chunk;
  }
}

describe('Pipeline', () => {
  it('runs modules in order on the way in and in reverse on the way out', async () => {
    const calls: string[] = [];
    const pipeline = new Pipeline(
      [tagging('masking', calls), tagging('second', calls), tagging('contentFilter', calls)],
      new NoopTracer(),
    );
    const req = await pipeline.processRequest(request, ctx());
    expect(req.messages[0]?.content).toBe('in>masking>second>contentFilter');
    const res = await pipeline.processResponse(response, ctx());
    expect(res.content).toBe('out<contentFilter<second<masking');
    expect(calls).toEqual([
      'masking:request',
      'second:request',
      'contentFilter:request',
      'contentFilter:response',
      'second:response',
      'masking:response',
    ]);
  });

  it('wraps streams so the last module sees provider chunks first', async () => {
    const calls: string[] = [];
    const pipeline = new Pipeline([tagging('a', calls), tagging('b', calls)], new NoopTracer());
    const out: ChatChunk[] = [];
    for await (const chunk of pipeline.processStream(source(), ctx())) out.push(chunk);
    expect(out[0]).toEqual({ type: 'delta', content: 'a<b<a' });
    expect(out[1]?.type).toBe('done');
  });

  it('skips modules the tenant switched off, in every stage', async () => {
    const calls: string[] = [];
    const pipeline = new Pipeline(
      [tagging('masking', calls), tagging('contentFilter', calls), tagging('always', calls)],
      new NoopTracer(),
    );
    const t = tenant({ masking: false, contentFilter: true });
    const req = await pipeline.processRequest(request, ctx(t));
    const res = await pipeline.processResponse(response, ctx(t));
    const out: ChatChunk[] = [];
    for await (const chunk of pipeline.processStream(source(), ctx(t))) out.push(chunk);
    expect(req.messages[0]?.content).toBe('in>contentFilter>always');
    expect(res.content).toBe('out<always<contentFilter');
    expect(out[0]).toEqual({ type: 'delta', content: 'a<always<contentFilter' });
    expect(calls.some((c) => c.startsWith('masking'))).toBe(false);
  });

  it('supports modules implementing only some hooks', async () => {
    const pipeline = new Pipeline([{ name: 'noop' }], new NoopTracer());
    expect(await pipeline.processRequest(request, ctx())).toBe(request);
    expect(await pipeline.processResponse(response, ctx())).toBe(response);
    const stream = source();
    expect(pipeline.processStream(stream, ctx())).toBe(stream);
    expect(pipeline.moduleNames).toEqual(['noop']);
  });

  it('propagates module errors', async () => {
    const pipeline = new Pipeline(
      [
        {
          name: 'boom',
          onRequest: () => {
            throw new Error('nope');
          },
        },
      ],
      new NoopTracer(),
    );
    await expect(pipeline.processRequest(request, ctx())).rejects.toThrow('nope');
  });

  it('enables modules without a tenant switch by default', () => {
    const t = tenant({ masking: false, contentFilter: true });
    expect(isModuleEnabled(t, 'masking')).toBe(false);
    expect(isModuleEnabled(t, 'contentFilter')).toBe(true);
    expect(isModuleEnabled(t, 'templating')).toBe(true);
  });
});

describe('Phase-1 pass-through modules', () => {
  const metrics = new PromMetrics();
  const modules = [
    new MaskingModule(metrics),
    new ContentFilterModule([], { metrics, logger: createLogger({ level: 'silent' }) }),
  ];

  it.each(modules.map((m) => [m.name, m] as const))('%s leaves content unchanged', (_n, m) => {
    expect(m.onRequest(request, ctx())).toBe(request);
    expect(m.onResponse(response, ctx())).toBe(response);
    const stream = source();
    expect(m.onStream(stream, ctx())).toBe(stream);
  });
});
