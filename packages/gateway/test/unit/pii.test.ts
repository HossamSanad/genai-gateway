import { describe, expect, it } from 'vitest';
import { detectPii, ibanChecksumValid, luhnValid, type PiiEntity } from '../../src/pipeline/pii.js';

/** `[entity, matched text]` pairs, in order. */
function found(text: string): [PiiEntity, string][] {
  return detectPii(text).map((m) => [m.entity, text.slice(m.start, m.end)]);
}

describe('e-mail detection', () => {
  it.each([
    ['Write to jane.doe@example.com today', 'jane.doe@example.com'],
    ['tagged: first+tag@sub.example.co.uk', 'first+tag@sub.example.co.uk'],
    ['UPPER.Case_1%x@Example.ORG', 'UPPER.Case_1%x@Example.ORG'],
    ['müller@bücher.de', 'müller@bücher.de'],
    ['(mail: a-b@my-host.io)', 'a-b@my-host.io'],
  ])('detects %j', (text, value) => {
    expect(found(text)).toEqual([['EMAIL', value]]);
  });

  it('leaves sentence punctuation and leading dots out of the match', () => {
    expect(found('Mail jane@example.com.')).toEqual([['EMAIL', 'jane@example.com']]);
    expect(found('Mail ..jane@example.com')).toEqual([['EMAIL', 'jane@example.com']]);
  });

  it('finds the valid address after an invalid candidate sharing characters', () => {
    expect(found('x@y@z.com')).toEqual([['EMAIL', 'y@z.com']]);
  });

  it.each([
    'a@b.c', // one-letter TLD
    'user@localhost',
    'user@-bad.com',
    '@example.com',
    'no at sign here.com',
    'user@example.123',
  ])('rejects %j', (text) => {
    expect(found(text)).toEqual([]);
  });
});

describe('IBAN detection', () => {
  it.each([
    'DE89 3704 0044 0532 0130 00',
    'DE89370400440532013000',
    'de89370400440532013000',
    'GB82 WEST 1234 5698 7654 32',
    'FR14 2004 1010 0505 0001 3M02 606',
    'NL91ABNA0417164300',
    'NO9386011117947',
  ])('detects %j', (iban) => {
    expect(found(`pay to ${iban}, thanks`)).toEqual([['IBAN', iban]]);
  });

  it('stops at the country length even when more groups follow', () => {
    expect(found('DE89 3704 0044 0532 0130 00 EUR')).toEqual([
      ['IBAN', 'DE89 3704 0044 0532 0130 00'],
    ]);
  });

  it('rejects a wrong checksum, wrong length, unknown country and glued text', () => {
    for (const text of [
      'DE88 3704 0044 0532 0130 00',
      'DE89 3704 0044 0532 0130 0',
      'ZZ89370400440532013000',
      'DE89370400440532013000X',
      'XDE89370400440532013000',
    ]) {
      expect(detectPii(text).filter((m) => m.entity === 'IBAN')).toEqual([]);
    }
  });

  it('validates mod-97 on normalised input', () => {
    expect(ibanChecksumValid('DE89370400440532013000')).toBe(true);
    expect(ibanChecksumValid('DE89370400440532013001')).toBe(false);
    expect(ibanChecksumValid('GB82WEST12345698765432')).toBe(true);
  });
});

describe('payment card detection', () => {
  it.each([
    '4111 1111 1111 1111',
    '4111-1111-1111-1111',
    '4111111111111111',
    '5555 5555 5555 4444',
    '378282246310005',
    '3782 822463 10005',
    '6011111111111117',
    '4012888888881881',
    '2223003122003222',
  ])('detects %j', (card) => {
    expect(found(`card ${card} exp`)).toEqual([['CARD', card]]);
  });

  it.each([
    ['invalid Luhn', '4111 1111 1111 1112'],
    ['mixed separators', '4111 1111-1111 1111'],
    ['too short', '4111 1111 1111'],
    ['unknown issuer prefix', '0000 0000 0000 0000'],
    ['glued to letters', 'X4111111111111111'],
    ['tiny groups', '4 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1'],
  ])('rejects %s', (_why, text) => {
    expect(detectPii(text).filter((m) => m.entity === 'CARD')).toEqual([]);
  });

  it('implements Luhn', () => {
    expect(luhnValid('79927398713')).toBe(true);
    expect(luhnValid('79927398710')).toBe(false);
  });
});

