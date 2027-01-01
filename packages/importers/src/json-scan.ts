/**
 * @file json-scan.ts
 * A small JSON reader over bytes, for imported files that are hostile or large (A-72).
 *
 * `JSON.parse` builds every value of a document: 8 MiB of `[],[],...` takes more than 100 MiB of memory, and the import
 * worker has 80. This reader checks the whole document but builds nothing. The caller decodes only the fields that it
 * needs, with `text`. It does not recurse, so deep nesting cannot overflow the stack, and every step is linear.
 */
import type { Buffer } from 'node:buffer';

/** The bytes are not JSON. The message never quotes them. */
export class JsonScanError extends Error {
  constructor() {
    super('The data is not valid JSON.');
    this.name = 'JsonScanError';
  }
}

/** The byte range of one value. */
export interface JsonSpan {
  readonly start: number;
  readonly end: number;
}

const QUOTE = 0x22;
const COMMA = 0x2c;
const COLON = 0x3a;
const OPEN_ARRAY = 0x5b;
const BACKSLASH = 0x5c;
const CLOSE_ARRAY = 0x5d;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;

export const isJsonSpace = (byte: number | undefined): boolean => byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09;
const isDigit = (byte: number | undefined) => byte !== undefined && byte >= 0x30 && byte <= 0x39;
const isHex = (byte: number | undefined) => isDigit(byte) || (byte !== undefined && (byte | 0x20) >= 0x61 && (byte | 0x20) <= 0x66);

function space(bytes: Buffer, at: number): number {
  while (isJsonSpace(bytes[at])) at++;
  return at;
}

function string(bytes: Buffer, at: number): number {
  if (bytes[at] !== QUOTE) throw new JsonScanError();
  for (at++; at < bytes.length; at++) {
    const byte = bytes[at]!;
    if (byte === QUOTE) return at + 1;
    if (byte < 0x20) throw new JsonScanError();
    if (byte !== BACKSLASH) continue;
    const escape = bytes[++at];
    if (escape === 0x75) { // \uXXXX
      for (let i = 0; i < 4; i++) if (!isHex(bytes[++at])) throw new JsonScanError();
    } else if (escape === undefined || !'"\\/bfnrt'.includes(String.fromCharCode(escape))) {
      throw new JsonScanError();
    }
  }
  throw new JsonScanError();
}

function digits(bytes: Buffer, at: number): number {
  if (!isDigit(bytes[at])) throw new JsonScanError();
  while (isDigit(bytes[at])) at++;
  return at;
}

function number(bytes: Buffer, at: number): number {
  if (bytes[at] === 0x2d) at++;
  at = bytes[at] === 0x30 ? at + 1 : digits(bytes, at);
  if (bytes[at] === 0x2e) at = digits(bytes, at + 1);
  if (bytes[at] === 0x65 || bytes[at] === 0x45) {
    at++;
    if (bytes[at] === 0x2b || bytes[at] === 0x2d) at++;
    at = digits(bytes, at);
  }
  return at;
}

const WORDS = ['true', 'false', 'null'];

function scalar(bytes: Buffer, at: number): number {
  if (bytes[at] === QUOTE) return string(bytes, at);
  for (const word of WORDS) {
    if (bytes[at] === word.charCodeAt(0)) {
      for (let i = 1; i < word.length; i++) if (bytes[at + i] !== word.charCodeAt(i)) throw new JsonScanError();
      return at + word.length;
    }
  }
  return number(bytes, at);
}

/** Read `"key" :` and return the position of its value. */
function key(bytes: Buffer, at: number): number {
  at = space(bytes, string(bytes, space(bytes, at)));
  if (bytes[at] !== COLON) throw new JsonScanError();
  return at + 1;
}

/** The end of the value that starts at `at` (or after white space there). */
function value(bytes: Buffer, at: number): number {
  let open = new Uint8Array(64); // one byte for each open container: its closing byte
  let depth = 0;
  for (;;) {
    at = space(bytes, at);
    const byte = bytes[at];
    if (byte === OPEN_OBJECT || byte === OPEN_ARRAY) {
      const close = byte === OPEN_OBJECT ? CLOSE_OBJECT : CLOSE_ARRAY;
      at = space(bytes, at + 1);
      if (bytes[at] !== close) {
        if (depth === open.length) {
          const larger = new Uint8Array(depth * 2);
          larger.set(open);
          open = larger;
        }
        open[depth++] = close;
        if (byte === OPEN_OBJECT) at = key(bytes, at);
        continue;
      }
      at++;
    } else {
      at = scalar(bytes, at);
    }
    for (;;) {
      if (depth === 0) return at;
      at = space(bytes, at);
      if (bytes[at] === COMMA) {
        at = open[depth - 1] === CLOSE_OBJECT ? key(bytes, at + 1) : at + 1;
        break;
      }
      if (bytes[at] !== open[depth - 1]) throw new JsonScanError();
      depth--;
      at++;
    }
  }
}

/** Decode one value that is known to be small or wanted. */
export function parseSpan(bytes: Buffer, span: JsonSpan): unknown {
  return JSON.parse(bytes.toString('utf8', span.start, span.end)) as unknown;
}

