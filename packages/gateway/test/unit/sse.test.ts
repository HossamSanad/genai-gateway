import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { UpstreamError } from '../../src/errors.js';
import { SseParser, type SseEvent } from '../../src/providers/index.js';

const encoder = new TextEncoder();
const options = { maxEventSize: 1024 * 1024, label: 'test' };

function parseChunks(chunks: readonly Uint8Array[], maxEventSize = options.maxEventSize) {
  const parser = new SseParser({ ...options, maxEventSize });
  const events: SseEvent[] = [];
  for (const chunk of chunks) events.push(...parser.push(chunk));
  events.push(...parser.end());
  return events;
}

const parse = (text: string) => parseChunks([encoder.encode(text)]);

/** Splits `bytes` at every given offset (taken modulo its length). */
function split(bytes: Uint8Array, cuts: readonly number[]): Uint8Array[] {
  const points = [...new Set(cuts.map((c) => (bytes.length === 0 ? 0 : c % bytes.length)))].sort(
    (a, b) => a - b,
  );
  const chunks: Uint8Array[] = [];
  let start = 0;
  for (const point of points) {
    chunks.push(bytes.subarray(start, point));
    start = point;
  }
  chunks.push(bytes.subarray(start));
  return chunks;
}

describe('SseParser', () => {
  it('parses data, event and id fields, defaulting the type to message', () => {
    expect(parse('data: hello\n\nevent: ping\ndata: {}\nid: 7\n\n')).toEqual([
      { event: 'message', data: 'hello' },
      { event: 'ping', data: '{}', id: '7' },
    ]);
  });

  it.each([
    ['LF', '\n'],
    ['CRLF', '\r\n'],
    ['CR', '\r'],
  ])('accepts %s line endings', (_name, eol) => {
    expect(parse(`data: a${eol}data: b${eol}${eol}data: c${eol}${eol}`)).toEqual([
      { event: 'message', data: 'a\nb' },
      { event: 'message', data: 'c' },
    ]);
  });

  it('joins multi-line data with newlines and skips comments and unknown fields', () => {
    expect(parse(': keep-alive\ndata: one\n:comment\nretry: 10\nfoo: bar\ndata: two\n\n')).toEqual([
      { event: 'message', data: 'one\ntwo' },
    ]);
  });

  it('strips exactly one leading space from a value and handles fields without a colon', () => {
    expect(parse('data:  two spaces\n\ndata:none\n\ndata\ndata\n\n')).toEqual([
      { event: 'message', data: ' two spaces' },
      { event: 'message', data: 'none' },
      { event: 'message', data: '\n' },
    ]);
  });

  it('does not dispatch events without data, and resets the type after each event', () => {
    expect(parse('event: lonely\n\ndata: x\n\n')).toEqual([{ event: 'message', data: 'x' }]);
  });

  it('keeps the last event id across events and ignores ids containing NUL', () => {
    expect(parse('id: 1\ndata: a\n\ndata: b\n\nid: x\0y\ndata: c\n\n')).toEqual([
      { event: 'message', data: 'a', id: '1' },
      { event: 'message', data: 'b', id: '1' },
      { event: 'message', data: 'c', id: '1' },
    ]);
  });

  it('dispatches a final event that is not followed by a blank line', () => {
    expect(parse('data: a\n\ndata: last')).toEqual([
      { event: 'message', data: 'a' },
      { event: 'message', data: 'last' },
    ]);
    expect(parse('data: last\r')).toEqual([{ event: 'message', data: 'last' }]);
  });

  it('strips a UTF-8 byte-order mark at the start of the stream', () => {
    expect(parse('﻿data: x\n\n')).toEqual([{ event: 'message', data: 'x' }]);
  });

  it('treats a CRLF split across chunks as one line break', () => {
    const bytes = encoder.encode('data: a\r\ndata: b\r\n\r\n');
    const atCr = bytes.indexOf(0x0d) + 1;
    const chunks = [bytes.subarray(0, atCr), bytes.subarray(atCr)];
    expect(parseChunks(chunks)).toEqual([{ event: 'message', data: 'a\nb' }]);
    // An empty chunk between the halves must not lose the pending CR.
    expect(parseChunks([chunks[0] ?? bytes, new Uint8Array(), chunks[1] ?? bytes])).toEqual([
      { event: 'message', data: 'a\nb' },
    ]);
  });

  it('decodes a multi-byte character split across chunks', () => {
    const bytes = encoder.encode('data: 😀€\n\n');
    const chunks = [...bytes].map((byte) => Uint8Array.of(byte));
    expect(parseChunks(chunks)).toEqual([{ event: 'message', data: '😀€' }]);
  });

  describe('size cap', () => {
    it('rejects one event whose data exceeds the cap', () => {
      const big = `data: ${'x'.repeat(60)}\ndata: ${'y'.repeat(60)}\n\n`;
      expect(() => parseChunks([encoder.encode(big)], 100)).toThrow(UpstreamError);
      try {
        parseChunks([encoder.encode(big)], 100);
      } catch (error) {
        expect((error as UpstreamError).kind).toBe('server');
        expect((error as UpstreamError).message).toBe('test: SSE event exceeds 100 characters');
      }
    });

    it('rejects an unterminated line that grows past the cap across chunks', () => {
      const parser = new SseParser({ ...options, maxEventSize: 100 });
      const chunk = encoder.encode('x'.repeat(40));
      parser.push(chunk);
      parser.push(chunk);
      expect(() => parser.push(chunk)).toThrow(/exceeds 100/);
    });

    it('bounds each event separately, not the whole stream', () => {
      const stream = `data: ${'x'.repeat(80)}\n\n`.repeat(50);
      expect(parseChunks([encoder.encode(stream)], 100)).toHaveLength(50);
    });

    it('does not count comments towards the cap', () => {
      const stream = `${`: ${'k'.repeat(80)}\n`.repeat(50)}data: ok\n\n`;
      expect(parseChunks([encoder.encode(stream)], 100)).toEqual([
        { event: 'message', data: 'ok' },
      ]);
    });
  });
});

