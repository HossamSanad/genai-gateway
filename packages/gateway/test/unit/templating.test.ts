import { describe, expect, it } from 'vitest';
import type { ChatRequest, TemplateRef, Tenant } from '../../src/domain/index.js';
import { GatewayError } from '../../src/errors.js';
import { TemplatingModule, type PipelineContext } from '../../src/pipeline/index.js';

const tenant: Tenant = {
  id: 't',
  name: 'T',
  allowedModels: ['default'],
  rateLimit: { requestsPerMinute: 10 },
  quota: { tokensPerDay: 100 },
  pipeline: { masking: true, contentFilter: true },
};

const module = new TemplatingModule([
  {
    id: 'summarize',
    messages: [
      { role: 'system', content: 'You summarize text in {{ style }} style.' },
      { role: 'user', content: '{{text}}\n\n({{text}} again)' },
    ],
  },
  { id: 'static', messages: [{ role: 'user', content: 'No placeholders here.' }] },
]);

const base: ChatRequest = { model: 'default', messages: [], temperature: 0.3 };

function ctx(template?: TemplateRef): PipelineContext {
  return { tenant, requestId: 'r', state: new Map(), ...(template ? { template } : {}) };
}

function templateError(fn: () => unknown): GatewayError {
  try {
    fn();
  } catch (error) {
    if (error instanceof GatewayError && error.code === 'template_error') return error;
    throw error;
  }
  throw new Error('expected template_error');
}

describe('TemplatingModule', () => {
  it('passes requests without a template through untouched', () => {
    const req: ChatRequest = { model: 'default', messages: [{ role: 'user', content: '{{x}}' }] };
    expect(module.onRequest(req, ctx())).toBe(req);
  });

  it('renders every placeholder, keeping other request fields', () => {
    const out = module.onRequest(
      base,
      ctx({ id: 'summarize', variables: { style: 'terse', text: 'Cats sleep.' } }),
    );
    expect(out).toEqual({
      model: 'default',
      temperature: 0.3,
      messages: [
        { role: 'system', content: 'You summarize text in terse style.' },
        { role: 'user', content: 'Cats sleep.\n\n(Cats sleep. again)' },
      ],
    });
  });

  it('inserts values as data: placeholders inside values are not expanded', () => {
    const out = module.onRequest(
      base,
      ctx({ id: 'summarize', variables: { style: '{{text}}', text: '{{style}} $& $1' } }),
    );
    expect(out.messages[0]?.content).toBe('You summarize text in {{text}} style.');
    expect(out.messages[1]?.content).toBe('{{style}} $& $1\n\n({{style}} $& $1 again)');
  });

  it('rejects an unknown template', () => {
    expect(
      templateError(() => module.onRequest(base, ctx({ id: 'nope', variables: {} }))).message,
    ).toBe('Unknown template "nope".');
  });

  it('rejects missing variables, naming them', () => {
    const error = templateError(() =>
      module.onRequest(base, ctx({ id: 'summarize', variables: { text: 'x' } })),
    );
    expect(error.message).toBe('Template "summarize" is missing variables: style.');
  });

  it('rejects variables the template does not use', () => {
    const error = templateError(() =>
      module.onRequest(base, ctx({ id: 'static', variables: { extra: 'x' } })),
    );
    expect(error.message).toBe('Template "static" does not use variables: extra.');
  });

  it('renders templates without placeholders', () => {
    const out = module.onRequest(base, ctx({ id: 'static', variables: {} }));
    expect(out.messages).toEqual([{ role: 'user', content: 'No placeholders here.' }]);
  });
});
