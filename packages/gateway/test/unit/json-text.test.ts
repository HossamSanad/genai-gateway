import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  JsonUnescaper,
  decodeJsonView,
  isJsonText,
  jsonStringBody,
  rewriteJsonLiterals,
} from '../../src/pipeline/index.js';

/** Strings with the characters JSON must escape, astral characters and lone surrogates. */
const awkwardString = fc
  .array(
    fc.oneof(
      fc.constantFrom('"', '\\', '/', '\n', '\r', '\t', '\b', '\f', '\u0000', '\u001f', '\u2028'),
      fc.constantFrom('é', '日本', '😀', '\ud800', '\udfff', '<', '>', 'u003c'),
      fc.string({ maxLength: 4 }),
    ),
    { maxLength: 12 },
  )
  .map((parts) => parts.join(''));

function cutsOf(text: string, cuts: readonly number[]): string[] {
  const points = [...new Set(cuts.map((c) => c % (text.length + 1)))].sort((a, b) => a - b);
  const pieces: string[] = [];
  let start = 0;
  for (const point of points) {
    pieces.push(text.slice(start, point));
    start = point;
  }
  pieces.push(text.slice(start));
  return pieces;
}

describe('rewriteJsonLiterals', () => {
  const upper = (value: string) => value.toUpperCase();

  it('rewrites keys and string values and keeps every other byte', () => {
    const text = '{ "a" : "x",\n  "list": [ "y", 1, true, null ] }';
    expect(rewriteJsonLiterals(text, upper)).toBe(
      '{ "A" : "X",\n  "LIST": [ "Y", 1, true, null ] }',
    );
  });

  it('returns the input itself when nothing changes', () => {
    const text = '{"a":"b","n":12345678901234567890}';
    expect(rewriteJsonLiterals(text, (v) => v)).toBe(text);
  });

  it('keeps integers beyond 2^53 exactly as written (parse and re-serialise would round them)', () => {
    const text = '{"order":12345678901234567890,"to":"x"}';
    expect(rewriteJsonLiterals(text, (v, kind) => (kind === 'string' && v === 'x' ? 'y' : v))).toBe(
      '{"order":12345678901234567890,"to":"y"}',
    );
  });

  it('passes numbers as written and turns a rewritten number into a string', () => {
    const seen: [string, string][] = [];
    const out = rewriteJsonLiterals('[-1.5e3, 42, "s"]', (value, kind) => {
      seen.push([value, kind]);
      return value === '42' ? '<N>' : value;
    });
    expect(seen).toEqual([
      ['-1.5e3', 'number'],
      ['42', 'number'],
      ['s', 'string'],
    ]);
    expect(out).toBe('[-1.5e3, "<N>", "s"]');
  });

  it('decodes escapes before rewriting and re-encodes the result', () => {
    expect(rewriteJsonLiterals('{"k":"a\\u0040b \\"q\\""}', (v) => v.replace('@', '(at)'))).toBe(
      '{"k":"a(at)b \\"q\\""}',
    );
  });

  it('produces valid JSON that parses to the rewritten document, for any strings', () => {
    fc.assert(
      fc.property(fc.dictionary(awkwardString, awkwardString, { maxKeys: 4 }), (object) => {
        const text = JSON.stringify(object);
        const out = rewriteJsonLiterals(text, (v) => `${v}!`);
        const expected = Object.fromEntries(
          Object.entries(object).map(([k, v]) => [`${k}!`, `${v}!`]),
        );
        expect(JSON.parse(out)).toEqual(expected);
      }),
    );
  });
});

describe('isJsonText', () => {
  it('accepts any JSON value and rejects the rest', () => {
    expect(isJsonText('{"a":1}')).toBe(true);
    expect(isJsonText('"text"')).toBe(true);
    expect(isJsonText('{"a":')).toBe(false);
    expect(isJsonText('')).toBe(false);
  });
});

describe('jsonStringBody', () => {
  it('is the escaped body of a JSON string', () => {
    expect(jsonStringBody('a"b\\c\n')).toBe('a\\"b\\\\c\\n');
    fc.assert(
      fc.property(awkwardString, (value) => {
        expect(JSON.parse(`"${jsonStringBody(value)}"`)).toBe(value);
      }),
    );
  });
});

describe('JsonUnescaper / decodeJsonView', () => {
  it('decodes escapes inside strings and leaves the structure alone', () => {
    expect(decodeJsonView('{"cmd":"rm \\u002drf \\/ \\"x\\"\\n"}')).toBe(
      '{"cmd":"rm -rf / "x"\n"}',
    );
  });

  it('leaves backslashes outside strings, and invalid escapes, as written', () => {
    expect(decodeJsonView('\\u0041 "\\x \\u12G4 \\u00"')).toBe('\\u0041 "\\x \\u12G4 \\u00"');
  });

  it('treats a quote ending an invalid \\u escape as the end of the string', () => {
    expect(decodeJsonView('"\\u1" "\\u0041"')).toBe('"\\u1" "A"');
  });

  it('flushes an unfinished escape as written', () => {
    const unescaper = new JsonUnescaper();
    expect(unescaper.push('"ab\\u00')).toBe('"ab');
    expect(unescaper.flush()).toBe('\\u00');
  });

  it('decodes a JSON string literal to its value, for any string', () => {
    fc.assert(
      fc.property(awkwardString, (value) => {
        expect(decodeJsonView(JSON.stringify(value))).toBe(`"${value}"`);
      }),
    );
  });

  it('gives the same view however the text is cut', () => {
    fc.assert(
      fc.property(
        fc.dictionary(awkwardString, awkwardString, { maxKeys: 3 }),
        fc.array(fc.nat(), { maxLength: 10 }),
        (object, cuts) => {
          const text = JSON.stringify(object);
          const unescaper = new JsonUnescaper();
          const streamed = cutsOf(text, cuts)
            .map((piece) => unescaper.push(piece))
            .join('');
          expect(streamed + unescaper.flush()).toBe(decodeJsonView(text));
        },
      ),
    );
  });
});
