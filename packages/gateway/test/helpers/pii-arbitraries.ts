import fc from 'fast-check';

/** One of the characters of `s`. */
export const charOf = (s: string) => fc.constantFrom(...Array.from(s));

const digit = charOf('0123456789');
const digits = (n: number) =>
  fc.array(digit, { minLength: n, maxLength: n }).map((d) => d.join(''));
const lower = charOf('abcdefghijklmnopqrstuvwxyz');
const word = (min: number, max: number) =>
  fc.array(lower, { minLength: min, maxLength: max }).map((c) => c.join(''));

export const emailArb = fc
  .tuple(
    word(1, 8),
    fc.constantFrom('', '.', '_', '+', '-'),
    word(0, 6),
    word(1, 10),
    fc.constantFrom('com', 'de', 'org', 'co.uk', 'io'),
  )
  .map(([a, sep, b, domain, tld]) => `${a}${b ? sep + b : ''}@${domain}.${tld}`);

function luhnCheckDigit(payload: string): string {
  let sum = 0;
  for (let i = 0; i < payload.length; i += 1) {
    let d = Number(payload[payload.length - 1 - i]);
    if (i % 2 === 0) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return String((10 - (sum % 10)) % 10);
}

export const cardArb = fc
  .tuple(fc.constantFrom('4', '51', '55', '37', '6011'), digits(16), fc.constantFrom('', ' ', '-'))
  .map(([prefix, rest, sep]) => {
    const payload = (prefix + rest).slice(0, 15);
    const number = payload + luhnCheckDigit(payload);
    return sep ? (number.match(/.{4}/g) ?? []).join(sep) : number;
  });

function mod97(numeric: string): number {
  let remainder = 0;
  for (const c of numeric) remainder = (remainder * 10 + Number(c)) % 97;
  return remainder;
}

/** Valid German IBANs (country code DE = 13 14), spaced in groups of four or unspaced. */
export const ibanArb = fc.tuple(digits(18), fc.boolean()).map(([bban, spaced]) => {
  const check = String(98 - mod97(`${bban}131400`)).padStart(2, '0');
  const iban = `DE${check}${bban}`;
  return spaced ? (iban.match(/.{1,4}/g) ?? []).join(' ') : iban;
});

export const phoneArb = fc.oneof(
  fc
    .tuple(fc.constantFrom('49', '44', '33', '1'), digits(3), digits(6))
    .map(
      ([cc, area, rest]) => `+${cc} ${String(Number(area[0] ?? '0') || 1)}${area.slice(1)} ${rest}`,
    ),
  fc
    .tuple(fc.integer({ min: 2, max: 9 }), digits(2), digits(3), digits(4))
    .map(([a, b, c, d]) => `(${a}${b}) ${c}-${d}`),
  fc
    .tuple(fc.integer({ min: 2, max: 9 }), digits(2), digits(3), digits(4))
    .map(([a, b, c, d]) => `${a}${b}-${c}-${d}`),
  fc
    .tuple(digits(2), digits(7))
    .map(([area, rest]) => `0${String(Number(area[0]) || 1)}${area[1] ?? ''} ${rest}`),
);

export const piiArb = fc.oneof(emailArb, cardArb, ibanArb, phoneArb);

/**
 * Filler that cannot glue onto a neighbouring PII value: no digits, no `@`, no `+`, plus
 * placeholder look-alikes a user might type.
 */
export const fillerArb = fc
  .array(
    fc.oneof(
      fc.constantFrom('<EMAIL_1>', '<PHONE_2>', '<CARD_1_0000000a>', '<IBAN_', 'EMAIL_1', '<', '>'),
      fc.string({ unit: charOf('abcXYZ <>_!?,:;\n'), maxLength: 12 }),
    ),
    { maxLength: 4 },
  )
  .map((parts) => parts.join(''));

/** Text with PII values separated from filler by ` ` and from each other by ` ; `. */
export const textWithPiiArb = fc
  .array(fc.tuple(fillerArb, fc.option(piiArb, { nil: undefined })), { maxLength: 6 })
  .map((segments) => ({
    text: segments.map(([filler, pii]) => (pii ? `${filler} ${pii} ;` : filler)).join(''),
    values: segments.flatMap(([, pii]) => (pii ? [pii] : [])),
  }));

/** Splits `text` into chunks at arbitrary positions (possibly empty chunks). */
export function chunkingArb(text: string): fc.Arbitrary<string[]> {
  return fc
    .array(fc.integer({ min: 0, max: text.length }), { maxLength: Math.min(text.length + 2, 30) })
    .map((cuts) => {
      const sorted = [...cuts].sort((a, b) => a - b);
      const chunks: string[] = [];
      let previous = 0;
      for (const cut of sorted) {
        chunks.push(text.slice(previous, cut));
        previous = cut;
      }
      chunks.push(text.slice(previous));
      return chunks;
    });
}
