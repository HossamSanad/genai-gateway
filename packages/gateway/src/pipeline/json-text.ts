/**
 * Lexical helpers for JSON text that the pipeline must inspect or rewrite without changing
 * anything else: tool-call arguments and tool results. Parsing and re-serialising would reformat
 * the text and silently round integers beyond 2^53 (an order number in arguments), so rewriting
 * works token by token and leaves every untouched byte as it was.
 */

const NUMBER = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

export function isJsonText(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Index just past the string literal that starts with the `"` at `start`. */
function stringEnd(text: string, start: number): number {
  let i = start + 1;
  while (i < text.length) {
    const char = text[i];
    if (char === '\\') i += 2;
    else if (char === '"') return i + 1;
    else i += 1;
  }
  return text.length;
}

/**
 * Applies `rewrite` to every string literal (keys included, decoded) and every number literal
 * (as written) of the valid JSON document `text`. A literal whose rewrite differs is replaced by
 * the JSON string of the result, so a rewritten number becomes a string; everything else is
 * kept byte for byte. Returns `text` itself when nothing changed. `text` must be valid JSON.
 */
export function rewriteJsonLiterals(
  text: string,
  rewrite: (value: string, kind: 'string' | 'number') => string,
): string {
  let out = '';
  let copied = 0;
  let i = 0;
  while (i < text.length) {
    const char = text.charCodeAt(i);
    let end = i + 1;
    let value: string | undefined;
    let kind: 'string' | 'number' = 'string';
    if (char === 0x22 /* " */) {
      end = stringEnd(text, i);
      value = JSON.parse(text.slice(i, end)) as string;
    } else if (char === 0x2d /* - */ || (char >= 0x30 && char <= 0x39)) {
      NUMBER.lastIndex = i;
      const number = NUMBER.exec(text);
      if (number) {
        end = i + number[0].length;
        value = number[0];
        kind = 'number';
      }
    }
    if (value !== undefined) {
      const rewritten = rewrite(value, kind);
      if (rewritten !== value) {
        out += text.slice(copied, i) + JSON.stringify(rewritten);
        copied = end;
      }
    }
    i = end;
  }
  return copied === 0 ? text : out + text.slice(copied);
}

/** The body of a JSON string literal for `value`: what goes between the quotes. */
export function jsonStringBody(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
};
const HEX_DIGIT = /^[0-9a-fA-F]$/;

/**
 * Streaming "decoded view" of JSON text: inside string literals, escape sequences are replaced
 * by the characters they denote (`\u0041` → `A`, `\"` → `"`); everything else, including the
 * quotes and the text outside strings, passes through unchanged. It is lexical, so it also works
 * on a prefix of a document or on text that is not valid JSON (an invalid escape passes through
 * as written). The content filter evaluates this view, because escapes would otherwise hide a
 * match from a rule. At most one unfinished escape (5 characters) is held between pushes.
 */
export class JsonUnescaper {
  private inString = false;
  private escape = '';

  push(fragment: string): string {
    let out = '';
    for (const char of fragment) {
      if (this.escape === '\\') {
        // The character after a backslash is part of the escape, a quote included.
        this.escape = '';
        if (char === 'u') this.escape = '\\u';
        else out += SIMPLE_ESCAPES[char] ?? `\\${char}`;
        continue;
      }
      if (this.escape.length > 0) {
        if (HEX_DIGIT.test(char)) {
          this.escape += char;
          if (this.escape.length === 6) {
            out += String.fromCharCode(Number.parseInt(this.escape.slice(2), 16));
            this.escape = '';
          }
          continue;
        }
        // An invalid `\u` escape passes through as written; `char` is processed normally.
        out += this.escape;
        this.escape = '';
      }
      if (this.inString && char === '\\') {
        this.escape = char;
        continue;
      }
      if (char === '"') this.inString = !this.inString;
      out += char;
    }
    return out;
  }

  /** Returns an unfinished escape as written, e.g. at the end of the text. */
  flush(): string {
    const rest = this.escape;
    this.escape = '';
    return rest;
  }
}

/** `JsonUnescaper` over a whole text. */
export function decodeJsonView(text: string): string {
  const unescaper = new JsonUnescaper();
  return unescaper.push(text) + unescaper.flush();
}
