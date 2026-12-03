import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  API_KEY_PREFIX,
  ApiKeyAuthenticator,
  generateApiKey,
  MAX_API_KEY_LENGTH,
  hashApiKey,
  parseBearerToken,
} from '../../src/auth/index.js';
import type { TenantConfig } from '../../src/config/index.js';

function tenantConfig(id: string, keys: string[]): TenantConfig {
  return {
    id,
    name: id.toUpperCase(),
    apiKeyHashes: keys.map(hashApiKey),
    allowedModels: ['default'],
    rateLimit: { requestsPerMinute: 10 },
    quota: { tokensPerDay: 1000 },
    pipeline: { masking: true, contentFilter: false },
  };
}

describe('API keys', () => {
  it('hashes with sha256 hex', () => {
    expect(hashApiKey('abc')).toBe(createHash('sha256').update('abc').digest('hex'));
    expect(hashApiKey('abc')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('generates unique, prefixed, URL-safe keys', () => {
    const a = generateApiKey();
    const b = generateApiKey();
    expect(a).not.toBe(b);
    expect(a.startsWith(API_KEY_PREFIX)).toBe(true);
    expect(a).toMatch(/^gk_[A-Za-z0-9_-]{43}$/);
  });

  it.each([
    ['Bearer abc', 'abc'],
    ['bearer abc', 'abc'],
    ['Bearer   abc  ', 'abc'],
    ['Basic abc', undefined],
    ['Bearer', undefined],
    ['Bearer a b', undefined],
    ['', undefined],
    [undefined, undefined],
    ['Bearer gk_abc-_.~+/==', 'gk_abc-_.~+/=='],
    ['Bearer "abc"', undefined],
    ['Bearer abc,def', undefined],
    ['Bearer a=b', undefined],
    [`Bearer ${'a'.repeat(256)}`, 'a'.repeat(256)],
    [`Bearer ${'a'.repeat(257)}`, undefined],
    [`Bearer ${'a'.repeat(10_000)}`, undefined],
  ])('parses %j as %j', (header, token) => {
    expect(parseBearerToken(header)).toBe(token);
  });
});

describe('ApiKeyAuthenticator', () => {
  const authenticator = new ApiKeyAuthenticator([
    tenantConfig('alpha', ['key-a1', 'key-a2']),
    tenantConfig('beta', ['key-b']),
  ]);

  it('resolves each key to its tenant', () => {
    expect(authenticator.authenticate('key-a1')?.id).toBe('alpha');
    expect(authenticator.authenticate('key-a2')?.id).toBe('alpha');
    expect(authenticator.authenticate('key-b')?.id).toBe('beta');
  });

  it('rejects unknown keys and near misses', () => {
    expect(authenticator.authenticate('key-c')).toBeUndefined();
    expect(authenticator.authenticate('key-a')).toBeUndefined();
    expect(authenticator.authenticate('')).toBeUndefined();
    expect(authenticator.authenticate(hashApiKey('key-b'))).toBeUndefined();
  });

  it('rejects keys longer than the maximum without hashing them', () => {
    const long = 'k'.repeat(MAX_API_KEY_LENGTH + 1);
    const withLongKey = new ApiKeyAuthenticator([tenantConfig('long', [long])]);
    expect(withLongKey.authenticate(long)).toBeUndefined();
  });

  it('returns the tenant without key material', () => {
    const tenant = authenticator.authenticate('key-a1');
    expect(tenant).toEqual({
      id: 'alpha',
      name: 'ALPHA',
      allowedModels: ['default'],
      rateLimit: { requestsPerMinute: 10 },
      quota: { tokensPerDay: 1000 },
      pipeline: { masking: true, contentFilter: false },
    });
    expect(JSON.stringify(tenant)).not.toContain(hashApiKey('key-a1'));
  });
});
