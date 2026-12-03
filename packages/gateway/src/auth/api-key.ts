import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { TenantConfig } from '../config/index.js';
import type { Tenant } from '../domain/index.js';

export const API_KEY_PREFIX = 'gk_';

/** Hex sha256 of the key, as stored in `tenants[].apiKeyHashes`. */
export function hashApiKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

export function generateApiKey(): string {
  return `${API_KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
}

export function toTenant(config: TenantConfig): Tenant {
  return {
    id: config.id,
    name: config.name,
    allowedModels: [...config.allowedModels],
    rateLimit: { ...config.rateLimit },
    quota: { ...config.quota },
    pipeline: { ...config.pipeline },
  };
}

/** Extracts the token from an `Authorization: Bearer <token>` header value. */
export function parseBearerToken(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
  return match?.[1];
}

/**
 * Resolves an API key to its tenant. Only hashes are held in memory, and the presented key's
 * hash is compared against every stored hash in constant time, so neither the comparison nor
 * the position of a match leaks through timing.
 */
export class ApiKeyAuthenticator {
  private readonly entries: readonly { hash: Buffer; tenant: Tenant }[];

  constructor(tenants: readonly TenantConfig[]) {
    this.entries = tenants.flatMap((config) => {
      const tenant = toTenant(config);
      return config.apiKeyHashes.map((hex) => ({ hash: Buffer.from(hex, 'hex'), tenant }));
    });
  }

  authenticate(apiKey: string): Tenant | undefined {
    const presented = createHash('sha256').update(apiKey, 'utf8').digest();
    let found: Tenant | undefined;
    for (const entry of this.entries) {
      if (timingSafeEqual(presented, entry.hash) && found === undefined) {
        found = entry.tenant;
      }
    }
    return found;
  }
}
