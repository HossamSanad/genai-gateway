import { describe, expect, it } from 'vitest';
import { parseToolArguments } from '../../src/index.js';

describe('parseToolArguments', () => {
  it('parses a JSON object from a call, a collected call or plain text', () => {
    const args = '{"city":"Berlin","days":2}';
    const value = { city: 'Berlin', days: 2 };
    expect(parseToolArguments(args)).toEqual({ ok: true, value });
    expect(parseToolArguments({ id: 'c', name: 'f', arguments: args })).toEqual({
      ok: true,
      value,
    });
    expect(parseToolArguments({ function: { name: 'f', arguments: args } })).toEqual({
      ok: true,
      value,
    });
  });

  it('reports invalid JSON and other shapes instead of throwing', () => {
    expect(parseToolArguments('{"city": "Ber')).toEqual({
      ok: false,
      error: 'The arguments are not valid JSON.',
    });
    for (const text of ['[1]', '"x"', '3', 'null']) {
      expect(parseToolArguments(text)).toEqual({
        ok: false,
        error: 'The arguments are not a JSON object.',
      });
    }
  });
});
