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
const upstreamErrorKind = z.enum([
  'timeout',
  'network',
  'rate_limited',
  'server',
  'auth',
  'not_found',
  'client',
]);

const serverSchema = z.strictObject({
  host: z.string().min(1).default('0.0.0.0'),
  port: int(0, 65535).default(8080),
  /**
   * If set, `/healthz`, `/readyz` and `/metrics` are served only on this port (bound to
   * `adminHost`), so they can be kept off the public listener.
   */
  adminPort: int(0, 65535).optional(),
  /** Interface for `adminPort`; defaults to `host`. */
  adminHost: z.string().min(1).optional(),
  bodyLimitBytes: int(1024).default(1_048_576),
  /** Maximum size of the request line plus headers (Node's `maxHeaderSize`). */
  maxHeaderBytes: int(1024, 1_048_576).default(16_384),
  /** Time allowed to receive the request headers (slowloris protection). */
  headersTimeoutMs: int(1).default(10_000),
  /** Time allowed to receive the whole request, headers and body (slow-body protection). */
  requestTimeoutMs: int(1).default(30_000),
  /** Idle keep-alive connections are closed after this long. */
  keepAliveTimeoutMs: int(1).default(5_000),
  /**
   * A socket with no bytes moving in either direction for this long is destroyed. Catches clients
   * that stop reading a response. Must exceed the longest silence a healthy request can have
   * (e.g. waiting for a non-streamed upstream reply).
   */
  socketIdleTimeoutMs: int(1).default(120_000),
  /**
   * After SIGTERM/SIGINT, how long the listener keeps accepting and serving while `/readyz`
   * already answers 503: the time a load balancer needs to stop routing here. Then the drain
   * starts. See docs/runbook.md for how it adds up with a Kubernetes preStop sleep.
   */
  shutdownDelayMs: int(0).default(1_000),
  /** How long the drain may take once the listener has closed; then the process exits 1. */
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
  /**
   * `native` (the default) sends `tool_choice` and `parallel_tool_calls` as they are. `emulated` is for servers
   * that ignore them (Ollama): the gateway applies them itself, as far as it can (see
   * docs/adr/0018-tool-calling.md).
   */
  toolChoice: z.enum(['native', 'emulated']).optional(),
});

const anthropicProviderSchema = z.strictObject({
  id: identifier,
  type: z.literal('anthropic'),
  baseUrl: httpUrl.default('https://api.anthropic.com'),
  apiKeyEnv: envVarName,
  /** Sent as `max_tokens` (mandatory upstream) when the client sets none. */
  defaultMaxTokens: int(1).default(4096),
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

const storeErrorPolicy = z.enum(['fail-open', 'fail-closed']);

const limitsSchema = z.strictObject({
  /** `memory` is per replica; `redis` shares limits across every replica. */
  store: z.enum(['memory', 'redis']).default('memory'),
  redis: z
    .strictObject({
      /** Name of the environment variable holding the Redis URL (it may contain a password). */
      urlEnv: envVarName,
      keyPrefix: z.string().max(64).default('genai-gateway:'),
      connectTimeoutMs: int(1).default(2_000),
      /** Upper bound on one limiter round trip; a slow Redis must not stall requests. */
      commandTimeoutMs: int(1).default(100),
    })
    .optional(),
  /** What a request gets when the limit store fails or times out. */
  onStoreError: z
    .strictObject({
      rateLimit: storeErrorPolicy.default('fail-open'),
      quota: storeErrorPolicy.default('fail-open'),
    })
    .prefault({}),
  /**
   * Completion tokens reserved against the quota when a request sets no `max_tokens`; the
   * reservation is replaced by actual usage when the request ends.
   */
  quotaReserveCompletionTokens: int(0).default(1_024),
});

const tracingSchema = z.strictObject({
  /**
   * Whether an incoming W3C `traceparent` is continued. Off by default: the gateway is a trust
   * boundary, so a client must not choose the trace id of the gateway's spans (it could merge its
   * requests into someone else's trace). The root span then starts a new trace and links to the
   * caller's span instead. Turn it on when every caller is a trusted internal service whose
   * traces should flow through. Either way the caller's `tracestate` and `baggage` are never sent
   * to providers. Exporting is configured by the standard OTEL_* environment variables.
   */
  trustIncomingContext: bool().default(false),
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
    limits: limitsSchema.prefault({}),
    tracing: tracingSchema.prefault({}),
  })
  .superRefine((config, ctx) => {
    if (config.limits.store === 'redis' && !config.limits.redis) {
      ctx.addIssue({
        code: 'custom',
        path: ['limits', 'redis'],
        message: 'is required when limits.store is "redis"',
      });
    }
    const { server } = config;
    // Node rejects a headers timeout longer than the request timeout.
    if (server.headersTimeoutMs > server.requestTimeoutMs) {
      ctx.addIssue({
        code: 'custom',
        path: ['server', 'headersTimeoutMs'],
        message: 'must be less than or equal to requestTimeoutMs',
      });
    }
    if (
      server.adminPort !== undefined &&
      server.adminPort !== 0 &&
      server.adminPort === server.port
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['server', 'adminPort'],
        message: 'must differ from server.port',
      });
    }
    if (server.socketIdleTimeoutMs <= config.resilience.timeoutMs) {
      ctx.addIssue({
        code: 'custom',
        path: ['server', 'socketIdleTimeoutMs'],
        message: 'must be greater than resilience.timeoutMs',
      });
    }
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
export type LimitsConfig = GatewayConfig['limits'];
export type RedisLimitsConfig = NonNullable<LimitsConfig['redis']>;
export type StoreErrorPolicy = z.infer<typeof storeErrorPolicy>;
export type TracingConfig = GatewayConfig['tracing'];
