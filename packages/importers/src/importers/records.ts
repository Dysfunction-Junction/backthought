/**
 * @file importers/records.ts
 * The BackThought records file, version 1 (A-72; the format is in docs/USER_GUIDE.md): a zip with files
 * `backthought-records/v1/<category>/<any name>.jsonl`, one JSON object per line.
 *
 * One line is one item, and the item's bytes are exactly the line's bytes without the line end. A line that breaks a
 * rule is counted as an error and the import goes on. An error message never quotes the line.
 *
 * Memory: a line is dropped as soon as it passes the limit, before the rest of it is read. The check of a line builds
 * only its small fields (`json-scan.ts`).
 */
import { Buffer, isUtf8 } from 'node:buffer';
import type { ArchiveEntry, Importer, ItemErrorCode, RawItem, SplitOptions } from '../types.js';
import { DEFAULT_MAX_ITEM_BYTES, normalizeTimestamp } from '../defaults.js';
import { dayTimestamp, describeText } from '../describe.js';
import { arrayElements, objectFields, parseSpan, stringOf, stringPieces } from '../json-scan.js';
import type { JsonSpan } from '../json-scan.js';
import { ownedCopyStream } from './calendar.js';
import { ItemSkipError } from './errors.js';

export const RECORD_CATEGORIES = ['messages', 'calls', 'notes', 'browsing', 'contacts', 'documents', 'other'] as const;
export type RecordCategory = (typeof RECORD_CATEGORIES)[number];

export const RECORD_MIME = 'application/vnd.backthought.record+json';
/** The longest line, without its line end. */
export const MAX_RECORD_LINE_BYTES = 8 * 1024 * 1024;

const FIELDS = ['v', 'id', 'title', 'time', 'origin', 'people', 'sensitivity', 'text'] as const;
const ID = /^[A-Za-z0-9._:-]{1,200}$/u;
const TIME = /^\d{4}-\d\d-\d\d(?:T\d\d:\d\d:\d\dZ)?$/u;
const LINE_BREAK = /[\n\v\f\r\u0085\u2028\u2029]/u;
const TIERS: ReadonlySet<unknown> = new Set(['public', 'personal', 'private', 'clinical', 'child', 'secret']);
const MAX_PEOPLE = 50;

interface RecordHead {
  id: string;
  title: string;
  time?: string;
  origin?: string;
  people: string[];
  sensitivity?: string;
  text: JsonSpan;
}

/** At most `limit` characters (code points). The first test keeps the count away from a very long string. */
function within(value: string, limit: number): boolean {
  return value.length <= limit * 2 && [...value].length <= limit;
}

class BadField extends Error {}

/** Read and check one line. Throws `JsonScanError` (not one JSON object) or `BadField` (its message names the field). */
function readRecord(line: Buffer): RecordHead {
  const spans = objectFields(line, FIELDS);
  const bad = (field: string) => new BadField(`The field "${field}" is missing or breaks a rule of the format.`);
  // A field that is much longer than its limit is refused before it is decoded: one character takes at most 12 bytes
  // (two \uXXXX escapes).
  const short = (name: 'id' | 'title' | 'time' | 'origin' | 'sensitivity', limit: number): string | undefined => {
    const span = spans[name];
    if (span === undefined) return undefined;
    const value = span.end - span.start <= limit * 12 + 2 ? stringOf(line, span) : undefined;
    if (value === undefined || !within(value, limit)) throw bad(name);
    return value;
  };
  if (spans.v === undefined || spans.v.end - spans.v.start > 32 || parseSpan(line, spans.v) !== 1) throw bad('v');
  const id = short('id', 200);
  if (id === undefined || !ID.test(id)) throw bad('id');
  const title = short('title', 300);
  if (!title || LINE_BREAK.test(title)) throw bad('title');
  const time = short('time', 20);
  if (time !== undefined && (!TIME.test(time) || normalizeTimestamp(time) === undefined)) throw bad('time');
  const origin = short('origin', 100);
  if (origin !== undefined && LINE_BREAK.test(origin)) throw bad('origin');
  const sensitivity = short('sensitivity', 16);
  if (sensitivity !== undefined && !TIERS.has(sensitivity)) throw bad('sensitivity');
  const people: string[] = [];
  if (spans.people !== undefined) {
    const elements = arrayElements(line, spans.people);
    if (elements === undefined) throw bad('people');
    for (const span of elements) {
      const name = span.end - span.start <= 200 * 12 + 2 ? stringOf(line, span) : undefined;
      if (name === undefined || !within(name, 200) || people.length === MAX_PEOPLE) throw bad('people');
      people.push(name);
    }
  }
  if (spans.text === undefined || line[spans.text.start] !== 0x22) throw bad('text');
  return {
    id, title, people, text: spans.text,
    ...(time !== undefined ? { time } : {}),
    ...(origin !== undefined ? { origin } : {}),
    ...(sensitivity !== undefined ? { sensitivity } : {}),
  };
}

