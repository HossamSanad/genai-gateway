import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, parseConfig, parseConfigYaml } from '../../src/config/index.js';
import { rawTestConfig } from '../helpers/fixtures.js';

const EXAMPLE_CONFIG = fileURLToPath(
  new URL('../../../../gateway.config.example.yaml', import.meta.url),
);
const OLLAMA_EXAMPLE_CONFIG = fileURLToPath(
  new URL('../../../../examples/ollama/gateway.config.yaml', import.meta.url),
);

function problemsOf(fn: () => unknown): readonly string[] {
  try {
    fn();
  } catch (error) {
    if (error instanceof ConfigError) return error.problems;
    throw error;
  }
  throw new Error('expected a ConfigError');
}

const minimal = `
providers:
  - { id: mock, type: mock }
models:
  - alias: default
    targets: [{ provider: mock, model: mock-1 }]
tenants:
  - id: t
    name: T
    apiKeyHashes: ['${'a'.repeat(64)}']
    allowedModels: [default]
    rateLimit: { requestsPerMinute: 10 }
    quota: { tokensPerDay: 100 }
`;

describe('config', () => {
  it('loads the shipped example config', () => {
    const config = loadConfig(EXAMPLE_CONFIG, {});
    expect(config.server.port).toBe(8080);
    expect(config.providers.map((p) => p.type)).toEqual(['mock', 'mock']);
    expect(config.tenants[0]?.id).toBe('demo');
    expect(config.contentFilter.rules[0]).toMatchObject({ id: 'no-secrets', flags: 'i' });
  });

  it('applies defaults for every optional section', () => {
    const config = parseConfigYaml(minimal, {});
    expect(config.server).toEqual({
      host: '0.0.0.0',
      port: 8080,
      bodyLimitBytes: 1_048_576,
      maxHeaderBytes: 16_384,
      headersTimeoutMs: 10_000,
      requestTimeoutMs: 30_000,
      keepAliveTimeoutMs: 5_000,
      socketIdleTimeoutMs: 120_000,
      shutdownDelayMs: 1_000,
      shutdownGraceMs: 10_000,
    });
    expect(config.limits).toEqual({
      store: 'memory',
      onStoreError: { rateLimit: 'fail-open', quota: 'fail-open' },
      quotaReserveCompletionTokens: 1024,
    });
    expect(config.resilience).toEqual({
      timeoutMs: 30_000,
      maxRetries: 2,
      backoffBaseMs: 200,
      backoffMaxMs: 5_000,
      circuit: { failureThreshold: 5, cooldownMs: 30_000 },
    });
    expect(config.templates).toEqual([]);
    expect(config.tracing).toEqual({ trustIncomingContext: false });
    expect(config.contentFilter.rules).toEqual([]);
    expect(config.tenants[0]?.pipeline).toEqual({ masking: true, contentFilter: true });
    expect(config.providers[0]).toEqual({
      id: 'mock',
      type: 'mock',
      latencyMs: 0,
      chunkDelayMs: 0,
      failRate: 0,
      failWith: 'server',
    });
  });

  it('interpolates environment variables, defaults and escapes', () => {
    const yaml = `${minimal}
server:
  port: \${PORT}
  host: \${HOST:-127.0.0.1}
templates:
  - id: t1
    messages: [{ role: user, content: "literal $\${NOT_A_VAR} and {{x}}" }]
`;
    const config = parseConfigYaml(yaml, { PORT: '9090' });
    expect(config.server.port).toBe(9090);
    expect(config.server.host).toBe('127.0.0.1');
    expect(config.templates[0]?.messages[0]?.content).toBe('literal ${NOT_A_VAR} and {{x}}');
  });

  it('reports every missing environment variable with its path', () => {
    const yaml = `${minimal}\nserver:\n  port: \${PORT}\n  host: \${HOST}\n`;
    expect(problemsOf(() => parseConfigYaml(yaml, {}))).toEqual([
      'server.port: environment variable PORT is not set',
      'server.host: environment variable HOST is not set',
    ]);
  });

  it('rejects unknown keys so typos are caught', () => {
    const raw = { ...rawTestConfig(), sever: {} };
    expect(problemsOf(() => parseConfig(raw, {}))).toEqual([expect.stringContaining('sever')]);
  });

  it('checks cross references and uniqueness', () => {
    const raw = rawTestConfig();
    const providers = raw.providers as Record<string, unknown>[];
    const models = raw.models as Record<string, unknown>[];
    const tenants = raw.tenants as Record<string, unknown>[];
    providers.push({ id: 'mock', type: 'mock' });
    models.push({ alias: 'ghost', targets: [{ provider: 'nope', model: 'x' }] });
    tenants[1] = {
      ...tenants[1],
      allowedModels: ['missing'],
      apiKeyHashes: tenants[0]?.apiKeyHashes,
    };

    const problems = problemsOf(() => parseConfig(raw, {}));
    expect(problems).toEqual(
      expect.arrayContaining([
        'providers: duplicate id "mock"',
        expect.stringMatching(/^models\[9\]\.targets\[0\]\.provider: unknown provider "nope"$/),
        'tenants[1].allowedModels[0]: unknown model alias "missing"',
        expect.stringMatching(/^tenants: API key hash [0-9a-f]{12}… is assigned more than once$/),
      ]),
    );
  });

  it('compiles content-filter patterns at load time', () => {
    const raw = {
      ...rawTestConfig(),
      contentFilter: { rules: [{ id: 'bad', pattern: '(unclosed', action: 'block' }] },
    };
    expect(problemsOf(() => parseConfig(raw, {}))[0]).toMatch(
      /^contentFilter\.rules\[0\]\.pattern: invalid regular expression/,
    );
  });

  it('rejects stateful or unknown regex flags', () => {
    const raw = {
      ...rawTestConfig(),
      contentFilter: { rules: [{ id: 'g', pattern: 'x', flags: 'gi', action: 'flag' }] },
    };
    expect(problemsOf(() => parseConfig(raw, {}))[0]).toMatch(/^contentFilter\.rules\[0\]\.flags/);
  });

  it('rejects API keys stored in place of hashes, and secrets in place of env names', () => {
    const raw = rawTestConfig();
    const [firstTenant] = raw.tenants as Record<string, unknown>[];
    if (!firstTenant) throw new Error('fixture has no tenant');
    firstTenant.apiKeyHashes = ['gk_plaintext'];
    (raw.providers as Record<string, unknown>[]).push({
      id: 'a',
      type: 'anthropic',
      apiKeyEnv: 'sk-ant-123',
    });
    const problems = problemsOf(() => parseConfig(raw, {}));
    expect(problems).toEqual(
      expect.arrayContaining([
        'tenants[0].apiKeyHashes[0]: must be a lowercase hex sha256 digest',
        expect.stringContaining('must be an environment variable name, not a value'),
      ]),
    );
  });

  it('defaults anthropic defaultMaxTokens to 4096 and validates it', () => {
    const withAnthropic = (extra: Record<string, unknown>) => {
      const raw = rawTestConfig();
      (raw.providers as Record<string, unknown>[]).push({
        id: 'claude',
        type: 'anthropic',
        apiKeyEnv: 'ANTHROPIC_API_KEY',
        ...extra,
      });
      return raw;
    };
    const find = (raw: Record<string, unknown>) =>
      parseConfig(raw, {}).providers.find((p) => p.id === 'claude');
    expect(find(withAnthropic({}))).toMatchObject({ defaultMaxTokens: 4096 });
    expect(find(withAnthropic({ defaultMaxTokens: 1024 }))).toMatchObject({
      defaultMaxTokens: 1024,
    });
    expect(problemsOf(() => parseConfig(withAnthropic({ defaultMaxTokens: 0 }), {}))).toEqual([
      expect.stringMatching(/^providers\[\d+\]\.defaultMaxTokens: /),
    ]);
  });

  it('loads the Ollama example config, which emulates tool_choice', () => {
    const config = loadConfig(OLLAMA_EXAMPLE_CONFIG, {});
    expect(config.providers[0]).toEqual({
      id: 'ollama',
      type: 'openai-compatible',
      baseUrl: 'http://localhost:11434/v1',
      toolChoice: 'emulated',
    });
    expect(config.models.map((m) => m.targets.map((t) => t.provider))).toEqual([
      ['ollama', 'mock'],
      ['ollama'],
    ]);
  });

  it('accepts native or emulated toolChoice on openai-compatible providers only', () => {
    const withProvider = (provider: Record<string, unknown>) => {
      const raw = rawTestConfig();
      (raw.providers as Record<string, unknown>[]).push({ id: 'extra', ...provider });
      return raw;
    };
    const local = { type: 'openai-compatible', baseUrl: 'http://localhost:11434/v1' };
    for (const toolChoice of ['native', 'emulated']) {
      expect(
        parseConfig(withProvider({ ...local, toolChoice }), {}).providers.at(-1),
      ).toMatchObject({ toolChoice });
    }
    expect(
      problemsOf(() => parseConfig(withProvider({ ...local, toolChoice: 'ignored' }), {})),
    ).toEqual([expect.stringMatching(/^providers\[\d+\]\.toolChoice: /)]);
    expect(
      problemsOf(() =>
        parseConfig(
          withProvider({ type: 'anthropic', apiKeyEnv: 'K', toolChoice: 'emulated' }),
          {},
        ),
      ),
    ).toHaveLength(1);
  });

  it('requires backoffMaxMs >= backoffBaseMs', () => {
    const raw = { ...rawTestConfig(), resilience: { backoffBaseMs: 500, backoffMaxMs: 100 } };
    expect(problemsOf(() => parseConfig(raw, {}))).toEqual([
      'resilience.backoffMaxMs: must be greater than or equal to backoffBaseMs',
    ]);
  });

  it('validates the limits section', () => {
    const redis = { ...rawTestConfig(), limits: { store: 'redis' } };
    expect(problemsOf(() => parseConfig(redis, {}))).toEqual([
      'limits.redis: is required when limits.store is "redis"',
    ]);
    const inlineUrl = {
      ...rawTestConfig(),
      limits: { store: 'redis', redis: { urlEnv: 'redis://:password@redis:6379' } },
    };
    expect(problemsOf(() => parseConfig(inlineUrl, {}))[0]).toMatch(
      /^limits\.redis\.urlEnv: must be an environment variable name/,
    );
    const config = parseConfig(
      {
        ...rawTestConfig(),
        limits: {
          store: 'redis',
          redis: { urlEnv: 'REDIS_URL' },
          onStoreError: { quota: 'fail-closed' },
        },
      },
      {},
    );
    expect(config.limits).toEqual({
      store: 'redis',
      redis: {
        urlEnv: 'REDIS_URL',
        keyPrefix: 'genai-gateway:',
        connectTimeoutMs: 2_000,
        commandTimeoutMs: 100,
      },
      onStoreError: { rateLimit: 'fail-open', quota: 'fail-closed' },
      quotaReserveCompletionTokens: 1024,
    });
    const badPolicy = { ...rawTestConfig(), limits: { onStoreError: { rateLimit: 'ignore' } } };
    expect(problemsOf(() => parseConfig(badPolicy, {}))[0]).toMatch(
      /^limits\.onStoreError\.rateLimit:/,
    );
  });

  it('keeps server timeouts and ports consistent', () => {
    const raw = {
      ...rawTestConfig(),
      server: {
        port: 8080,
        adminPort: 8080,
        headersTimeoutMs: 5_000,
        requestTimeoutMs: 1_000,
        socketIdleTimeoutMs: 1_000,
      },
      resilience: { timeoutMs: 1_000 },
    };
    expect(problemsOf(() => parseConfig(raw, {}))).toEqual([
      'server.headersTimeoutMs: must be less than or equal to requestTimeoutMs',
      'server.adminPort: must differ from server.port',
      'server.socketIdleTimeoutMs: must be greater than resilience.timeoutMs',
    ]);
  });

  it('produces a readable multi-line message', () => {
    const error = (() => {
      try {
        parseConfigYaml('providers: []', {}, 'my.yaml');
      } catch (e) {
        return e as ConfigError;
      }
      throw new Error('expected failure');
    })();
    expect(error.message.split('\n')[0]).toBe('Invalid configuration (my.yaml):');
    expect(error.message).toContain('  - providers:');
    expect(error.message).toContain('  - tenants:');
  });

  it('reports YAML syntax errors and unreadable files', () => {
    expect(problemsOf(() => parseConfigYaml('a: [1, 2', {}))[0]).toMatch(/^YAML syntax error/);
    expect(problemsOf(() => loadConfig('/definitely/not/here.yaml', {}))[0]).toMatch(
      /^cannot read file/,
    );
  });

  it('loads a config file from disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gateway-config-'));
    const path = join(dir, 'gateway.yaml');
    writeFileSync(path, minimal);
    expect(loadConfig(path, {}).models[0]?.alias).toBe('default');
  });
});
