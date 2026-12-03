export type SpanAttributeValue = string | number | boolean;
export type SpanAttributes = Record<string, SpanAttributeValue | undefined>;

export interface Span {
  setAttributes(attributes: SpanAttributes): void;
  /** Records the error on the span and marks the span as failed. */
  recordError(error: unknown): void;
  end(): void;
}

/**
 * A thin tracing facade so the request lifecycle can create spans without depending on the
 * OpenTelemetry SDK. Attribute names follow the `gen_ai.*` semantic conventions; prompt and
 * completion content is never attached.
 */
export interface Tracer {
  /** Starts a span as a child of the currently active span, without activating it. */
  startSpan(name: string, attributes?: SpanAttributes): Span;
  /** Runs `fn` with `span` as the active span, so spans started inside become its children. */
  withActiveSpan<T>(span: Span, fn: () => T): T;
  /**
   * Starts a child span, makes it active for `fn`, records a thrown error and ends the span when
   * `fn` settles.
   */
  inSpan<T>(name: string, attributes: SpanAttributes, fn: (span: Span) => Promise<T>): Promise<T>;
}

const noopSpan: Span = {
  setAttributes: () => undefined,
  recordError: () => undefined,
  end: () => undefined,
};

// HANDOFF(observability): add an OpenTelemetry-backed Tracer (OTLP/HTTP exporter, enabled when
// OTEL_EXPORTER_OTLP_ENDPOINT is set) and select it in container.ts. Call sites already exist:
// root span per request (routes/hooks.ts), per pipeline module (pipeline/pipeline.ts) and per
// upstream attempt (routing/router.ts).
export class NoopTracer implements Tracer {
  startSpan(_name: string, _attributes?: SpanAttributes): Span {
    return noopSpan;
  }

  withActiveSpan<T>(_span: Span, fn: () => T): T {
    return fn();
  }

  async inSpan<T>(
    _name: string,
    _attributes: SpanAttributes,
    fn: (span: Span) => Promise<T>,
  ): Promise<T> {
    return fn(noopSpan);
  }
}
