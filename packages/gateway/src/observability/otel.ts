import {
  ROOT_CONTEXT,
  SpanKind as OtelSpanKind,
  SpanStatusCode,
  defaultTextMapGetter,
  defaultTextMapSetter,
  trace,
  type Attributes,
  type Span as OtelSpan,
  type Tracer as OtelApiTracer,
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  AlwaysOnSampler,
  BatchSpanProcessor,
  ParentBasedSampler,
  TracerProvider,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace';
import type { BuildInfo } from './metrics.js';
import {
  errorType,
  type Span,
  type SpanAttributes,
  type SpanKind,
  type StartSpanOptions,
  type Tracer,
} from './tracing.js';

const KINDS: Record<SpanKind, OtelSpanKind> = {
  internal: OtelSpanKind.INTERNAL,
  server: OtelSpanKind.SERVER,
  client: OtelSpanKind.CLIENT,
};

function toOtelAttributes(attributes: SpanAttributes): Attributes {
  const result: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== undefined) result[key] = typeof value === 'object' ? [...value] : value;
  }
  return result;
}

class OtelSpanAdapter implements Span {
  constructor(readonly inner: OtelSpan) {}

  get traceId(): string {
    return this.inner.spanContext().traceId;
  }

  setAttributes(attributes: SpanAttributes): void {
    this.inner.setAttributes(toOtelAttributes(attributes));
  }

  recordError(error: unknown): void {
    const code = errorType(error);
    this.inner.setAttribute('error.type', code);
    this.inner.setStatus({ code: SpanStatusCode.ERROR, message: code });
  }

  end(): void {
    this.inner.end();
  }
}

export interface OtelTracerOptions {
  serviceName: string;
  buildInfo: BuildInfo;
  /** Where finished spans go: a batch processor with the OTLP exporter in production. */
  spanProcessor: SpanProcessor;
  /**
   * Continue an incoming `traceparent` (`tracing.trustIncomingContext`). When false (the
   * default), a request's root span starts a new trace and links to the caller's span.
   */
  trustIncomingContext?: boolean;
}

/**
 * OpenTelemetry-backed `Tracer`. It keeps its own context manager and propagator instead of
 * registering OpenTelemetry globals, so several instances (e.g. one per test) cannot interfere.
 */
export class OtelTracer implements Tracer {
  private readonly provider: TracerProvider;
  private readonly tracer: OtelApiTracer;
  private readonly contextManager = new AsyncLocalStorageContextManager();
  private readonly propagator = new W3CTraceContextPropagator();
  private readonly trustIncomingContext: boolean;

  constructor(options: OtelTracerOptions) {
    this.trustIncomingContext = options.trustIncomingContext ?? false;
    this.provider = new TracerProvider({
      resource: resourceFromAttributes({
        'service.name': options.serviceName,
        'service.version': options.buildInfo.version,
        ...(options.buildInfo.revision === 'unknown'
          ? {}
          : { 'vcs.ref.head.revision': options.buildInfo.revision }),
      }),
      spanProcessors: [options.spanProcessor],
      // Every request the gateway serves is recorded. The default parent-based sampler would
      // obey the caller's `sampled` flag, letting any client keep its requests out of traces.
      sampler: new ParentBasedSampler({
        root: new AlwaysOnSampler(),
        remoteParentNotSampled: new AlwaysOnSampler(),
      }),
    });
    this.tracer = this.provider.getTracer('genai-gateway', options.buildInfo.version);
    this.contextManager.enable();
  }

  startSpan(name: string, attributes: SpanAttributes = {}, options: StartSpanOptions = {}): Span {
    const kind = KINDS[options.kind ?? 'internal'];
    if (!options.incoming) {
      const span = this.tracer.startSpan(
        name,
        { kind, attributes: toOtelAttributes(attributes) },
        this.contextManager.active(),
      );
      return new OtelSpanAdapter(span);
    }
    // Only a valid traceparent yields a span context; anything else starts a new trace.
    const incoming = this.propagator.extract(ROOT_CONTEXT, options.incoming, defaultTextMapGetter);
    const remote = trace.getSpanContext(incoming);
    if (this.trustIncomingContext || remote === undefined) {
      const span = this.tracer.startSpan(
        name,
        { kind, attributes: toOtelAttributes(attributes) },
        this.trustIncomingContext ? incoming : ROOT_CONTEXT,
      );
      return new OtelSpanAdapter(span);
    }
    // Untrusted: a new trace, linked to the caller's span so the two can still be correlated.
    const span = this.tracer.startSpan(
      name,
      {
        kind,
        attributes: toOtelAttributes({
          ...attributes,
          'gateway.incoming_trace_id': remote.traceId,
        }),
        links: [{ context: remote }],
      },
      ROOT_CONTEXT,
    );
    return new OtelSpanAdapter(span);
  }

  withActiveSpan<T>(span: Span, fn: () => T): T {
    if (!(span instanceof OtelSpanAdapter)) return fn();
    return this.contextManager.with(trace.setSpan(this.contextManager.active(), span.inner), fn);
  }

  async inSpan<T>(
    name: string,
    attributes: SpanAttributes,
    fn: (span: Span) => Promise<T>,
    options: { kind?: SpanKind } = {},
  ): Promise<T> {
    const span = this.startSpan(name, attributes, options);
    try {
      return await this.withActiveSpan(span, () => fn(span));
    } catch (error) {
      span.recordError(error);
      throw error;
    } finally {
      span.end();
    }
  }

  inject(headers: Record<string, string>): void {
    const active = this.contextManager.active();
    if (trace.getSpan(active) === undefined) return;
    const carrier: Record<string, string> = {};
    this.propagator.inject(active, carrier, defaultTextMapSetter);
    // Only traceparent: a continued trace carries the caller's tracestate, which is the caller's
    // data and is not passed on to providers (nor is baggage, which is never extracted).
    if (carrier.traceparent !== undefined) headers.traceparent = carrier.traceparent;
  }

  /** Exports every buffered span, then stops. Called during graceful shutdown. */
  async shutdown(): Promise<void> {
    await this.provider.shutdown();
    this.contextManager.disable();
  }
}

/**
 * The production tracer: OTLP/HTTP exporter behind a batch span processor. The endpoint follows
 * the OpenTelemetry environment conventions (`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` as-is, else
 * `OTEL_EXPORTER_OTLP_ENDPOINT` + `/v1/traces`).
 */
export function createOtlpTracer(
  env: Readonly<Record<string, string | undefined>>,
  buildInfo: BuildInfo,
  options: { trustIncomingContext?: boolean } = {},
): OtelTracer {
  const base = env.OTEL_EXPORTER_OTLP_ENDPOINT ?? '';
  const url = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ?? `${base.replace(/\/+$/, '')}/v1/traces`;
  return new OtelTracer({
    serviceName: env.OTEL_SERVICE_NAME ?? 'genai-gateway',
    buildInfo,
    spanProcessor: new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url }) }),
    trustIncomingContext: options.trustIncomingContext ?? false,
  });
}
