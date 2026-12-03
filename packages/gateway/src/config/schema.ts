import { z } from 'zod';

/**
 * Values interpolated from `${ENV}` arrive as strings, so numeric and boolean fields accept the
 * canonical string forms too. Anything else is left for zod to reject with a normal message.
 */
function fromNumericString(value: unknown): unknown {
  return typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim()) ? Number(value) : value;
}

function fromBooleanString(value: unknown): unknown {
  if (value === 'true') return true;
  if (value === 'false') return false;
  return value;
}

const int = (min: number, max = Number.MAX_SAFE_INTEGER) =>
  z.preprocess(fromNumericString, z.int().min(min).max(max));
const ratio = () => z.preprocess(fromNumericString, z.number().min(0).max(1));
const bool = () => z.preprocess(fromBooleanString, z.boolean());

const identifier = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'must contain only letters, digits, ".", "_" and "-"');
const envVarName = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'must be an environment variable name, not a value');
const httpUrl = z.url({ protocol: /^https?$/ });
const upstreamErrorKind = z.enum(['timeout', 'network', 'rate_limited', 'server', 'client']);

const serverSchema = z.strictObject({
  host: z.string().min(1).default('0.0.0.0'),
  port: int(0, 65535).default(8080),
  bodyLimitBytes: int(1024).default(1_048_576),
  shutdownGraceMs: int(0).default(10_000),
});

const mockProviderSchema = z.strictObject({
  id: identifier,
  type: z.literal('mock'),
  /** Delay before the response (or the first streamed chunk). */
  latencyMs: int(0).default(0),
  /** Delay between streamed chunks. */
  chunkDelayMs: int(0).default(0),
  /** Probability in [0, 1] that a call fails with `failWith`. */
  failRate: ratio().default(0),
  failWith: upstreamErrorKind.default('server'),
  /** If set, every stream fails with `failWith` after this many deltas. */
  streamFailAfterChunks: int(0).optional(),
});

const openAiCompatibleProviderSchema = z.strictObject({
  id: identifier,
  type: z.literal('openai-compatible'),
  baseUrl: httpUrl,
  /** Optional because local servers such as Ollama need no key. */
  apiKeyEnv: envVarName.optional(),
});

const anthropicProviderSchema = z.strictObject({
  id: identifier,
  type: z.literal('anthropic'),
  baseUrl: httpUrl.default('https://api.anthropic.com'),
  apiKeyEnv: envVarName,
});

const providerSchema = z.discriminatedUnion('type', [
  mockProviderSchema,
  openAiCompatibleProviderSchema,
  anthropicProviderSchema,
]);

const modelSchema = z.strictObject({
  alias: identifier,
  targets: z.array(z.strictObject({ provider: identifier, model: z.string().min(1) })).min(1),
});

const resilienceSchema = z.strictObject({
  timeoutMs: int(1).default(30_000),
  maxRetries: int(0, 10).default(2),
  backoffBaseMs: int(0).default(200),
  backoffMaxMs: int(0).default(5_000),
  circuit: z
    .strictObject({
      failureThreshold: int(1).default(5),
      cooldownMs: int(0).default(30_000),
    })
    .prefault({}),
});

const messageSchema = z.strictObject({
  role: z.enum(['system', 'user', 'assistant']),
  content: z.string(),
});

const templateSchema = z.strictObject({
  id: identifier,
  messages: z.array(messageSchema).min(1),
});

const contentFilterRuleSchema = z.strictObject({
  id: identifier,
  /** A JavaScript regular expression source, compiled once at startup. */
  pattern: z.string().min(1),
  /** JavaScript RegExp flags, e.g. `i`. `g` and `y` are stateful and therefore not allowed. */
  flags: z
    .string()
    .regex(/^(?!.*(.).*\1)[imsu]*$/, 'must be a combination of the flags i, m, s, u')
    .default(''),
  action: z.enum(['block', 'flag']),
  applyTo: z.enum(['input', 'output', 'both']).default('both'),
});

