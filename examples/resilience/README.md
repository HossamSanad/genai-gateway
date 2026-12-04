# Resilience

Shows what an application sees when things go wrong, against the example config:

1. **Fallback.** The `resilient` alias lists a provider that always fails (`mock-flaky`) before
   the healthy mock. The gateway retries the failing target, falls back, and the client gets a
   normal response; `withMeta()` shows which provider served it and how many upstream attempts it
   took.
2. **Typed errors.** `GatewayApiError.code` is a union of every documented error code, so error
   handling is a `switch` the compiler can check.
3. **Rate limits.** A burst past the demo tenant's 60 requests per minute, with client retries
   off, surfaces as a `429 rate_limit_exceeded` carrying `retryAfterMs`. With retries on (the
   default), the client waits for `retry-after` and succeeds.

```sh
# from the repository root, with a freshly started gateway
npm ci && npm run build
GATEWAY_CONFIG=gateway.config.example.yaml npm start      # terminal 1
node examples/resilience/index.mjs                         # terminal 2
```

## Output

Captured from a real run against a freshly started gateway:

```text
1. Fallback through the "resilient" alias
   request 1: served by mock/mock-1 after 4 upstream attempt(s)
   request 2: served by mock/mock-1 after 3 upstream attempt(s)

2. Typed errors
   unknown model: 404 model_not_found -> pick a model from client.models.list()
   blocked input: 400 content_filtered -> the content filter blocked the input
   bad template: 400 template_error -> fix the template id or its variables
   wrong key: 401 invalid_api_key -> check the API key

3. Rate limits
   burst of 60: 429 rate_limit_exceeded, retryAfterMs=1000
   with retries: succeeded after 2 attempt(s) in ~1s
```

Request 1 takes three attempts on `mock-flaky` (one try plus `maxRetries: 2`) and one on the
mock. Request 2 takes only two on `mock-flaky`: its fifth consecutive failure opens that target's
circuit breaker, which stops retrying it. For the next 30 seconds (`cooldownMs`) requests skip it
entirely and are served in one attempt, so a second run within that window prints different
attempt counts. The burst size depends on how many requests the gateway has already seen in the
current minute.
