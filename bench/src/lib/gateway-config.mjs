// Gateway configurations used by the scenarios. JSON is valid YAML, so the config is written as
// JSON and validated by the gateway's own loader at startup.
import { apiKey } from './processes.mjs';

/** Fake-upstream profiles (see src/fake-upstream.mjs) shared by direct and gateway runs. */
export const PROFILES = {
  // Non-streamed, no added latency: isolates the gateway's own cost.
  fast: { latencyMs: 0, completionWords: 64, echo: true },
  // Streamed: 50 chunks, 20 ms apart (about 50 tokens/s), first chunk after 50 ms.
  stream: { latencyMs: 50, chunks: 50, chunkIntervalMs: 20, stamp: true },
  // Token-sized chunks (4 characters, as LLM tokens typically are), 20 ms apart, no stamps.
  'stream-tokens': { latencyMs: 50, chunks: 50, chunkIntervalMs: 20, chunkText: ' tok' },
  // Streamed echo of the prompt in 7-character pieces, so placeholders arrive split.
  'stream-echo': { latencyMs: 0, chunks: 5, chunkIntervalMs: 1, echo: true, echoChunkChars: 7 },
  // A 3-second stream, for shutdown tests.
  'stream-3s': { latencyMs: 20, chunks: 60, chunkIntervalMs: 50 },
  // An 8-second stream: with the default keep-alive timeout, longer than the default grace.
  'stream-8s': { latencyMs: 20, chunks: 80, chunkIntervalMs: 100 },
  // A 6-second stream, longer than a short shutdown grace period.
  'stream-6s': { latencyMs: 20, chunks: 60, chunkIntervalMs: 100 },
  // As fast as the socket accepts: 4 KiB per chunk, 25 000 chunks (about 100 MiB).
  flood: { latencyMs: 0, chunks: 25_000, chunkIntervalMs: 0, chunkChars: 4096 },
};

/** Content-filter rules of the kind an operator would configure. */
export const FILTER_RULES = [
  {
    id: 'private-key',
    pattern: 'BEGIN (RSA|EC|OPENSSH) PRIVATE KEY',
    flags: 'i',
    action: 'block',
    applyTo: 'both',
  },
  { id: 'aws-access-key', pattern: '\\bAKIA[0-9A-Z]{16}\\b', action: 'block', applyTo: 'both' },
  {
    id: 'prompt-injection',
    pattern: 'ignore (all )?(previous|prior) instructions',
    flags: 'i',
    action: 'flag',
    applyTo: 'input',
  },
  {
    id: 'internal-hostname',
    pattern: '\\b[a-z0-9-]+\\.corp\\.internal\\b',
    action: 'flag',
    applyTo: 'output',
  },
];

/** Tenants per pipeline configuration; every tenant may use every alias. */
export const PIPELINES = {
  off: { masking: false, contentFilter: false },
  masking: { masking: true, contentFilter: false },
  full: { masking: true, contentFilter: true },
};

/**
 * Builds a gateway config. `tenants` maps tenant id to `{ pipeline, requestsPerMinute,
 * tokensPerDay }`; every tenant gets a fresh key, returned in `keys`.
 */
export function gatewayConfig({
  port,
  adminPort,
  upstreamUrl,
  tenants = defaultTenants(),
  limits = { store: 'memory' },
  shutdownGraceMs = 10_000,
  resilience = {},
  server = {},
}) {
  const keys = {};
  const aliases = Object.keys(PROFILES);
  const tenantList = Object.entries(tenants).map(([id, t]) => {
    const { key, hash } = apiKey(id);
    keys[id] = key;
    return {
      id,
      name: `bench ${id}`,
      apiKeyHashes: [hash],
      allowedModels: aliases,
      rateLimit: { requestsPerMinute: t.requestsPerMinute ?? 1_000_000_000 },
      quota: { tokensPerDay: t.tokensPerDay ?? 1_000_000_000_000 },
      pipeline: t.pipeline ?? PIPELINES.off,
    };
  });
  const config = {
    server: {
      host: '127.0.0.1',
      port,
      adminPort,
      bodyLimitBytes: 1_048_576,
      shutdownGraceMs,
      ...server,
    },
    providers: [{ id: 'fake', type: 'openai-compatible', baseUrl: `${upstreamUrl}/v1` }],
    models: aliases.map((alias) => ({ alias, targets: [{ provider: 'fake', model: alias }] })),
    resilience: { timeoutMs: 30_000, maxRetries: 0, ...resilience },
    contentFilter: { rules: FILTER_RULES },
    tenants: tenantList,
    limits,
  };
  return { yaml: JSON.stringify(config, null, 2), keys };
}

function defaultTenants() {
  return Object.fromEntries(Object.entries(PIPELINES).map(([id, pipeline]) => [id, { pipeline }]));
}

/**
 * The request body used for non-streamed overhead runs: about 600 characters of prose with one
 * e-mail address and one phone number, so masking has work to do and the filter scans real text.
 */
export function overheadBody(model = 'fast') {
  return {
    model,
    messages: [
      { role: 'system', content: 'You are a helpful assistant for a customer support team.' },
      {
        role: 'user',
        content:
          'A customer wrote in about an invoice that was charged twice last month. Their contact ' +
          'address is jane.doe@example.com and they asked to be called back on +44 20 7946 0958 ' +
          'between nine and five. Summarise the situation for the billing team in two sentences, ' +
          'suggest the next step, and list any information we still need before we can issue a ' +
          'refund. Keep the tone neutral and do not promise a specific date for the refund.',
      },
    ],
    max_tokens: 256,
  };
}
