# SAP CAP service calling the gateway

A minimal [SAP Cloud Application Programming Model](https://cap.cloud.sap/docs) (Node.js) service
that exposes one unbound OData V4 action, `summarize(text)`, implemented by calling the gateway
through `@genai-gateway/sdk` with the gateway's `summarize` prompt template. It shows how an
enterprise CAP application consumes LLMs without importing any provider SDK or holding provider
keys: the prompt lives in the gateway's config, the app holds one gateway API key, and limits,
masking, filtering, fallback and observability are the gateway's job.

- `srv/summarize-service.cds`: the service model (action + return type). No entities, so no
  database is needed.
- `srv/summarize-service.js`: the handler (ES module). It maps gateway errors to OData errors
  (content filter → 400, rate limit or quota → 429, unreachable → 503, anything else → 502) and
  forwards CAP's request id (`cds.context.id`, taken from `x-correlation-id` when the caller sends
  one) as the gateway's `x-request-id`, so one id finds the request in both services' logs.
- `package.json`: `cds.requires["genai-gateway"].credentials` holds the gateway URL and model
  alias. The API key is a secret and is read from `GATEWAY_API_KEY` only.

This directory is deliberately not an npm workspace of the repository: it has its own
`package.json` and lockfile, so the repository's install stays lean. It depends on the SDK
through `file:../../packages/sdk`, so build the SDK first.

## Run

```sh
# 1. from the repository root: build, then start the gateway with the example config
npm ci && npm run build
GATEWAY_CONFIG=gateway.config.example.yaml npm start

# 2. in this directory
npm ci
GATEWAY_API_KEY=gk_demo_local_development_only npm start    # cds-serve on http://localhost:4004

# 3. call the action
curl -s -X POST http://localhost:4004/odata/v4/summarize/summarize \
  -H 'content-type: application/json' \
  -d '{"text":"CAP services can call any LLM through the gateway, with one API key and central limits."}'
```

`GATEWAY_URL` overrides the configured gateway URL and `PORT` the CAP port. `@sap/cds-dk` is not
required: `cds-serve` ships with `@sap/cds`. In development CAP uses mocked authentication; a real
deployment would add `@requires` to the service and run behind the platform's authentication.

## Output

Captured from a real run (`@sap/cds` 10.2.2, Node.js 22, gateway with the example config; the
CAP service ran on port 4141 and the gateway on 18181 because the defaults were taken).

```text
[cds] - loaded model from 1 file(s):

  srv/summarize-service.cds

[cds] - using auth strategy { kind: 'mocked' }
[cds] - serving SummarizeService {
  at: [ '/odata/v4/summarize' ],
  decl: 'srv/summarize-service.cds:1',
  impl: 'srv/summarize-service.js'
}
[cds] - server listening on { url: 'http://localhost:4141' }
[cds] - server v10.2.2 launched in 142 ms
```

The action:

```text
$ curl -s -X POST http://localhost:4141/odata/v4/summarize/summarize -H 'content-type: application/json' \
    -d '{"text":"CAP services can call any LLM through the gateway, with one API key and central limits."}'
{"@odata.context":"$metadata#SummarizeService.Summary","summary":"This is a deterministic mock response from mock-1. You said: CAP services can call any LLM through the gateway, with one API key and central limits.","provider":"mock","model":"mock-1","totalTokens":60,"requestId":"d9aa856c-7812-4265-86b8-cffa07ae861a"}
```

The mock provider echoes the last user message, which the gateway built from its `summarize`
template. A caller's correlation id becomes the gateway's request id:

```text
$ curl -s -X POST http://localhost:4141/odata/v4/summarize/summarize -H 'content-type: application/json' \
    -H 'x-correlation-id: order-4711' -d '{"text":"Correlated call"}'
{"@odata.context":"$metadata#SummarizeService.Summary","summary":"This is a deterministic mock response from mock-1. You said: Correlated call","provider":"mock","model":"mock-1","totalTokens":28,"requestId":"order-4711"}
```

Errors, mapped to OData error responses:

```text
$ curl -s -X POST .../summarize -H 'content-type: application/json' -d '{"text":"-----BEGIN RSA PRIVATE KEY----- MIIE..."}'
{"error":{"message":"The text was rejected by the content policy.","code":"400","@Common.numericSeverity":4}}
HTTP 400

$ curl -s -X POST .../summarize -H 'content-type: application/json' -d '{}'
{"error":{"message":"Provide the missing value.","code":"ASSERT_MANDATORY","target":"text","@Common.numericSeverity":4}}
HTTP 400

# with the gateway stopped (after the SDK's retries of the refused connection)
$ curl -s -X POST .../summarize -H 'content-type: application/json' -d '{"text":"Is anyone there?"}'
{"error":{"message":"The AI service is not reachable. Try again later.","code":"503","@Common.numericSeverity":4}}
HTTP 503
```