const tenantSchema = z.strictObject({
  id: identifier,
  name: z.string().min(1),
  apiKeyHashes: z
    .array(z.string().regex(/^[a-f0-9]{64}$/, 'must be a lowercase hex sha256 digest'))
    .min(1),
  allowedModels: z.array(identifier).min(1),
  rateLimit: z.strictObject({ requestsPerMinute: int(1) }),
  quota: z.strictObject({ tokensPerDay: int(1) }),
  pipeline: z
    .strictObject({
      masking: bool().default(true),
      contentFilter: bool().default(true),
    })
    .prefault({}),
});

function findDuplicates(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) duplicates.add(value);
    seen.add(value);
  }
  return [...duplicates];
}

export const gatewayConfigSchema = z
  .strictObject({
    server: serverSchema.prefault({}),
    providers: z.array(providerSchema).min(1),
    models: z.array(modelSchema).min(1),
    resilience: resilienceSchema.prefault({}),
    templates: z.array(templateSchema).default([]),
    contentFilter: z
      .strictObject({ rules: z.array(contentFilterRuleSchema).default([]) })
      .prefault({}),
    tenants: z.array(tenantSchema).min(1),
  })
  .superRefine((config, ctx) => {
    const unique = (path: string, values: readonly string[]): void => {
      for (const duplicate of findDuplicates(values)) {
        ctx.addIssue({ code: 'custom', path: [path], message: `duplicate id "${duplicate}"` });
      }
    };
    unique(
      'providers',
      config.providers.map((p) => p.id),
    );
    unique(
      'models',
      config.models.map((m) => m.alias),
    );
    unique(
      'templates',
      config.templates.map((t) => t.id),
    );
    unique(
      'tenants',
      config.tenants.map((t) => t.id),
    );
    unique(
      'contentFilter',
      config.contentFilter.rules.map((r) => r.id),
    );
    for (const duplicate of findDuplicates(config.tenants.flatMap((t) => t.apiKeyHashes))) {
      ctx.addIssue({
        code: 'custom',
        path: ['tenants'],
        message: `API key hash ${duplicate.slice(0, 12)}… is assigned more than once`,
      });
    }

    const providerIds = new Set(config.providers.map((p) => p.id));
    config.models.forEach((model, i) => {
      model.targets.forEach((target, j) => {
        if (!providerIds.has(target.provider)) {
          ctx.addIssue({
            code: 'custom',
            path: ['models', i, 'targets', j, 'provider'],
            message: `unknown provider "${target.provider}"`,
          });
        }
      });
    });

    const aliases = new Set(config.models.map((m) => m.alias));
    config.tenants.forEach((tenant, i) => {
      tenant.allowedModels.forEach((alias, j) => {
        if (!aliases.has(alias)) {
          ctx.addIssue({
            code: 'custom',
            path: ['tenants', i, 'allowedModels', j],
            message: `unknown model alias "${alias}"`,
          });
        }
      });
    });

    config.contentFilter.rules.forEach((rule, i) => {
      try {
        new RegExp(rule.pattern, rule.flags);
      } catch (error) {
        ctx.addIssue({
          code: 'custom',
          path: ['contentFilter', 'rules', i, 'pattern'],
          message: `invalid regular expression: ${(error as Error).message}`,
        });
      }
    });

    if (config.resilience.backoffMaxMs < config.resilience.backoffBaseMs) {
      ctx.addIssue({
        code: 'custom',
        path: ['resilience', 'backoffMaxMs'],
        message: 'must be greater than or equal to backoffBaseMs',
      });
    }
  });

export type GatewayConfig = z.infer<typeof gatewayConfigSchema>;
export type ServerConfig = GatewayConfig['server'];
export type ProviderConfig = GatewayConfig['providers'][number];
export type MockProviderConfig = z.infer<typeof mockProviderSchema>;
export type OpenAiCompatibleProviderConfig = z.infer<typeof openAiCompatibleProviderSchema>;
export type AnthropicProviderConfig = z.infer<typeof anthropicProviderSchema>;
export type ModelConfig = GatewayConfig['models'][number];
export type ModelTarget = ModelConfig['targets'][number];
export type ResilienceConfig = GatewayConfig['resilience'];
export type TemplateConfig = GatewayConfig['templates'][number];
export type ContentFilterRule = GatewayConfig['contentFilter']['rules'][number];
export type TenantConfig = GatewayConfig['tenants'][number];