/** The searchable text of one stored record. Throws when the bytes are not a record. */
export function formatRecord(line: Buffer): string {
  const record = readRecord(line);
  return describeText({
    title: record.title,
    ...(record.time !== undefined ? { date: record.time } : {}),
    fields: [['People', record.people.join(', ')], ['Origin', record.origin ?? '']],
    body: stringPieces(line, record.text, 64 * 1024),
  });
}

/**
 * One line of the entry: its bytes without the line end, or undefined when it is longer than `limit`.
 *
 * The start of a line that goes on in the next chunk waits in ONE buffer, which is used again for the next line. As a
 * list of small pieces, long lines left so many holes in the memory on Linux that the peak differed by 50 MiB.
 */
export async function* lines(entry: ArchiveEntry, limit: number): AsyncGenerator<{ line?: Buffer; bytes: number }> {
  let kept = Buffer.alloc(0);
  let size = 0; // of the line so far, also when it is too long to keep
  const keep = (part: Buffer): void => {
    const end = size + part.length;
    if (end <= limit) {
      if (end > kept.length) {
        const larger = Buffer.alloc(Math.min(Math.max(end, kept.length * 2), limit));
        kept.copy(larger, 0, 0, size);
        kept.fill(0);
        kept = larger;
      }
      part.copy(kept, size);
    }
    size = end;
  };
  const take = (last: Buffer): { line?: Buffer; bytes: number } => {
    const bytes = size + last.length;
    // The chunks belong to the archive. The line is always a copy that the item owns (A-49).
    const line = bytes > limit ? undefined : Buffer.concat([kept.subarray(0, size), last], bytes);
    kept.fill(0, 0, Math.min(size, kept.length));
    size = 0;
    return { ...(line !== undefined ? { line } : {}), bytes };
  };
  try {
    for await (const raw of entry.open()) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
      let start = 0;
      for (let end = chunk.indexOf(0x0a); end !== -1; end = chunk.indexOf(0x0a, start)) {
        yield take(chunk.subarray(start, end));
        start = end + 1;
      }
      if (start < chunk.length) keep(chunk.subarray(start));
    }
    if (size > 0) yield take(Buffer.alloc(0)); // the last line may have no line end
  } finally {
    kept.fill(0); // the file failed, or the reader stopped
  }
}

export function recordsSourceId(category: RecordCategory): string {
  return `records/${category}`;
}

export function recordsImporter(category: RecordCategory): Importer {
  const id = recordsSourceId(category);
  const folder = `backthought-records/v1/${category}/`;
  return {
    id,
    matches(entry: ArchiveEntry): boolean {
      return entry.path.startsWith(folder) && /^[^/]+\.jsonl$/u.test(entry.path.slice(folder.length));
    },
    async *split(entry: ArchiveEntry, options?: SplitOptions): AsyncIterable<RawItem> {
      const limit = Math.min(MAX_RECORD_LINE_BYTES, options?.maxItemBytes ?? DEFAULT_MAX_ITEM_BYTES);
      let number = 0;
      const refuse = (code: ItemErrorCode, reason: string, observedBytes?: number): void => {
        const itemPath = `${entry.path}:${number}`;
        const info = {
          code, source: id, entryPath: entry.path, itemPath, message: `Line ${number} of ${entry.path}: ${reason}`,
          ...(observedBytes !== undefined ? { limitBytes: limit, observedBytes } : {}),
        };
        if (options?.onItemError === undefined) throw new ItemSkipError(info);
        options.onItemError(info);
      };
      for await (const { line, bytes } of lines(entry, limit)) {
        number++;
        if (line === undefined) {
          refuse('RECORD_TOO_LONG', `The line is longer than ${limit} bytes.`, bytes);
          continue;
        }
        let record: RecordHead;
        try {
          if (!isUtf8(line)) throw new Error('not UTF-8');
          record = readRecord(line);
        } catch (error) {
          line.fill(0);
          if (error instanceof BadField) refuse('RECORD_BAD_FIELD', error.message);
          else refuse('RECORD_NOT_JSON', 'The line is not one JSON object in UTF-8.');
          continue;
        }
        const stream = ownedCopyStream(line);
        let resumed = false;
        try {
          yield {
            bytes: stream,
            bytesHandedOver: true,
            path: `${category}/${record.id}`,
            mime: RECORD_MIME,
            sourceTs: record.time?.length === 10 ? dayTimestamp(record.time) : record.time,
            // A tag of an archive can only raise the level (P-1 fix round 2, C3). `public` can raise nothing.
            tags: record.sensitivity === undefined || record.sensitivity === 'public' ? [category] : [category, `sensitivity:${record.sensitivity}`],
          };
          resumed = true;
        } finally {
          if (!resumed) stream.destroy();
        }
      }
    },
  };
}

export const recordsImporters: readonly Importer[] = Object.freeze(RECORD_CATEGORIES.map(recordsImporter));
