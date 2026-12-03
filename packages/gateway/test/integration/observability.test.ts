import { afterEach, describe, expect, it } from 'vitest';
import { buildDeps } from '../../src/container.js';
import { createLogger, type PromMetrics } from '../../src/observability/index.js';
import { flushMicrotasks } from '../helpers/clock.js';
import {
  DEMO_KEY,
  auth,
  createTestGateway,
  metricValue,
  rawTestConfig,
  testConfig,
  type TestGateway,
} from '../helpers/fixtures.js';

let gateway: TestGateway;

afterEach(async () => {
  await gateway.app.close();
});

function chat(body: Record<string, unknown>, headers: Record<string, string> = auth()) {
  return gateway.app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { 'content-type': 'application/json', ...headers },
    payload: body,
  });
}

/** Every value each label takes across all registered metrics. */
async function labelValues(metrics: PromMetrics): Promise<Map<string, Set<string>>> {
  const values = new Map<string, Set<string>>();
  for (const metric of await metrics.registry.getMetricsAsJSON()) {
    for (const sample of metric.values) {
      for (const [label, value] of Object.entries(sample.labels)) {
        const set = values.get(label) ?? new Set<string>();
        set.add(String(value));
        values.set(label, set);
      }
    }
  }
  return values;
}

describe('metric label cardinality', () => {
  it('collapses unknown routes and uncommon methods into fixed label values', async () => {
    gateway = createTestGateway();
    for (let i = 0; i < 25; i++) {
      await gateway.app.inject({ url: `/probe/${String(i)}?q=${String(i)}` });
      await gateway.app.inject({ method: 'POST', url: `/v1/chat/${String(i)}` });
    }
    await gateway.app.inject({ method: 'PROPFIND', url: '/v1/models' });
    await gateway.app.inject({ method: 'MKCOL', url: '/whatever' });

    const labels = await labelValues(gateway.metrics);
    expect([...(labels.get('route') ?? [])]).toEqual(['unmatched']);
    expect([...(labels.get('method') ?? [])].sort()).toEqual(['GET', 'POST', '_OTHER']);
    const exposition = await gateway.metrics.render();
    expect(exposition).not.toMatch(/probe|PROPFIND|MKCOL|\/v1\/chat\/\d/);
  });

  it('never turns a client-supplied model name into a label value', async () => {
    gateway = createTestGateway();
    const names = ['gpt-4o-attacker-1', 'hidden', '../../etc', 'x'.repeat(200)];
    for (const model of names) {
      await chat({ model, messages: [{ role: 'user', content: 'x' }] });
      await chat({ model, stream: true, messages: [{ role: 'user', content: 'x' }] });
    }
    const labels = await labelValues(gateway.metrics);
    expect([...(labels.get('model') ?? [])]).toEqual(['none']);
    const exposition = await gateway.metrics.render();
    for (const model of names) expect(exposition).not.toContain(model);
  });

  it('labels tenants only after authentication, so tenant values are the configured ids', async () => {
    gateway = createTestGateway();
    const hello = { model: 'default', messages: [{ role: 'user', content: 'x' }] };
    await chat(hello, { authorization: 'Bearer gk_not_a_tenant' });
    await chat(hello, {});
    expect(await metricValue(gateway.metrics, 'gateway_chat_requests_total', {})).toBeUndefined();

    await chat(hello);
    await chat(hello, auth('gk_test_limited_key'));
    await chat(hello, auth('gk_test_limited_key'));
    await chat(hello, auth('gk_test_limited_key'));
    const tenants = (await labelValues(gateway.metrics)).get('tenant') ?? new Set();
    expect([...tenants].sort()).toEqual(['demo', 'limited']);
  });
});

