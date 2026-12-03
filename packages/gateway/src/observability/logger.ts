import { pino, type DestinationStream, type Logger, type LoggerOptions } from 'pino';

export type { Logger } from 'pino';

/**
 * Redaction is a safety net: call sites never log message content or credentials, but if a
 * request, headers object or provider config ends up in a log line, these paths are censored.
 */
export const REDACT_PATHS = [
  'authorization',
  'apiKey',
  '*.authorization',
  '*.apiKey',
  'headers.authorization',
  'req.headers.authorization',
  'request.headers.authorization',
  '*.headers.authorization',
  'headers["x-api-key"]',
  '*.headers["x-api-key"]',
];

export interface LoggerSettings {
  level?: string;
  /** For tests: write to this stream instead of stdout. */
  destination?: DestinationStream;
}

export function createLogger(settings: LoggerSettings = {}): Logger {
  const options: LoggerOptions = {
    level: settings.level ?? 'info',
    base: { service: 'genai-gateway' },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    formatters: {
      level: (label) => ({ level: label }),
    },
  };
  return settings.destination ? pino(options, settings.destination) : pino(options);
}
