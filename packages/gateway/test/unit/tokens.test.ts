import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  CompletionCounter,
  TokenCounter,
  estimateCompletionTokens,
  estimatePromptTokens,
  estimateTokens,
  estimateToolTokens,
} from '../../src/providers/index.js';

/** Splits `text` at every given offset (taken modulo its length), keeping empty pieces. */
function split(text: string, cuts: readonly number[]): string[] {
  const points = cuts
    .map((c) => (text.length === 0 ? 0 : c % (text.length + 1)))
    .sort((a, b) => a - b);
  const pieces: string[] = [];
  let start = 0;
  for (const point of points) {
    pieces.push(text.slice(start, point));
    start = point;
  }
  pieces.push(text.slice(start));
  return pieces;
}

function counted(pieces: readonly string[]): number {
  const counter = new TokenCounter();
  for (const piece of pieces) counter.add(piece);
  return counter.tokens;
}

// Text drawn from the characters the estimator distinguishes: alphanumerics, whitespace,
// punctuation, non-ASCII letters and astral characters (surrogate pairs that a cut can split).
const textArb = fc
  .array(
    fc.oneof(
      fc.constantFrom('a', 'Z', '7', 'word', 'x9'),
      fc.constantFrom(' ', '\n', '\t', ' ', ' '),
      fc.constantFrom('.', ',', '!', '-', '<', '_'),
      fc.constantFrom('é', 'ß', '日本', '😀', '𝔸'),
      fc.string({ unit: 'binary', maxLength: 4 }),
    ),
    { maxLength: 60 },
  )
  .map((parts) => parts.join(''));

describe('TokenCounter', () => {
  it('counts an alphanumeric run split across pieces once', () => {
    expect(counted(['hel', 'lo'])).toBe(1);
    expect(counted(['hel', '', 'lo'])).toBe(1);
    expect(counted(['a', 'b', 'c'])).toBe(1);
    expect(counted(['hel', ' lo'])).toBe(2);
    expect(counted(['hel', ',lo'])).toBe(3);
    expect(counted(['Hello there', ', world!'])).toBe(estimateTokens('Hello there, world!'));
  });

  it('starts at zero and ignores empty pieces', () => {
    expect(new TokenCounter().tokens).toBe(0);
    expect(counted(['', '', ''])).toBe(0);
  });

  it('gives the same count as estimateTokens on the concatenation, however the text is cut', () => {
    fc.assert(
      fc.property(textArb, fc.array(fc.nat(), { maxLength: 12 }), (text, cuts) => {
        expect(counted(split(text, cuts))).toBe(estimateTokens(text));
      }),
      { numRuns: 2_000 },
    );
  });

  it('counts a stream piece by piece the same as the whole text (character-sized pieces)', () => {
    fc.assert(
      fc.property(textArb, (text) => {
        expect(counted([...text.split('')])).toBe(estimateTokens(text));
      }),
    );
  });

  it('keeps no text: memory does not depend on how much was counted', () => {
    const counter = new TokenCounter();
    const piece = 'lorem ipsum '.repeat(1_000);
    for (let i = 0; i < 100; i += 1) counter.add(piece);
    expect(counter.tokens).toBe(200_000);
    // A count and a flag; nothing else is held.
    expect(Object.values(counter)).toEqual([200_000, false]);
  });
});

