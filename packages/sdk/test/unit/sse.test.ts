import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { GatewayProtocolError } from '../../src/index.js';
import { SseParser, type SseEvent } from '../../src/sse.js';

const encoder = new TextEncoder();

function parseAll(chunks: readonly Uint8Array[], parser = new SseParser()): SseEvent[] {
  return [...chunks.flatMap((c) => parser.push(c)), ...parser.end()];
}

function parseText(text: string): SseEvent[] {
  return parseAll([encoder.encode(text)]);
}

function event(data: string, extra: Partial<SseEvent> = {}): SseEvent {
  return { event: 'message', data, id: undefined, ...extra };
}

describe('SseParser', () => {
  it('parses data events separated by blank lines', () => {
    expect(parseText('data: a\n\ndata: b\n\n')).toEqual([event('a'), event('b')]);
  });

  it('accepts \\n, \\r\\n and \\r line endings', () => {
    expect(parseText('data: a\r\n\r\ndata: b\r\rdata: c\n\n')).toEqual([
      event('a'),
      event('b'),
      event('c'),
    ]);
  });

  it('joins multi-line data and strips exactly one leading space', () => {
    expect(parseText('data:  one\ndata:two\ndata\n\n')).toEqual([event(' one\ntwo\n')]);
  });

  it('reads event and id fields and ignores comments, retry and unknown fields', () => {
    expect(
      parseText(': keep-alive\nevent: ping\nid: 7\nretry: 10\nfoo: bar\ndata: x\n\ndata: y\n\n'),
    ).toEqual([event('x', { event: 'ping', id: '7' }), event('y', { id: '7' })]);
  });

  it('ignores an id containing NUL and events without data', () => {
    expect(parseText('id: 1\n\nid: a\0b\nevent: e\n\ndata: z\n\n')).toEqual([
      event('z', { id: '1' }),
    ]);
  });

  it('dispatches a final event without a trailing blank line at the end of input', () => {
    expect(parseText('data: a\n\ndata: [DONE]')).toEqual([event('a'), event('[DONE]')]);
    expect(parseText('data: last\r')).toEqual([event('last')]);
  });

  it('waits for the byte after a trailing \\r before ending the line', () => {
    const parser = new SseParser();
    expect(parser.push(encoder.encode('data: a\r'))).toEqual([]);
    expect(parser.push(encoder.encode('\n'))).toEqual([]);
    expect(parser.push(encoder.encode('\r\n'))).toEqual([event('a')]);
  });

  it('decodes UTF-8 sequences split across chunks', () => {
    const bytes = encoder.encode('data: grüße 🚀\n\n');
    const chunks = [...bytes].map((b) => Uint8Array.of(b));
    expect(parseAll(chunks)).toEqual([event('grüße 🚀')]);
  });

  it('fails when one event grows past the limit instead of buffering forever', () => {
    const parser = new SseParser(16);
    expect(parser.push(encoder.encode('data: 0123456\n'))).toEqual([]);
    expect(() => parser.push(encoder.encode('data: 789abcdef\n'))).toThrow(GatewayProtocolError);
    expect(() => new SseParser(8).push(encoder.encode('data: no line end yet'))).toThrow(
      GatewayProtocolError,
    );
  });
});

/** Field values the gateway might send: any text without line breaks, including non-ASCII. */
const lineText = fc.string({ unit: 'grapheme', maxLength: 20 }).filter((s) => !/[\r\n]/.test(s));

const arbitraryEvent = fc.record({
  event: fc.option(
    lineText.filter((s) => s.length > 0),
    { nil: undefined },
  ),
  dataLines: fc.array(lineText, { minLength: 1, maxLength: 3 }),
  comment: fc.option(lineText, { nil: undefined }),
});

const lineEnding = fc.constantFrom('\n', '\r\n', '\r');

/** Splits `bytes` at the given cut points (any byte offsets). */
function split(bytes: Uint8Array, cuts: number[]): Uint8Array[] {
  const points = [...new Set(cuts.map((c) => c % (bytes.length + 1)))].sort((a, b) => a - b);
  const chunks: Uint8Array[] = [];
  let start = 0;
  for (const point of [...points, bytes.length]) {
    chunks.push(bytes.slice(start, point));
    start = point;
  }
  return chunks;
}

describe('SseParser properties', () => {
  it('yields the same events however the byte stream is chunked', () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(arbitraryEvent, lineEnding), { minLength: 1, maxLength: 6 }),
        fc.array(fc.nat(), { maxLength: 40 }),
        (events, cuts) => {
          const text = events
            .map(([e, eol]) => {
              const lines = [
                ...(e.comment === undefined ? [] : [`:${e.comment}`]),
                ...(e.event === undefined ? [] : [`event: ${e.event}`]),
                ...e.dataLines.map((line) => `data: ${line}`),
              ];
              return lines.map((line) => line + eol).join('') + eol;
            })
            .join('');
          const bytes = encoder.encode(text);
          const expected = events.map(([e]) =>
            event(e.dataLines.join('\n'), { event: e.event ?? 'message' }),
          );
          expect(parseAll([bytes])).toEqual(expected);
          expect(parseAll(split(bytes, cuts))).toEqual(expected);
        },
      ),
      { numRuns: 500 },
    );
  });
});
