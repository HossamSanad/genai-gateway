import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { TokenCounter, estimateTokens } from '../../src/providers/index.js';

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
