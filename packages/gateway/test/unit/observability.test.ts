import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { NoopTracer, PromMetrics, createLogger } from '../../src/observability/index.js';
import { metricValue } from '../helpers/fixtures.js';

describe('PromMetrics', () => {
  it('registers every metric named in the architecture contract', async () => {
    const metrics = new PromMetrics();
    const names = (await metrics.registry.getMetricsAsJSON()).map((m) => m.name).sort();
    expect(names).toEqual(
      [
        'gateway_http_requests_total',
        'gateway_http_request_duration_seconds',
        'gateway_chat_requests_total',
        'gateway_chat_time_to_first_token_seconds',
        'gateway_tokens_total',
        'gateway_tool_calls_total',
        'gateway_upstream_attempts_total',
        'gateway_circuit_state',
        'gateway_rate_limited_total',
        'gateway_content_filter_total',
        'gateway_pii_masked_total',
        'gateway_limits_store_errors_total',
        'gateway_http_requests_in_flight',
        'gateway_chat_active_streams',
        'gateway_build_info',
      ].sort(),
    );
  });

  it('records each metric with its labels', async () => {
    const m = new PromMetrics();
    m.observeHttpRequest({ route: '/v1/models', method: 'GET', status: 200 }, 0.01);
    m.countChatRequest({ tenant: 't', model: 'default', provider: 'mock', outcome: 'success' });
    m.observeTimeToFirstToken({ model: 'default', provider: 'mock', stage: 'client' }, 0.2);
    m.countTokens(
      { tenant: 't', model: 'default', provider: 'mock' },
      { promptTokens: 3, completionTokens: 4, totalTokens: 7 },
    );
    m.countUpstreamAttempt({ provider: 'mock', outcome: 'success' });
    m.setCircuitState({ provider: 'mock', model: 'm' }, 'half_open');
    m.countRateLimited({ tenant: 't', reason: 'quota' });
    m.countContentFilter({ rule: 'r', action: 'block', stage: 'input' });
    m.countPiiMasked({ entity: 'EMAIL' }, 2);
    m.countPiiMasked({ entity: 'IBAN' });
    m.countToolCalls({ model: 'default', provider: 'mock' }, 3);

    expect(await metricValue(m, 'gateway_http_requests_total', { status: '200' })).toBe(1);
    expect(await metricValue(m, 'gateway_chat_requests_total', { outcome: 'success' })).toBe(1);
    expect(await metricValue(m, 'gateway_tokens_total', { type: 'prompt' })).toBe(3);
    expect(await metricValue(m, 'gateway_tokens_total', { type: 'completion' })).toBe(4);
    expect(await metricValue(m, 'gateway_upstream_attempts_total', { provider: 'mock' })).toBe(1);
    expect(await metricValue(m, 'gateway_circuit_state', { provider: 'mock' })).toBe(1);
    expect(await metricValue(m, 'gateway_rate_limited_total', { reason: 'quota' })).toBe(1);
    expect(await metricValue(m, 'gateway_content_filter_total', { rule: 'r' })).toBe(1);
    expect(await metricValue(m, 'gateway_pii_masked_total', { entity: 'EMAIL' })).toBe(2);
    expect(await metricValue(m, 'gateway_pii_masked_total', { entity: 'IBAN' })).toBe(1);
    expect(await metricValue(m, 'gateway_tool_calls_total', { model: 'default' })).toBe(3);

    const text = await m.render();
    expect(m.contentType).toContain('text/plain');
    expect(text).toContain('gateway_chat_time_to_first_token_seconds_bucket');
    expect(text).toContain('gateway_http_request_duration_seconds_count{route="/v1/models"} 1');
  });

  it('optionally exports process metrics with the gateway prefix', async () => {
    const m = new PromMetrics({ collectProcessMetrics: true });
    expect(await m.render()).toContain('gateway_process_cpu_user_seconds_total');
  });
});

describe('logger', () => {
  it('redacts credentials at the logger level', () => {
    const lines: string[] = [];
    const destination = new Writable({
      write(chunk: Buffer, _e, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    const logger = createLogger({ destination });
    logger.info(
      {
        headers: { authorization: 'Bearer secret-1', 'x-api-key': 'secret-2' },
        provider: { apiKey: 'secret-3' },
        apiKey: 'secret-4',
      },
      'hello',
    );
    const line = lines.join('');
    expect(line).not.toMatch(/secret-\d/);
    expect(JSON.parse(line)).toMatchObject({
      level: 'info',
      service: 'genai-gateway',
      msg: 'hello',
      apiKey: '[REDACTED]',
    });
  });
});

describe('NoopTracer', () => {
  it('runs callbacks and returns their results', async () => {
    const tracer = new NoopTracer();
    const span = tracer.startSpan('x', { a: 1 });
    span.setAttributes({ b: 'c' });
    span.recordError(new Error('e'));
    span.end();
    expect(tracer.withActiveSpan(span, () => 42)).toBe(42);
    await expect(tracer.inSpan('y', {}, () => Promise.resolve('ok'))).resolves.toBe('ok');
  });
});
