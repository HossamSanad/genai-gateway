import {
  ERROR_CODES,
  GatewayApiError,
  isGatewayErrorCode,
  type GatewayErrorCode,
} from './errors.js';
import { optionalInt } from './meta.js';
import { parseRetryAfter } from './retry.js';

interface Envelope {
  code: GatewayErrorCode | undefined;
  message: string;
  requestId: string | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** The gateway's `{ "error": { code, message, request_id } }`, or undefined for anything else. */
export function parseEnvelope(value: unknown): Envelope | undefined {
  if (!isRecord(value) || !isRecord(value.error)) return undefined;
  const { code, message, request_id: requestId } = value.error;
  if (typeof message !== 'string') return undefined;
  return {
    code: isGatewayErrorCode(code) ? code : undefined,
    message,
    requestId: typeof requestId === 'string' ? requestId : undefined,
  };
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export interface ErrorContext {
  status: number;
  headers: Headers;
  attempts: number;
  now: number;
  /** Removes the API key from text that came from elsewhere. */
  redact: (text: string) => string;
}

/** Builds the error for an error response, or for an error event inside a stream (`inStream`). */
export function toApiError(
  context: ErrorContext,
  envelope: Envelope | undefined,
  inStream: boolean,
): GatewayApiError {
  const { headers, attempts, redact } = context;
  const code = envelope?.code;
  const status = inStream ? (code === undefined ? 500 : ERROR_CODES[code].status) : context.status;
  const detail = envelope
    ? `${code ?? 'unknown_error'}: ${redact(envelope.message)}`
    : 'the response carried no gateway error envelope';
  const prefix = inStream ? 'The stream failed' : `HTTP ${status}`;
  return new GatewayApiError({
    status,
    code,
    message: `${prefix}: ${detail}`,
    requestId: envelope?.requestId ?? headers.get('x-request-id') ?? undefined,
    traceId: headers.get('x-trace-id') ?? undefined,
    retryAfterMs: inStream ? undefined : parseRetryAfter(headers, context.now),
    upstreamAttempts: optionalInt(headers.get('x-gateway-attempts')),
    headers,
    attempts,
    inStream,
  });
}
