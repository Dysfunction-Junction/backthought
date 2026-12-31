/**
 * @file json-list.ts
 * Reads one long list out of a large JSON file as a stream (A-77): the messages of a chat, or a browser's history.
 *
 * Such a file can be 100 MB and more, and `JSON.parse` of it does not fit in the import worker. This reader finds the end
 * of each list element and hands out its original bytes, one element at a time. It holds one element and nothing else.
 * It checks the frame around the elements; the caller checks each element (`json-scan.ts`).
 */
import { Buffer } from 'node:buffer';
import { isJsonSpace } from './json-scan.js';

export type JsonListPart =
  /** The list starts here. */
  | { readonly kind: 'list' }
  /** One list element: its original bytes, which the caller owns. */
  | { readonly kind: 'element'; readonly bytes: Buffer }
  /** An element that is longer than the limit. The reader goes on after it. */
  | { readonly kind: 'too-long'; readonly size: number }
  /** A wanted field beside the list. A field that is longer than the limit is left out. */
  | { readonly kind: 'field'; readonly name: string; readonly bytes: Buffer }
  /** The file is no JSON object from here on. Always the last part. */
  | { readonly kind: 'broken' };

export interface JsonListOptions {
  /** The name of the list. */
  readonly list: string;
  readonly fields?: readonly string[];
  readonly maxElementBytes: number;
}

const MAX_FIELD_BYTES = 256 * 1024;
const QUOTE = 0x22;
const COMMA = 0x2c;
const BACKSLASH = 0x5c;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;
const OPEN_ARRAY = 0x5b;
const CLOSE_ARRAY = 0x5d;

const enum At {
  Start, FirstKey, Key, Colon, Value, AfterValue, FirstElement, Element, AfterElement, Done,
}

/** One key, value or element while it is read, over any number of chunks. */
class Capture {
  readonly #limit: number;
  #parts: Buffer[] = [];
  size = 0;
  #depth = 0;
  #string = false;
  #escaped = false;
  readonly #scalar: boolean;

  constructor(first: number, limit: number) {
    this.#limit = limit;
    this.#scalar = first !== QUOTE && first !== OPEN_OBJECT && first !== OPEN_ARRAY;
  }

