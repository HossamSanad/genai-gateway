#!/usr/bin/env node
// Generates a new gateway API key and the sha256 hash to put in `tenants[].apiKeyHashes`.
// The key is shown once; only the hash belongs in configuration.
// Keep the format in sync with generateApiKey/hashApiKey in packages/gateway/src/auth/api-key.ts.
import { createHash, randomBytes } from 'node:crypto';

const key = `gk_${randomBytes(32).toString('base64url')}`;
const hash = createHash('sha256').update(key, 'utf8').digest('hex');

console.log(`API key (give to the client, store securely): ${key}`);
console.log(`sha256 (add to tenants[].apiKeyHashes):        ${hash}`);