describe('phone number detection', () => {
  it.each([
    '+49 30 1234567',
    '+49301234567',
    '+1 (555) 123-4567',
    '+44 20 7946 0958',
    '+49 (0)30 1234567',
    '0049 30 1234567',
    '(555) 123-4567',
    '555-123-4567',
    '555.123.4567',
    '1-800-555-1234',
    '030 1234567',
    '030/1234567',
    '0171 1234567',
    '01711234567',
    '020 7946 0958',
    '01 23 45 67 89',
  ])('detects %j', (phone) => {
    expect(found(`call ${phone} now`)).toEqual([['PHONE', phone]]);
  });

  it.each([
    ['an order number', 'Order 123456789'],
    ['a bare 10-digit run', 'ref 5551234567'],
    ['an ISO date', 'on 2024-01-15'],
    ['a European date', 'on 15.01.2024'],
    ['a date followed by a number', 'on 01.02.2024 12'],
    ['an IP address', 'host 192.168.100.200'],
    ['a version', 'v1.2.3'],
    ['a short number', 'room 12345'],
    ['a decimal', 'x = 0.123456789'],
    ['a price', 'EUR 1234567.89'],
    ['space-grouped thousands', '1 234 567 890'],
    ['an identifier', 'ID12345678901'],
  ])('does not treat %s as a phone', (_why, text) => {
    expect(detectPii(text).filter((m) => m.entity === 'PHONE')).toEqual([]);
  });

  it('takes the longest E.164-sized prefix of a longer space-separated chain', () => {
    // Space-separated numbers cannot be told apart from a phone written with spaces.
    expect(found('+49 30 1234567 8901 2345')).toEqual([['PHONE', '+49 30 1234567 8901']]);
  });

  it('keeps the trunk-prefix shape requirements', () => {
    expect(found('0 30 1234567')).toEqual([]);
    expect(found('0301234567x')).toEqual([]);
  });
});

describe('overlap resolution', () => {
  it('finds every entity in mixed text, in order', () => {
    const text =
      'Phone 030 1234567, card 4111 1111 1111 1111, IBAN DE89 3704 0044 0532 0130 00, ' +
      'mail jane@example.com.';
    expect(found(text)).toEqual([
      ['PHONE', '030 1234567'],
      ['CARD', '4111 1111 1111 1111'],
      ['IBAN', 'DE89 3704 0044 0532 0130 00'],
      ['EMAIL', 'jane@example.com'],
    ]);
  });

  it('never splits a card number into a phone number', () => {
    // "+1 4111 1111 1111 1111" also reads as an international phone; the card wins.
    expect(found('+1 4111 1111 1111 1111')).toEqual([['CARD', '4111 1111 1111 1111']]);
    // Dash-grouped like a phone, but Luhn-valid 16 digits.
    expect(found('5555-5555-5555-4444')).toEqual([['CARD', '5555-5555-5555-4444']]);
  });

  it('prefers the IBAN over the card and phone readings of its digits', () => {
    // The digits after the country code read as a Luhn-checked number and as a 00-phone.
    const iban = 'DE89 3704 0044 0532 0130 00';
    expect(found(iban)).toEqual([['IBAN', iban]]);
  });

  it('digits inside an e-mail address are not a phone or card', () => {
    expect(found('4111111111111111@example.com')).toEqual([
      ['EMAIL', '4111111111111111@example.com'],
    ]);
  });
});

describe('linear-time detection', () => {
  // A quadratic scan of any of these takes minutes; linear scans take milliseconds.
  const size = 200_000;
  const adversarial: Record<string, string> = {
    'one long local part without @': 'a'.repeat(size),
    'dotted run ending in @': `${'a.'.repeat(size / 2)}@`,
    'many @ signs': 'a@'.repeat(size / 2),
    'long domain without TLD': `a@${'b-'.repeat(size / 2)}`,
    'domain labels without TLD': `a@${'b.'.repeat(size / 2)}1`,
    'space-separated single digits': '1 '.repeat(size / 2),
    'dash-separated digits': '12-'.repeat(size / 3),
    'plus signs and digits': '+1 '.repeat(size / 3),
    'parenthesised groups': '(1)'.repeat(size / 3),
    'one long digit run': '9'.repeat(size),
    'IBAN-like prefixes': 'DE00 '.repeat(size / 5),
    'IBAN-like alphanumerics': `DE00${' A'.repeat(size / 2)}`,
    'date-like groups': '2024-01-15 '.repeat(size / 11),
  };

  it.each(Object.entries(adversarial))('%s', (_name, text) => {
    const started = performance.now();
    detectPii(text);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