describe('runtime gauges and build info', () => {
  function slowConfig() {
    const raw = rawTestConfig();
    (raw.providers as unknown[]).push({
      id: 'mock-slow',
      type: 'mock',
      latencyMs: 100,
      chunkDelayMs: 100,
    });
    (raw.models as unknown[]).push({
      alias: 'slowly',
      targets: [{ provider: 'mock-slow', model: 'slow-1' }],
    });
    const tenants = raw.tenants as { allowedModels: string[] }[];
    tenants[0]?.allowedModels.push('slowly');
    return testConfig(raw);
  }

  async function settle(done: () => boolean): Promise<void> {
    for (let i = 0; i < 200 && !done(); i++) {
      gateway.clock.advance(100);
      await flushMicrotasks();
    }
  }

  it('tracks requests in flight', async () => {
    gateway = createTestGateway(slowConfig());
    const inFlight = () => metricValue(gateway.metrics, 'gateway_http_requests_in_flight', {});
    let finished = false;
    const pending = chat({ model: 'slowly', messages: [{ role: 'user', content: 'x' }] }).then(
      (res) => {
        finished = true;
        return res;
      },
    );
    await flushMicrotasks();
    expect(await inFlight()).toBe(1);
    await settle(() => finished);
    expect((await pending).statusCode).toBe(200);
    expect(await inFlight()).toBe(0);
  });

  it('tracks open streams', async () => {
    gateway = createTestGateway(slowConfig());
    const streams = () => metricValue(gateway.metrics, 'gateway_chat_active_streams', {});
    let finished = false;
    const pending = chat({
      model: 'slowly',
      stream: true,
      messages: [{ role: 'user', content: 'x' }],
    }).then((res) => {
      finished = true;
      return res;
    });
    // Step past the first-chunk latency: the stream is then open, waiting for the next chunk.
    for (let i = 0; i < 50 && (await streams()) !== 1; i++) {
      gateway.clock.advance(10);
      await flushMicrotasks();
    }
    expect(await streams()).toBe(1);
    expect(finished).toBe(false);
    await settle(() => finished);
    expect((await pending).statusCode).toBe(200);
    expect(await streams()).toBe(0);
  });

  it('exports gateway_build_info and process metrics from the production wiring', async () => {
    const deps = buildDeps(testConfig(), {
      env: { GIT_COMMIT: 'ABCDEF1234567' },
      logger: createLogger({ level: 'silent' }),
    });
    const exposition = await deps.metrics.render();
    expect(exposition).toMatch(
      /gateway_build_info\{version="0\.1\.0",revision="abcdef1234567",nodejs_version="[\d.]+"\} 1/,
    );
    expect(exposition).toContain('gateway_process_resident_memory_bytes');
    expect(exposition).toContain('gateway_nodejs_eventloop_lag_seconds');
  });

  it('does not let GIT_COMMIT inject arbitrary label text', async () => {
    const deps = buildDeps(testConfig(), {
      env: { GIT_COMMIT: 'main"} 1\nevil_metric 1' },
      logger: createLogger({ level: 'silent' }),
    });
    const exposition = await deps.metrics.render();
    expect(exposition).toContain('revision="unknown"');
    expect(exposition).not.toContain('evil_metric');
  });
});

describe('logs never contain credentials or content', () => {
  it('holds across success, streaming, auth failures, validation errors and upstream errors', async () => {
    gateway = createTestGateway();
    const pii = 'Contact jane.doe@example.com, card 4111 1111 1111 1111, phone +49 30 1234567';
    const secrets = {
      'x-api-key': 'sk-upstream-secret-value',
      cookie: 'session=cookie-secret-value',
      'proxy-authorization': 'Basic cHJveHk6c2VjcmV0',
    };
    const message = [{ role: 'user', content: pii }];
    const requests: [Record<string, unknown>, Record<string, string>][] = [
      [
        { model: 'default', messages: message },
        { ...auth(), ...secrets },
      ],
      [
        { model: 'default', stream: true, messages: message },
        { ...auth(), ...secrets },
      ],
      [{ model: 'fallback', messages: message }, auth()],
      [{ model: 'broken', messages: message }, auth()],
      [{ model: 'midstream', stream: true, messages: message }, auth()],
      [{ model: 'unimplemented', messages: message }, auth()],
      [{ model: 'default', messages: message, extra: pii }, auth()],
      [{ model: 'default', template: { id: 'summarize', variables: { text: pii } } }, auth()],
      [{ model: 'default', template: { id: 'nope', variables: { text: pii } } }, auth()],
      [
        { model: 'default', messages: message },
        { authorization: 'Bearer gk_wrong_secret_key_123' },
      ],
      [{ model: 'default', messages: message }, { authorization: `Basic ${DEMO_KEY}` }],
    ];
    for (const [body, headers] of requests) await chat(body, headers);
    await gateway.app.inject({ url: `/nowhere?api_key=${DEMO_KEY}`, headers: auth() });

    const accessLines = gateway.logs.filter((l) => l.msg === 'request completed');
    expect(accessLines).toHaveLength(requests.length + 1);

    const all = gateway.rawLogs.join('');
    for (const forbidden of [
      DEMO_KEY,
      'gk_wrong_secret_key_123',
      'Bearer',
      'sk-upstream-secret-value',
      'cookie-secret-value',
      'cHJveHk6c2VjcmV0',
      'jane.doe',
      'example.com',
      '4111',
      '1234567',
      'deterministic mock response',
      'Summarize:',
    ]) {
      expect(all, forbidden).not.toContain(forbidden);
    }
  });
});