describe('estimates with tools', () => {
  const call = { id: 'call_1', name: 'get_weather', arguments: '{"city":"Berlin"}' };

  it('counts tool definitions, earlier calls and tool results as prompt', () => {
    const plain = estimatePromptTokens([{ role: 'user', content: 'Hi' }]);
    const tool = { name: 'get_weather', description: 'Weather', parameters: { type: 'object' } };
    expect(estimateToolTokens([tool])).toBe(
      1 +
        estimateTokens('get_weather') +
        estimateTokens('Weather') +
        estimateTokens('{"type":"object"}'),
    );
    expect(estimateToolTokens(undefined)).toBe(0);
    expect(estimateToolTokens([{ name: 'x' }])).toBe(2);
    expect(estimatePromptTokens([{ role: 'user', content: 'Hi' }], [tool])).toBe(
      plain + estimateToolTokens([tool]),
    );
    expect(
      estimatePromptTokens([
        { role: 'assistant', content: '', toolCalls: [call] },
        { role: 'tool', toolCallId: 'call_1', content: '{"temp":21}' },
      ]),
    ).toBe(
      1 +
        estimateTokens('call_1') +
        estimateTokens('get_weather') +
        estimateTokens(call.arguments) +
        1 +
        estimateTokens('call_1') +
        estimateTokens('{"temp":21}'),
    );
  });

  it('counts tool call names and arguments as completion, not their ids', () => {
    expect(estimateCompletionTokens({ content: 'Sure.', toolCalls: [call] })).toBe(
      estimateTokens('Sure.') + estimateTokens('get_weather') + estimateTokens(call.arguments),
    );
    expect(estimateCompletionTokens({ content: 'Sure.' })).toBe(estimateTokens('Sure.'));
  });
});

/** Text and tool calls, each split at random cuts, interleaved in a random order. */
const streamArb = fc
  .record({
    text: textArb,
    calls: fc.array(
      fc.record({ name: fc.constantFrom('f', 'lookup_order', 'x9'), args: textArb }),
      { maxLength: 4 },
    ),
    cuts: fc.array(fc.array(fc.nat(), { maxLength: 8 }), { minLength: 5, maxLength: 5 }),
    picks: fc.array(fc.nat(), { maxLength: 80 }),
  })
  .map(({ text, calls, cuts, picks }) => {
    const channels = [
      split(text, cuts[0] ?? []),
      ...calls.map((c, i) => split(c.args, cuts[i + 1] ?? [])),
    ];
    const order: { channel: number; piece: string; first: boolean }[] = [];
    const next = channels.map(() => 0);
    let p = 0;
    for (;;) {
      const open = channels.flatMap((pieces, channel) =>
        (next[channel] ?? 0) < pieces.length ? [channel] : [],
      );
      if (open.length === 0) break;
      const channel = open[(picks[p++] ?? 0) % open.length] ?? 0;
      const index = next[channel] ?? 0;
      next[channel] = index + 1;
      order.push({ channel, piece: channels[channel]?.[index] ?? '', first: index === 0 });
    }
    return { text, calls, order };
  });

describe('CompletionCounter', () => {
  it('equals estimateCompletionTokens of the assembled response, however it is cut and interleaved', () => {
    fc.assert(
      fc.property(streamArb, ({ text, calls, order }) => {
        const counter = new CompletionCounter();
        for (const { channel, piece, first } of order) {
          if (channel === 0) {
            counter.addText(piece);
            continue;
          }
          const name = calls[channel - 1]?.name ?? '';
          counter.addToolCall({
            index: channel - 1,
            ...(first ? { name } : {}),
            argumentsDelta: piece,
          });
        }
        const toolCalls = calls.map((c, i) => ({ id: `c${i}`, name: c.name, arguments: c.args }));
        expect(counter.tokens).toBe(estimateCompletionTokens({ content: text, toolCalls }));
        expect(counter.toolCalls).toBe(calls.length);
      }),
      { numRuns: 1_000 },
    );
  });

  it('keeps a run split between text and arguments, or between calls, as separate tokens', () => {
    const counter = new CompletionCounter();
    counter.addText('abc');
    counter.addToolCall({ index: 0, name: 'f', argumentsDelta: 'def' });
    counter.addToolCall({ index: 1, name: 'g', argumentsDelta: 'ghi' });
    counter.addToolCall({ index: 0, argumentsDelta: 'jkl' });
    // abc | f | defjkl (one run, split by call 1's fragment) | g | ghi
    expect(counter.tokens).toBe(5);
  });
});
