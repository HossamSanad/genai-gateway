export type SpanAttributeValue = string | number | boolean | readonly string[];
export type SpanAttributes = Record<string, SpanAttributeValue | undefined>;

export interface Span {
  setAttributes(attributes: SpanAttributes): void;
  /**
   * Marks the span as failed and records the error's stable code (`error.type`). The error's
   * message and stack are not recorded: they may quote upstream responses.
   */
  recordError(error: unknown): void;
  end(): void;
  /** W3C trace id (32 hex characters) when tracing is enabled. */
  readonly traceId?: string;
}

export type SpanKind = 'internal' | 'server' | 'client';

/** Incoming request headers, as Node exposes them. */
export type HeaderCarrier = Readonly<Record<string, string | string[] | undefined>>;

export interface StartSpanOptions {
  kind?: SpanKind;
  /**
   * Starts a root span for an incoming request. With `tracing.trustIncomingContext` it continues
   * the trace in the request's W3C `traceparent` header if there is a valid one; otherwise it
   * starts a new trace, linked to the caller's span when there is one.
   */
  incoming?: HeaderCarrier;
}

/**
 * A thin tracing facade so the request lifecycle can create spans without depending on the
 * OpenTelemetry SDK. Attribute names follow the `gen_ai.*` semantic conventions; prompt and
 * completion content is never attached.
 */
export interface Tracer {
  /** Starts a span as a child of the currently active span, without activating it. */
  startSpan(name: string, attributes?: SpanAttributes, options?: StartSpanOptions): Span;
  /** Runs `fn` with `span` as the active span, so spans started inside become its children. */
  withActiveSpan<T>(span: Span, fn: () => T): T;
  /**
   * Starts a child span, makes it active for `fn`, records a thrown error and ends the span when
   * `fn` settles. Use `kind: 'client'` for a span that wraps a call to another service.
   */
  inSpan<T>(
    name: string,
    attributes: SpanAttributes,
    fn: (span: Span) => Promise<T>,
    options?: { kind?: SpanKind },
  ): Promise<T>;
  /**
   * Writes the active span's W3C `traceparent` into `headers`, for propagation to an upstream
   * call. Never `tracestate`: that belongs to the caller. Writes nothing when tracing is off.
   */
  inject(headers: Record<string, string>): void;
}

/** The stable code recorded for an error: a GatewayError code, an UpstreamError kind, or a name. */
export function errorType(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const { code, kind, name } = error as { code?: unknown; kind?: unknown; name?: unknown };
    if (typeof code === 'string' && /^[a-z_]+$/.test(code)) return code;
    if (typeof kind === 'string') return kind;
    if (typeof name === 'string' && name.length > 0) return name;
  }
  return 'unknown';
}

const noopSpan: Span = {
  setAttributes: () => undefined,
  recordError: () => undefined,
  end: () => undefined,
};

export class NoopTracer implements Tracer {
  startSpan(_name: string, _attributes?: SpanAttributes, _options?: StartSpanOptions): Span {
    return noopSpan;
  }

  withActiveSpan<T>(_span: Span, fn: () => T): T {
    return fn();
  }

  async inSpan<T>(
    _name: string,
    _attributes: SpanAttributes,
    fn: (span: Span) => Promise<T>,
    _options?: { kind?: SpanKind },
  ): Promise<T> {
    return fn(noopSpan);
  }

  inject(_headers: Record<string, string>): void {
    // Tracing is off: nothing to propagate.
  }
}

/**
 * Wraps `fetch` so every upstream request carries the active span's `traceparent`. Provider
 * adapters call the injected `fetch` inside the router's per-attempt span, so the upstream sees
 * that attempt as its parent without the adapters knowing about tracing.
 */
export function withTracePropagation(
  fetchImpl: typeof globalThis.fetch,
  tracer: Tracer,
): typeof globalThis.fetch {
  return (input, init) => {
    const trace: Record<string, string> = {};
    tracer.inject(trace);
    if (Object.keys(trace).length === 0) return fetchImpl(input, init);
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    for (const [name, value] of Object.entries(trace)) headers.set(name, value);
    return fetchImpl(input, { ...init, headers });
  };
}