describe('SseParser properties', () => {
  const text = fc
    .string({ unit: 'binary', maxLength: 12 })
    .filter((s) => !/[\r\n]/.test(s) && !/\p{Cs}/u.test(s));
  const eol = fc.constantFrom('\n', '\r\n', '\r');

  interface Spec {
    type: string | null;
    id: string | null;
    data: string[];
    comments: string[];
  }
  const eventSpec: fc.Arbitrary<Spec> = fc.record({
    type: fc.option(text.filter((s) => s.length > 0)),
    id: fc.option(text.filter((s) => !s.includes('\0'))),
    data: fc.array(text, { minLength: 1, maxLength: 4 }),
    comments: fc.array(text, { maxLength: 2 }),
  });

  /** Renders the events with a random line ending per line; returns the text and the expected events. */
  const stream = fc
    .tuple(
      fc.array(eventSpec, { minLength: 1, maxLength: 6 }),
      fc.infiniteStream(eol),
      fc.boolean(),
      fc.infiniteStream(fc.boolean()),
    )
    .map(([specs, eols, trailingBlank, spaces]) => {
      const nextEol = (): string => eols.next().value as string;
      let out = '';
      let lastId: string | undefined;
      const expected: SseEvent[] = [];
      specs.forEach((spec, index) => {
        for (const comment of spec.comments) out += `:${comment}${nextEol()}`;
        if (spec.type !== null) out += `event: ${spec.type}${nextEol()}`;
        if (spec.id !== null) {
          out += `id: ${spec.id}${nextEol()}`;
          lastId = spec.id;
        }
        for (const line of spec.data) {
          // `data:value` and `data: value` are equivalent unless the value itself starts with a space.
          const space = line.startsWith(' ') || (spaces.next().value as boolean) ? ' ' : '';
          out += `data:${space}${line}${nextEol()}`;
        }
        const last = index === specs.length - 1;
        if (!last || trailingBlank) {
          // A blank line written as `\n` right after a `\r` would merge into one CRLF.
          const blank = nextEol();
          out += out.endsWith('\r') && blank === '\n' ? '\r' : blank;
        }
        expected.push({
          event: spec.type ?? 'message',
          data: spec.data.join('\n'),
          ...(lastId === undefined ? {} : { id: lastId }),
        });
      });
      return { text: out, expected };
    });

  it('yields the specified events for any rendering', () => {
    fc.assert(
      fc.property(stream, ({ text: rendered, expected }) => {
        expect(parse(rendered)).toEqual(expected);
      }),
      { numRuns: 500 },
    );
  });

  it('yields the same events however the bytes are chunked', () => {
    fc.assert(
      fc.property(stream, fc.array(fc.nat(), { maxLength: 30 }), ({ text: rendered }, cuts) => {
        const bytes = encoder.encode(rendered);
        expect(parseChunks(split(bytes, cuts))).toEqual(parse(rendered));
      }),
      { numRuns: 1000 },
    );
  });

  it('yields the same events when fed one byte at a time', () => {
    fc.assert(
      fc.property(stream, ({ text: rendered, expected }) => {
        const bytes = encoder.encode(rendered);
        expect(parseChunks([...bytes].map((b) => Uint8Array.of(b)))).toEqual(expected);
      }),
      { numRuns: 200 },
    );
  });
});
