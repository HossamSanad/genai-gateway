import { afterEach, describe, expect, it } from 'vitest';
import { buildDeps } from '../../src/container.js';
import { PromMetrics, createLogger } from '../../src/observability/index.js';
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

describe('series known at startup', () => {
  it('starts every bounded, configured series at 0 so rate() sees the first increment', async () => {
    gateway = createTestGateway();
    const m = gateway.metrics;
    const zero = async (name: string, labels: Record<string, string>) => {
      expect(await metricValue(m, name, labels), `${name} ${JSON.stringify(labels)}`).toBe(0);
    };
    for (const status of ['200', '400', '401', '429', '499', '500', '502', '503', '504']) {
      await zero('gateway_http_requests_total', {
        route: '/v1/chat/completions',
        method: 'POST',
        status,
      });
    }
    await zero('gateway_http_requests_total', {
      route: '/v1/models',
      method: 'GET',
      status: '200',
    });
    for (const outcome of ['success', 'server', 'timeout', 'network', 'client', 'circuit_open']) {
      await zero('gateway_upstream_attempts_total', { provider: 'mock', outcome });
    }
    await zero('gateway_circuit_state', { provider: 'mock-server-error', model: 'bad-1' });
    await zero('gateway_rate_limited_total', { tenant: 'limited', reason: 'quota' });
    await zero('gateway_rate_limited_total', { tenant: 'demo', reason: 'rate_limit' });
    for (const entity of ['email', 'phone', 'iban', 'card']) {
      await zero('gateway_pii_masked_total', { entity });
    }
    // The in-memory store has no store errors to count.
    expect(
      await m.registry.getSingleMetric('gateway_limits_store_errors_total')?.get(),
    ).toMatchObject({ values: [] });
    // Not initialised: the product of tenants, models, providers and outcomes is unbounded in
    // practice, and nothing alerts on it.
    expect(await metricValue(m, 'gateway_chat_requests_total', {})).toBeUndefined();
  });

  it('initialises content-filter series per rule for the stages it applies to', () => {
    const raw = rawTestConfig();
    raw.contentFilter = {
      rules: [
        { id: 'secrets', pattern: 'x', action: 'block', applyTo: 'both' },
        { id: 'injection', pattern: 'y', action: 'flag', applyTo: 'input' },
      ],
    };
    const metrics = new PromMetrics();
    buildDeps(testConfig(raw), { env: {}, metrics, logger: createLogger({ level: 'silent' }) });
    return metrics.render().then((text) => {
      expect(text).toContain(
        'gateway_content_filter_total{rule="secrets",action="block",stage="input"} 0',
      );
      expect(text).toContain(
        'gateway_content_filter_total{rule="secrets",action="block",stage="output"} 0',
      );
      expect(text).toContain(
        'gateway_content_filter_total{rule="injection",action="flag",stage="input"} 0',
      );
      expect(text).not.toContain('rule="injection",action="flag",stage="output"');
    });
  });
});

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
    // The API routes exist from startup (initialised at 0); everything else is `unmatched`.
    expect([...(labels.get('route') ?? [])].sort()).toEqual([
      '/v1/chat/completions',
      '/v1/models',
      'unmatched',
    ]);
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
    // `none`, plus the configured upstream models of gateway_circuit_state and the configured
    // aliases of the pre-initialised gateway_tool_calls_total.
    const configured = gateway.deps.config.models.flatMap((m) => [
      m.alias,
      ...m.targets.map((t) => t.model),
    ]);
    expect([...(labels.get('model') ?? [])].sort()).toEqual(
      [...new Set(['none', ...configured])].sort(),
    );
    const exposition = await gateway.metrics.render();
    for (const model of names.filter((name) => !configured.includes(name))) {
      expect(exposition).not.toContain(model);
    }
    // `hidden` is configured but not allowed for this tenant: it appears only at 0, pre-initialised.
    expect(
      await metricValue(gateway.metrics, 'gateway_chat_requests_total', { model: 'hidden' }),
    ).toBeUndefined();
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
      [{ model: 'unreachable', messages: message }, auth()],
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
      // Needles with a space in them: a bare digit run such as '4111' also occurs in random
      // request ids and timestamps, which made this assertion fail by chance.
      '4111 1111',
      '1111 1111 1111',
      '30 1234567',
      'deterministic mock response',
      'Summarize:',
    ]) {
      expect(all, forbidden).not.toContain(forbidden);
    }
  });
});
