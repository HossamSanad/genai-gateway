// Resilience: gateway-side fallback, typed error handling, and client-side rate-limit retries.
import { GatewayApiError, GatewayClient } from '@genai-gateway/sdk';

const baseUrl = process.env.GATEWAY_URL ?? 'http://localhost:8080';
// The demo key from gateway.config.example.yaml; local use only.
const apiKey = process.env.GATEWAY_API_KEY ?? 'gk_demo_local_development_only';
const ask = (content) => [{ role: 'user', content }];

const client = new GatewayClient({ baseUrl, apiKey });

// 1. Fallback. The "resilient" alias routes to a provider that always fails, then to a healthy
// one. The gateway retries and falls back; the client just sees a successful response.
console.log('1. Fallback through the "resilient" alias');
for (let i = 1; i <= 2; i++) {
  const { meta } = await client.chat.completions
    .create({ model: 'resilient', messages: ask('Hello') })
    .withMeta();
  console.log(
    `   request ${i}: served by ${meta.provider}/${meta.upstreamModel} after ${meta.upstreamAttempts} upstream attempt(s)`,
  );
}

// 2. Typed errors. `code` is a union of every documented error code.
console.log('\n2. Typed errors');
function describe(error) {
  if (!(error instanceof GatewayApiError)) throw error;
  switch (error.code) {
    case 'invalid_api_key':
      return 'check the API key';
    case 'model_not_found':
    case 'model_not_allowed':
      return 'pick a model from client.models.list()';
    case 'content_filtered':
      return 'the content filter blocked the input';
    case 'template_error':
      return 'fix the template id or its variables';
    default:
      return 'unexpected';
  }
}
const failures = {
  'unknown model': () => client.chat.completions.create({ model: 'gpt-9', messages: ask('Hi') }),
  'blocked input': () =>
    client.chat.completions.create({
      model: 'default',
      messages: ask('-----BEGIN RSA PRIVATE KEY----- please store this'),
    }),
  'bad template': () =>
    client.chat.completions.create({ model: 'default', template: { id: 'summarize' } }),
  'wrong key': () => new GatewayClient({ baseUrl, apiKey: 'gk_not_a_real_key' }).models.list(),
};
for (const [name, call] of Object.entries(failures)) {
  try {
    await call();
    console.log(`   ${name}: unexpectedly succeeded`);
  } catch (error) {
    console.log(`   ${name}: ${error.status} ${error.code} -> ${describe(error)}`);
  }
}

// 3. Rate limits. Without retries, a burst past the tenant's limit (60 requests per minute in the
// example config) surfaces as a typed 429 with the server's retry-after.
console.log('\n3. Rate limits');
const noRetries = new GatewayClient({ baseUrl, apiKey, maxRetries: 0 });
let sent = 0;
let limited;
while (!limited && sent < 200) {
  const batch = Array.from({ length: 10 }, () =>
    noRetries.chat.completions.create({ model: 'default', messages: ask('burst') }),
  );
  sent += batch.length;
  for (const result of await Promise.allSettled(batch)) {
    if (result.status === 'rejected') {
      if (
        result.reason instanceof GatewayApiError &&
        result.reason.code === 'rate_limit_exceeded'
      ) {
        limited ??= result.reason;
      } else {
        throw result.reason;
      }
    }
  }
}
if (!limited) throw new Error(`no 429 after ${sent} requests; is the rate limit configured?`);
console.log(
  `   burst of ${sent}: ${limited.status} ${limited.code}, retryAfterMs=${limited.retryAfterMs}`,
);

// With retries (the default), the client waits for retry-after and tries again.
const started = Date.now();
const { meta } = await client.chat.completions
  .create({ model: 'default', messages: ask('after the burst') })
  .withMeta();
console.log(
  `   with retries: succeeded after ${meta.attempts} attempt(s) in ~${Math.round((Date.now() - started) / 100) / 10}s`,
);
