import type { CollectedToolCall } from './stream.js';
import type { ToolCall } from './types.js';

/** The outcome of `parseToolArguments`: never thrown, since models do write invalid JSON. */
export type ToolArgumentsResult =
  { ok: true; value: Record<string, unknown> } | { ok: false; error: string };

/**
 * Parses a tool call's arguments: a `ToolCall` from a completion, a call collected from a stream,
 * or the arguments text itself. Succeeds only for a JSON object, the shape every tool takes;
 * invalid JSON, or valid JSON of another shape, is reported, not thrown. The value is not
 * checked against the tool's schema.
 */
export function parseToolArguments(
  call: string | CollectedToolCall | Pick<ToolCall, 'function'>,
): ToolArgumentsResult {
  const text =
    typeof call === 'string' ? call : 'function' in call ? call.function.arguments : call.arguments;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, error: 'The arguments are not valid JSON.' };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, error: 'The arguments are not a JSON object.' };
  }
  return { ok: true, value: value as Record<string, unknown> };
}
