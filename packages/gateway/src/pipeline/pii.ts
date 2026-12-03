/**
 * PII detectors used by the masking module.
 *
 * Every regex here is linear-time by construction: a candidate may only start at the beginning of
 * a run (enforced by a negative lookbehind over the run's own character class), quantifiers over
 * one character class are never nested or juxtaposed with an overlapping class, and the remaining
 * repetitions are bounded. Validation that would need backtracking (TLDs, checksums, phone
 * shapes) is done in code on the candidate, with work bounded per candidate.
 */

export type PiiEntity = 'EMAIL' | 'PHONE' | 'IBAN' | 'CARD';

export interface PiiMatch {
  entity: PiiEntity;
  /** Inclusive start offset in the scanned text. */
  start: number;
  /** Exclusive end offset in the scanned text. */
  end: number;
}

/**
 * Checksum-validated entities win over heuristic ones when candidates overlap, so a card number
 * is never partly consumed as a phone number. E-mail first because its `@` makes it unambiguous.
 */
const PRIORITY: readonly PiiEntity[] = ['EMAIL', 'IBAN', 'CARD', 'PHONE'];

/** Finds non-overlapping PII spans in `text`, sorted by position. */
export function detectPii(text: string): PiiMatch[] {
  const candidates: Record<PiiEntity, PiiMatch[]> = {
    EMAIL: findEmails(text),
    IBAN: findIbans(text),
    CARD: findCards(text),
    PHONE: findPhones(text),
  };
  const covered = new Uint8Array(text.length);
  const accepted: PiiMatch[] = [];
  for (const entity of PRIORITY) {
    for (const match of candidates[entity]) {
      if (covered.subarray(match.start, match.end).includes(1)) continue;
      covered.fill(1, match.start, match.end);
      accepted.push(match);
    }
  }
  return accepted.sort((a, b) => a.start - b.start);
}

// ---------------------------------------------------------------------------------------------
// E-mail

