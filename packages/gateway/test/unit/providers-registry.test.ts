import { describe, expect, it } from 'vitest';
import { ConfigError, type ProviderConfig } from '../../src/config/index.js';
import { systemClock } from '../../src/domain/index.js';
import {
  AnthropicProvider,
  MockProvider,
  OpenAiCompatibleProvider,
  createProviderRegistry,
} from '../../src/providers/index.js';

const configs: ProviderConfig[] = [
  { id: 'mock', type: 'mock', latencyMs: 0, chunkDelayMs: 0, failRate: 0, failWith: 'server' },
  { id: 'local', type: 'openai-compatible', baseUrl: 'http://localhost:11434/v1' },
  {
    id: 'openai',
    type: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
  },
  {
    id: 'anthropic',
    type: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    defaultMaxTokens: 4096,
  },
];

const fetchStub: typeof fetch = () => Promise.reject(new Error('network disabled in tests'));

describe('createProviderRegistry', () => {
  it('constructs every provider type with credentials from the environment', () => {
    const registry = createProviderRegistry(configs, {
      env: { OPENAI_API_KEY: 'sk-o', ANTHROPIC_API_KEY: 'sk-a' },
      clock: systemClock,
      random: () => 0,
      fetch: fetchStub,
    });
    expect(registry.ids()).toEqual(['mock', 'local', 'openai', 'anthropic']);
    expect(registry.get('mock')).toBeInstanceOf(MockProvider);
    const local = registry.get('local') as OpenAiCompatibleProvider;
    expect(local).toBeInstanceOf(OpenAiCompatibleProvider);
    expect(local.apiKey).toBeUndefined();
    expect((registry.get('openai') as OpenAiCompatibleProvider).apiKey).toBe('sk-o');
    const anthropic = registry.get('anthropic') as AnthropicProvider;
    expect(anthropic).toBeInstanceOf(AnthropicProvider);
    expect(anthropic.apiKey).toBe('sk-a');
    expect(anthropic.deps.fetch).toBe(fetchStub);
    expect(anthropic.deps.clock).toBe(systemClock);
    expect(local.deps.clock).toBe(systemClock);
    expect(registry.get('nope')).toBeUndefined();
  });

  it('fails fast, naming every missing credential variable', () => {
    const attempt = () =>
      createProviderRegistry(configs, {
        env: {},
        clock: systemClock,
        random: () => 0,
        fetch: fetchStub,
      });
    expect(attempt).toThrow(ConfigError);
    try {
      attempt();
    } catch (error) {
      expect((error as ConfigError).problems).toEqual([
        'providers[2].apiKeyEnv: environment variable OPENAI_API_KEY is not set',
        'providers[3].apiKeyEnv: environment variable ANTHROPIC_API_KEY is not set',
      ]);
    }
  });
});
