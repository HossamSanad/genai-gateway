# 0012. API keys stored as SHA-256 digests, looked up by digest

Status: Accepted

## Context

Tenants authenticate with bearer API keys. The configuration file (and anything that copies it:
repositories, config maps, backups) must not contain usable keys. Authentication runs on every
request, including unauthenticated floods, so its cost must not grow with the number of keys,
and it must not leak information about stored keys through timing.

## Decision

`ApiKeyAuthenticator` and `createAuthHook` (`auth/api-key.ts`, `auth/hook.ts`):

- Config stores lowercase hex SHA-256 digests (`tenants[].apiKeyHashes`); a tenant may have
  several, which allows rotation. `npm run generate-api-key` prints a new `gk_` key (256 random
  bits, base64url) and its digest.
- The presented key is hashed and looked up in a map keyed by digest, then confirmed with
  `timingSafeEqual`. The map lookup's timing can only depend on the attacker's own digest.
- `Authorization` must be exactly one `Bearer <token>` header with an RFC 6750 `b64token` of at
  most 256 characters. A repeated `Authorization` header is rejected rather than resolved.
- Authentication runs in `onRequest`, before the body is read, so an unauthenticated request
  costs one hash and never a body parse.

## Consequences

- A leaked config file does not leak keys; duplicate digests across tenants are rejected at
  startup.
- Authentication cost is constant in the number of keys.
- Cost: an unsalted fast hash is only safe because generated keys have 256 bits of entropy. A
  low-entropy key chosen by hand would be brute-forceable offline from a leaked digest. Nothing
  enforces the generated format.
- Cost: keys identify tenants, not individual callers or keys: metrics, logs and limits are per
  tenant, so two keys of one tenant cannot be told apart in telemetry, and a single leaked key
  cannot be revoked without a config change and restart ([0013](0013-yaml-configuration-env-secrets.md)).
- Cost: no key expiry or scopes beyond the tenant's model allow-list.

## Alternatives rejected

- Plaintext keys in config: a config leak is a credential leak.
- bcrypt/argon2 digests: designed for low-entropy passwords; per-request cost would make
  unauthenticated floods expensive, and per-key salts would rule out a digest lookup and force an
  O(keys) scan.
- Scanning all stored digests with `timingSafeEqual`: O(keys) per request with no security gain
  over a digest lookup.
- Resolving repeated `Authorization` headers (first or last wins): Node keeps the first, a proxy
  may use the last; that disagreement is where auth-confusion bugs come from.
