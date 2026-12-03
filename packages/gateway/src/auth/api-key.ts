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

/** Longest token accepted; generated keys are 46 characters. Bounds the work an attacker can cause. */
export const MAX_API_KEY_LENGTH = 256;

// RFC 6750 `b64token`; generated keys (`gk_` + base64url) are a subset.
const BEARER = /^Bearer[ \t]+([A-Za-z0-9\-._~+/]+=*)[ \t]*$/i;

/** Extracts the token from an `Authorization: Bearer <token>` header value. */
export function parseBearerToken(header: string | undefined): string | undefined {
  if (!header || header.length > MAX_API_KEY_LENGTH + 16) return undefined;
  const token = BEARER.exec(header)?.[1];
  return token !== undefined && token.length <= MAX_API_KEY_LENGTH ? token : undefined;
}

/**
 * Resolves an API key to its tenant in constant time with respect to the number of tenants.
 *
 * Only hashes are held in memory. The presented key is hashed and looked up by its digest: the
 * lookup's timing can only reveal something about the attacker's own digest, never about a stored
 * key, because finding a key for a chosen digest means inverting SHA-256. The final comparison is
 * still constant-time as defence in depth. Scanning every stored hash instead would make each
 * unauthenticated request cost O(keys) comparisons.
 */
export class ApiKeyAuthenticator {
  private readonly byHash: ReadonlyMap<string, { hash: Buffer; tenant: Tenant }>;

  constructor(tenants: readonly TenantConfig[]) {
    const entries = new Map<string, { hash: Buffer; tenant: Tenant }>();
    for (const config of tenants) {
      const tenant = toTenant(config);
      for (const hex of config.apiKeyHashes) {
        entries.set(hex.toLowerCase(), { hash: Buffer.from(hex, 'hex'), tenant });
      }
    }
    this.byHash = entries;
  }

  authenticate(apiKey: string): Tenant | undefined {
    if (apiKey.length === 0 || apiKey.length > MAX_API_KEY_LENGTH) return undefined;
    const presented = createHash('sha256').update(apiKey, 'utf8').digest();
    const entry = this.byHash.get(presented.toString('hex'));
    if (entry === undefined || !timingSafeEqual(presented, entry.hash)) return undefined;
    return entry.tenant;
  }
}