const MAX_KEY_BYTES = 256;

/**
 * Check a whole document that must be ONE object, and return the spans of the wanted fields. The last one of a repeated
 * field counts, as in `JSON.parse`.
 */
export function objectFields<Name extends string>(bytes: Buffer, wanted: readonly Name[]): Partial<Record<Name, JsonSpan>> {
  const found: Partial<Record<Name, JsonSpan>> = {};
  let at = space(bytes, 0);
  if (bytes[at] !== OPEN_OBJECT) throw new JsonScanError();
  at = space(bytes, at + 1);
  if (bytes[at] === CLOSE_OBJECT) {
    at++;
  } else {
    for (;;) {
      const nameStart = space(bytes, at);
      const nameEnd = string(bytes, nameStart);
      const start = space(bytes, key(bytes, nameStart));
      const end = value(bytes, start);
      if (nameEnd - nameStart <= MAX_KEY_BYTES) {
        const name = wanted.find(entry => entry === parseSpan(bytes, { start: nameStart, end: nameEnd }));
        if (name !== undefined) found[name] = { start, end };
      }
      at = space(bytes, end);
      if (bytes[at] === CLOSE_OBJECT) break;
      if (bytes[at] !== COMMA) throw new JsonScanError();
      at++;
    }
    at++;
  }
  if (space(bytes, at) !== bytes.length) throw new JsonScanError();
  return found;
}

/** The spans of an array's elements, one at a time. `span` must come from `objectFields`; undefined: it is no array. */
export function arrayElements(bytes: Buffer, span: JsonSpan): Iterable<JsonSpan> | undefined {
  if (bytes[span.start] !== OPEN_ARRAY) return undefined;
  return (function* elements() {
    let at = space(bytes, span.start + 1);
    if (bytes[at] === CLOSE_ARRAY) return;
    for (;;) {
      const start = space(bytes, at);
      const end = value(bytes, start);
      yield { start, end };
      at = space(bytes, end);
      if (bytes[at] !== COMMA) return;
      at++;
    }
  })();
}

/** The key and the value of each field of an object, one at a time. `span` must come from a checked document; undefined: it is no object. */
export function objectEntries(bytes: Buffer, span: JsonSpan): Iterable<readonly [key: JsonSpan, value: JsonSpan]> | undefined {
  if (bytes[span.start] !== OPEN_OBJECT) return undefined;
  return (function* entries() {
    let at = space(bytes, span.start + 1);
    if (bytes[at] === CLOSE_OBJECT) return;
    for (;;) {
      const nameStart = space(bytes, at);
      const name = { start: nameStart, end: string(bytes, nameStart) };
      const start = space(bytes, key(bytes, nameStart));
      const end = value(bytes, start);
      yield [name, { start, end }] as const;
      at = space(bytes, end);
      if (bytes[at] !== COMMA) return;
      at++;
    }
  })();
}

/** The string in a span, without half characters. Undefined: the span is missing or holds something else. */
export function stringOf(bytes: Buffer, span: JsonSpan | undefined): string | undefined {
  if (span === undefined || bytes[span.start] !== QUOTE) return undefined;
  return (parseSpan(bytes, span) as string).toWellFormed();
}

/** Two escapes that belong together: CR and LF, or the two halves of one character. */
const PAIR = /^(?:\\(?:r|u000d)\\(?:n|u000a)|\\ud[89ab][0-9a-f]{2}\\ud[c-f])/iu;

/**
 * The string in a span, in pieces of about `size` bytes, so that nobody has to hold a long text as a whole. Joined, they
 * are `stringOf`. A piece never ends inside a character or an escape, inside a pair of `\\u` escapes, or between CR and LF.
 */
export function* stringPieces(bytes: Buffer, span: JsonSpan, size: number): Generator<string> {
  const end = span.end - 1; // the quotes stay out
  let start = span.start + 1;
  let at = start;
  let last = start; // where the step before `at` began
  while (start < end) {
    for (; at < end; last = at, at += bytes[at] !== BACKSLASH ? 1 : bytes[at + 1] === 0x75 ? 6 : 2) {
      if (at - start < size || (bytes[at]! & 0xc0) === 0x80) continue;
      if (bytes[at] !== BACKSLASH || !PAIR.test(bytes.toString('latin1', last, at + 6))) break;
    }
    yield (JSON.parse(`"${bytes.toString('utf8', start, at)}"`) as string).toWellFormed();
    start = at;
  }
}

/** True when the bytes are exactly one JSON value, with white space around it allowed. */
export function isJsonValue(bytes: Buffer): boolean {
  try {
    return space(bytes, value(bytes, 0)) === bytes.length;
  } catch (error) {
    if (error instanceof JsonScanError) return false;
    throw error;
  }
}

/** The number in a span, also when it is written as text. Undefined: it is something else. */
export function numberOf(bytes: Buffer, span: JsonSpan | undefined): number | undefined {
  if (span === undefined || span.end - span.start > 32) return undefined;
  const found = parseSpan(bytes, span);
  if (typeof found === 'number') return found;
  return typeof found === 'string' && /^\d{1,20}$/u.test(found) ? Number(found) : undefined;
}
