import { ConfigError, type Env, type ProviderConfig } from '../config/index.js';
import type { Clock, RandomSource } from '../domain/index.js';
import { AnthropicProvider } from './anthropic.js';
import { MockProvider } from './mock.js';
import { OpenAiCompatibleProvider } from './openai-compatible.js';
import type { Provider } from './provider.js';

export class ProviderRegistry {
  private readonly providers: ReadonlyMap<string, Provider>;

  constructor(providers: readonly Provider[]) {
    this.providers = new Map(providers.map((provider) => [provider.id, provider]));
  }

  get(id: string): Provider | undefined {
    return this.providers.get(id);
  }

  ids(): string[] {
    return [...this.providers.keys()];
  }
}

export interface ProviderFactoryDeps {
  /** Source of provider credentials; keys are referenced by variable name in config. */
  env: Env;
  clock: Clock;
  random: RandomSource;
  fetch: typeof globalThis.fetch;
}

/** Builds every configured provider. Fails fast if a referenced credential is missing. */
export function createProviderRegistry(
  configs: readonly ProviderConfig[],
  deps: ProviderFactoryDeps,
): ProviderRegistry {
  const problems: string[] = [];
  const secret = (index: number, name: string | undefined): string | undefined => {
    if (name === undefined) return undefined;
    const value = deps.env[name];
    if (!value) {
      problems.push(`providers[${index}].apiKeyEnv: environment variable ${name} is not set`);
    }
    return value;
  };

  const providers = configs.map((config, index): Provider => {
    switch (config.type) {
      case 'mock':
        return new MockProvider(config, { clock: deps.clock, random: deps.random });
      case 'openai-compatible':
        return new OpenAiCompatibleProvider(config, secret(index, config.apiKeyEnv), {
          fetch: deps.fetch,
          clock: deps.clock,
        });
      case 'anthropic':
        return new AnthropicProvider(config, secret(index, config.apiKeyEnv) ?? '', {
          fetch: deps.fetch,
          clock: deps.clock,
        });
    }
  });

  if (problems.length > 0) {
    throw new ConfigError('environment', problems);
  }
  return new ProviderRegistry(providers);
}