const EMAIL_CANDIDATE = /(?<![\p{L}\p{N}_.%+-])[\p{L}\p{N}_.%+-]+@[\p{L}\p{N}.-]+/gu;
const DOMAIN_LABEL = /^[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?$/u;
const TLD = /^\p{L}{2,63}$/u;

export function findEmails(text: string): PiiMatch[] {
  const found: PiiMatch[] = [];
  EMAIL_CANDIDATE.lastIndex = 0;
  for (let m = EMAIL_CANDIDATE.exec(text); m; m = EMAIL_CANDIDATE.exec(text)) {
    const at = m[0].indexOf('@');
    let start = m.index;
    let end = m.index + m[0].length;
    // A local part cannot start with a dot; sentence punctuation is not part of the domain.
    while (text[start] === '.') start += 1;
    while (end > m.index + at + 1 && (text[end - 1] === '.' || text[end - 1] === '-')) end -= 1;
    const local = text.slice(start, m.index + at);
    const domain = text.slice(m.index + at + 1, end);
    const labels = domain.split('.');
    const valid =
      local.length > 0 &&
      local.length <= 64 &&
      domain.length <= 253 &&
      labels.length >= 2 &&
      labels.every((label) => DOMAIN_LABEL.test(label)) &&
      TLD.test(labels.at(-1) ?? '');
    if (valid) {
      found.push({ entity: 'EMAIL', start, end });
      EMAIL_CANDIDATE.lastIndex = end;
    } else {
      // "a@b@c.com": the rejected candidate's domain may be the next candidate's local part.
      EMAIL_CANDIDATE.lastIndex = m.index + 1;
    }
  }
  return found;
}

// ---------------------------------------------------------------------------------------------
// IBAN

/** ISO 13616 registry: country code → total IBAN length. */
const IBAN_LENGTHS: Readonly<Record<string, number>> = {
  AD: 24, AE: 23, AL: 28, AT: 20, AZ: 28, BA: 20, BE: 16, BG: 22, BH: 22, BR: 29, BY: 28,
  CH: 21, CR: 22, CY: 28, CZ: 24, DE: 22, DK: 18, DO: 28, EE: 20, EG: 29, ES: 24, FI: 18,
  FO: 18, FR: 27, GB: 22, GE: 22, GI: 23, GL: 18, GR: 27, GT: 28, HR: 21, HU: 28, IE: 22,
  IL: 23, IQ: 23, IS: 26, IT: 27, JO: 30, KW: 30, KZ: 20, LB: 28, LC: 32, LI: 21, LT: 20,
  LU: 20, LV: 21, MC: 27, MD: 24, ME: 22, MK: 19, MR: 27, MT: 31, MU: 30, NL: 18, NO: 15,
  PK: 24, PL: 28, PS: 29, PT: 25, QA: 29, RO: 24, RS: 22, SA: 24, SC: 31, SE: 24, SI: 19,
  SK: 24, SM: 27, ST: 25, SV: 28, TL: 23, TN: 24, TR: 26, UA: 29, VA: 22, VG: 24, XK: 20,
}; // prettier-ignore

/** Country, check digits, then 11–30 alphanumerics, each optionally preceded by one space. */
const IBAN_CANDIDATE = /(?<![A-Za-z0-9])[A-Za-z]{2}\d{2}(?: ?[A-Za-z0-9]){11,30}/g;
const ALNUM = /[A-Za-z0-9]/;

/** ISO 7064 mod 97-10 over the rearranged IBAN; `iban` is upper-case alphanumerics only. */
export function ibanChecksumValid(iban: string): boolean {
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  let remainder = 0;
  for (const char of rearranged) {
    const code = char.charCodeAt(0);
    const value = code >= 65 ? code - 55 : code - 48; // A=10 … Z=35, 0–9
    remainder = (value >= 10 ? remainder * 100 + value : remainder * 10 + value) % 97;
  }
  return remainder === 1;
}

export function findIbans(text: string): PiiMatch[] {
  const found: PiiMatch[] = [];
  IBAN_CANDIDATE.lastIndex = 0;
  for (let m = IBAN_CANDIDATE.exec(text); m; m = IBAN_CANDIDATE.exec(text)) {
    const expected = IBAN_LENGTHS[m[0].slice(0, 2).toUpperCase()];
    const end = expected === undefined ? -1 : endAfterAlnums(m[0], expected);
    const absoluteEnd = m.index + end;
    if (
      end > 0 &&
      !ALNUM.test(text[absoluteEnd] ?? '') &&
      ibanChecksumValid(m[0].slice(0, end).replaceAll(' ', '').toUpperCase())
    ) {
      found.push({ entity: 'IBAN', start: m.index, end: absoluteEnd });
      IBAN_CANDIDATE.lastIndex = absoluteEnd;
    } else {
      // A spaced candidate may have swallowed the start of a real IBAN; retry from the next run.
      IBAN_CANDIDATE.lastIndex = m.index + 1;
    }
  }
  return found;
}

/** Offset just after the `count`-th alphanumeric character of `candidate`, or -1. */
function endAfterAlnums(candidate: string, count: number): number {
  let seen = 0;
  for (let i = 0; i < candidate.length; i += 1) {
    if (candidate[i] !== ' ') seen += 1;
    if (seen === count) return i + 1;
  }
  return -1;
}

// ---------------------------------------------------------------------------------------------
// Digit-group chains shared by the card and phone detectors

interface Group {
  start: number;
  end: number;
  digits: string;
  /** Text between the previous group and this one ('' for the first group). */
  sepBefore: string;
}

const GROUP = /\(\d+\)|\d+/g;

function splitGroups(chain: string, offset: number): Group[] {
  const groups: Group[] = [];
  let previousEnd = 0;
  GROUP.lastIndex = 0;
  for (let m = GROUP.exec(chain); m; m = GROUP.exec(chain)) {
    groups.push({
      start: offset + m.index,
      end: offset + m.index + m[0].length,
      digits: m[0].replace(/[()]/g, ''),
      sepBefore: groups.length === 0 ? '' : chain.slice(previousEnd, m.index),
    });
    previousEnd = m.index + m[0].length;
  }
  return groups;
}

const WORD_CHAR = /[\p{L}\p{N}_]/u;

/**
 * Picks spans of whole groups from a chain: from the earliest allowed start, the longest
 * allowed span that `valid` accepts, then continues after it. Only spans whose digit count is
 * within `digitRange` are validated, and spans never exceed `digitRange.max` digits, so the work
 * per start is bounded and the whole scan stays linear.
 */
function pickSpans(
  text: string,
  chain: { index: number; groups: readonly Group[] },
  digitRange: { min: number; max: number },
  isBoundary: (sep: string) => boolean,
  valid: (span: readonly Group[], digits: string, chainPrefix: string) => boolean,
): { start: number; end: number }[] {
  const { groups } = chain;
  const spans: { start: number; end: number }[] = [];
  let s = 0;
  while (s < groups.length) {
    const first = groups[s];
    if (!first || (s > 0 && !isBoundary(first.sepBefore))) {
      s += 1;
      continue;
    }
    // Text of the chain before its first group, e.g. a leading `+`.
    const prefix = s === 0 ? text.slice(chain.index, first.start) : '';
    let best = -1;
    let digits = '';
    for (let e = s; e < groups.length; e += 1) {
      const last = groups[e];
      if (!last) break;
      digits += last.digits;
      if (digits.length > digitRange.max) break;
      if (digits.length < digitRange.min) continue;
      const next = groups[e + 1];
      const endsCleanly = next ? isBoundary(next.sepBefore) : !WORD_CHAR.test(text[last.end] ?? '');
      if (endsCleanly && valid(groups.slice(s, e + 1), digits, prefix)) best = e;
    }
    const lastGroup = groups[best];
    if (lastGroup) {
      spans.push({ start: s === 0 ? chain.index : first.start, end: lastGroup.end });
      s = best + 1;
    } else {
      s += 1;
    }
  }
  return spans;
}

// ---------------------------------------------------------------------------------------------
// Payment cards

/** Digit groups separated by single spaces or dashes. */
const CARD_CHAIN = /(?<![\p{L}\p{N}_])\d+(?:[ -]\d+)*/gu;

export function luhnValid(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let digit = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

function isCard(span: readonly Group[], digits: string): boolean {
  const separators = new Set(span.slice(1).map((g) => g.sepBefore));
  return (
    // Issuer prefixes in use: 2 (Mastercard 2-series), 3 (Amex, Diners, JCB), 4, 5, 6.
    /^[2-6]/.test(digits) &&
    separators.size <= 1 &&
    (span.length === 1 || span.every((g) => g.digits.length >= 3)) &&
    luhnValid(digits)
  );
}

export function findCards(text: string): PiiMatch[] {
  const found: PiiMatch[] = [];
  for (const m of text.matchAll(CARD_CHAIN)) {
    const chain = { index: m.index, groups: splitGroups(m[0], m.index) };
    for (const span of pickSpans(text, chain, { min: 13, max: 19 }, () => true, isCard)) {
      found.push({ entity: 'CARD', ...span });
    }
  }
  return found;
}

// ---------------------------------------------------------------------------------------------
// Phone numbers

/**
 * A chain of digit groups as phone numbers are written: optional leading `+`, groups separated
 * by one of ` -./`, and parenthesised groups such as `(555)` or `(0)`. Every alternative of the
 * repetition starts with a different character, so the chain is matched without backtracking.
 */
const PHONE_CHAIN =
  /(?<![\p{L}\p{N}_+\-./])(?:\+ ?)?(?:\(\d+\)|\d+)(?:[ \-./]?\(\d+\)|[ \-./]\d+|(?<=\))\d+)*/gu;

const DATE_SEPARATORS = new Set(['.', '/', '-']);

/** `2024-01-15`, `15.01.2024`, `1/2/2024`: rejected so dates followed by a number stay intact. */
function startsWithDate(span: readonly Group[]): boolean {
  const [a, b, c] = span;
  if (!a || !b || !c) return false;
  if (!DATE_SEPARATORS.has(b.sepBefore) || b.sepBefore !== c.sepBefore) return false;
  const day = (s: string) => s.length <= 2 && Number(s) >= 1 && Number(s) <= 31;
  const month = (s: string) => s.length <= 2 && Number(s) >= 1 && Number(s) <= 12;
  const year = (s: string) => s.length === 4;
  return (
    (year(a.digits) && month(b.digits) && day(c.digits)) ||
    (day(a.digits) && month(b.digits) && year(c.digits)) ||
    (month(a.digits) && day(b.digits) && year(c.digits))
  );
}

function sameLengths(span: readonly Group[], lengths: readonly number[]): boolean {
  return span.length === lengths.length && span.every((g, i) => g.digits.length === lengths[i]);
}

/**
 * Accepted shapes (see the trade-offs in docs/architecture.md):
 * - international: `+` or `00`, country code not starting with 0, 8–15 digits (E.164 max 15);
 * - national with trunk prefix `0`: 9–12 digits when written with separators or parentheses,
 *   10–11 digits when written as one bare run; the first group has at least 2 digits;
 * - North American: exactly `3-3-4` (optionally `1-3-3-4`) groups, area code starting 2–9.
 * Bare digit runs without a `+`/`0` prefix (order numbers, ids) and dates are not phones.
 */
function isPhone(
  text: string,
  span: readonly Group[],
  digits: string,
  chainPrefix: string,
): boolean {
  const first = span[0];
  if (!first) return false;
  if (chainPrefix.startsWith('+')) {
    return /^[1-9]/.test(digits) && digits.length >= 8 && digits.length <= 15;
  }
  if (digits.startsWith('00')) {
    const rest = digits.slice(2);
    return /^[1-9]/.test(rest) && rest.length >= 8 && rest.length <= 15;
  }
  if (startsWithDate(span)) return false;
  if (digits.startsWith('0')) {
    if (first.digits.length < 2) return false;
    const formatted = span.length > 1 || text[first.start] === '(';
    return formatted
      ? digits.length >= 9 && digits.length <= 12
      : digits.length >= 10 && digits.length <= 11;
  }
  if (sameLengths(span, [3, 3, 4])) return /^[2-9]/.test(digits);
  if (sameLengths(span, [1, 3, 3, 4]))
    return digits.startsWith('1') && /^[2-9]/.test(digits[1] ?? '');
  return false;
}

export function findPhones(text: string): PiiMatch[] {
  const found: PiiMatch[] = [];
  for (const m of text.matchAll(PHONE_CHAIN)) {
    const chain = { index: m.index, groups: splitGroups(m[0], m.index) };
    // A phone starts at the chain start or after a space; `-./` bind groups of one number.
    const spans = pickSpans(
      text,
      chain,
      { min: 8, max: 17 },
      (sep) => sep.includes(' '),
      (span, digits, prefix) => isPhone(text, span, digits, prefix),
    );
    for (const span of spans) found.push({ entity: 'PHONE', ...span });
  }
  return found;
}