  /** The position after the value, or -1 when it goes on in the next chunk. */
  end(chunk: Buffer, at: number): number {
    for (; at < chunk.length; at++) {
      const byte = chunk[at]!;
      if (this.#string) {
        if (this.#escaped) this.#escaped = false;
        else if (byte === BACKSLASH) this.#escaped = true;
        else if (byte === QUOTE) {
          this.#string = false;
          if (this.#depth === 0) return at + 1;
        }
      } else if (this.#scalar) {
        if (byte === COMMA || byte === CLOSE_ARRAY || byte === CLOSE_OBJECT || isJsonSpace(byte)) return at;
      } else if (byte === QUOTE) {
        this.#string = true;
      } else if (byte === OPEN_OBJECT || byte === OPEN_ARRAY) {
        this.#depth++;
      } else if (byte === CLOSE_OBJECT || byte === CLOSE_ARRAY) {
        if (--this.#depth === 0) return at + 1;
      }
    }
    return -1;
  }

  add(bytes: Buffer): void {
    this.size += bytes.length;
    if (this.size <= this.#limit) this.#parts.push(Buffer.from(bytes)); // the chunk belongs to the archive
    else this.drop();
  }

  drop(): void {
    for (const part of this.#parts) part.fill(0);
    this.#parts = [];
  }

  /** Undefined: longer than the limit. */
  take(): Buffer | undefined {
    if (this.size > this.#limit) return undefined;
    if (this.#parts.length === 1) return this.#parts[0]!;
    const all = Buffer.concat(this.#parts, this.size);
    this.drop();
    return all;
  }
}

export async function* readJsonList(source: AsyncIterable<unknown>, options: JsonListOptions): AsyncGenerator<JsonListPart> {
  let at: At = At.Start;
  let capture: Capture | undefined;
  let key = '';
  let bom = 0;
  try {
    for await (const raw of source) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
      let i = 0;
      while (i < chunk.length) {
        if (capture !== undefined) {
          const end = capture.end(chunk, i);
          capture.add(chunk.subarray(i, end === -1 ? chunk.length : end));
          if (end === -1) break;
          i = end;
          const bytes = capture.take();
          const { size } = capture;
          capture = undefined;
          if (at === At.Key) {
            try {
              key = bytes === undefined ? '' : JSON.parse(bytes.toString('utf8')) as string;
            } catch {
              yield { kind: 'broken' };
              return;
            }
            at = At.Colon;
          } else if (at === At.Value) {
            at = At.AfterValue;
            if (bytes !== undefined && options.fields?.includes(key)) yield { kind: 'field', name: key, bytes };
          } else {
            at = At.AfterElement;
            yield bytes === undefined ? { kind: 'too-long', size } : { kind: 'element', bytes };
          }
          continue;
        }
        const byte = chunk[i]!;
        if (at === At.Start && bom < 3 && byte === [0xef, 0xbb, 0xbf][bom]) {
          bom++;
          i++;
          continue;
        }
        if (isJsonSpace(byte)) {
          i++;
          continue;
        }
        let next: At | undefined;
        switch (at) {
          case At.Start: if (byte === OPEN_OBJECT) next = At.FirstKey; break;
          case At.FirstKey:
          case At.Key:
            if (byte === QUOTE) {
              at = At.Key;
              capture = new Capture(byte, MAX_FIELD_BYTES);
              continue;
            }
            if (byte === CLOSE_OBJECT && at === At.FirstKey) next = At.Done;
            break;
          case At.Colon: if (byte === 0x3a) next = At.Value; break;
          case At.Value:
            if (byte === OPEN_ARRAY && key === options.list) {
              next = At.FirstElement;
              yield { kind: 'list' };
              break;
            }
            if (byte === COMMA || byte === CLOSE_OBJECT || byte === CLOSE_ARRAY) break;
            capture = new Capture(byte, options.fields?.includes(key) ? MAX_FIELD_BYTES : 0);
            continue;
          case At.AfterValue: next = byte === COMMA ? At.Key : byte === CLOSE_OBJECT ? At.Done : undefined; break;
          case At.FirstElement:
          case At.Element:
            if (byte === CLOSE_ARRAY && at === At.FirstElement) {
              next = At.AfterValue;
              break;
            }
            if (byte === COMMA || byte === CLOSE_OBJECT || byte === CLOSE_ARRAY) break;
            at = At.Element;
            capture = new Capture(byte, options.maxElementBytes);
            continue;
          case At.AfterElement: next = byte === COMMA ? At.Element : byte === CLOSE_ARRAY ? At.AfterValue : undefined; break;
          case At.Done: break;
        }
        if (next === undefined) {
          yield { kind: 'broken' };
          return;
        }
        at = next;
        i++;
      }
    }
    if (at !== At.Done) yield { kind: 'broken' };
  } finally {
    capture?.drop();
  }
}

/** One finished group: its key, which part of the group it is, and the original bytes of its elements. */
export interface ElementGroup {
  readonly key: string;
  readonly part: number;
  readonly elements: Buffer[];
}

/** Well inside what the search text keeps of one item (1,024 pieces of 800 characters). */
export const MAX_GROUP_BYTES = 384 * 1024;
/** Tiny entries cost much more memory than their bytes. */
export const MAX_GROUP_ELEMENTS = 10_000;
const MAX_OPEN_GROUPS = 8;

/**
 * Groups list elements by day or month. A group is split when it would pass `MAX_GROUP_BYTES` or `MAX_GROUP_ELEMENTS`.
 *
 * Exports are sorted by time, with small disorder. So only the 8 groups that got an element last stay open; an element
 * for an older group starts its next part. What a group holds depends only on the elements around it: a newer export with
 * more elements at the start gives the same older groups again, and importing them adds nothing.
 */
export class ElementGroups {
  readonly #open = new Map<string, { elements: Buffer[]; size: number }>();
  /** Parts per key. The caller's keys are days or months of about 110 years, so this stays small. */
  readonly #parts = new Map<string, number>();

  add(key: string, element: Buffer): ElementGroup[] {
    const closed: ElementGroup[] = [];
    const last = this.#open.get(key);
    if (last !== undefined && (last.size + element.length > MAX_GROUP_BYTES || last.elements.length === MAX_GROUP_ELEMENTS)) closed.push(this.#close(key));
    const group = this.#open.get(key) ?? { elements: [], size: 0 };
    group.elements.push(element);
    group.size += element.length + 1;
    this.#open.delete(key);
    this.#open.set(key, group); // the last one touched
    if (this.#open.size > MAX_OPEN_GROUPS) closed.push(this.#close(this.#open.keys().next().value!));
    return closed;
  }

  finish(): ElementGroup[] {
    return [...this.#open.keys()].map(key => this.#close(key));
  }

  /** Wipe what is still held, when the reader stops early. */
  drop(): void {
    for (const { elements } of this.#open.values()) for (const element of elements) element.fill(0);
    this.#open.clear();
  }

  #close(key: string): ElementGroup {
    const part = (this.#parts.get(key) ?? 0) + 1;
    this.#parts.set(key, part);
    const { elements } = this.#open.get(key)!;
    this.#open.delete(key);
    return { key, part, elements };
  }
}

/** `{<head>"<list>":[<elements>]}` from original bytes. `elements` are wiped. */
export function joinElements(head: readonly (readonly [string, Buffer])[], list: string, elements: readonly Buffer[]): Buffer {
  const parts: Buffer[] = [Buffer.from('{')];
  for (const [name, bytes] of head) parts.push(Buffer.from(`${JSON.stringify(name)}:`), bytes, Buffer.from(','));
  parts.push(Buffer.from(`${JSON.stringify(list)}:[`));
  elements.forEach((element, i) => parts.push(...(i > 0 ? [Buffer.from(',\n')] : []), element));
  parts.push(Buffer.from(']}'));
  const all = Buffer.concat(parts);
  for (const element of elements) element.fill(0);
  return all;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** `14 March 2024`, or `March 2024` for a month. */
export function dayInWords(day: string): string {
  const [year, month, date] = day.split('-');
  return `${date === undefined ? '' : `${Number(date)} `}${MONTHS[Number(month) - 1]} ${year}`;
}

const EARLIEST = Date.UTC(1990, 0, 1);
const LATEST = Date.UTC(2100, 0, 1);

/** `YYYY-MM-DDTHH:MM:SSZ`, or undefined when the number is no time between 1990 and 2100. */
export function instantOf(ms: number): string | undefined {
  return ms >= EARLIEST && ms < LATEST ? `${new Date(ms).toISOString().slice(0, 19)}Z` : undefined;
}
