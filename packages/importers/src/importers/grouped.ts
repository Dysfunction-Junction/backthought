/**
 * @file importers/grouped.ts
 * What the importers of long lists share (A-77): the list of a file, grouped by day or month, as items. An element that
 * cannot be stored is counted as an error and the import goes on. A message never quotes an element.
 */
import { isUtf8 } from 'node:buffer';
import type { Buffer } from 'node:buffer';
import { Readable } from 'node:stream';
import type { ArchiveEntry, ItemErrorCode, RawItem, SplitOptions } from '../types.js';
import { DEFAULT_MAX_ITEM_BYTES } from '../defaults.js';
import { ElementGroups, readJsonList } from '../json-list.js';
import type { ElementGroup } from '../json-list.js';
import { isJsonValue } from '../json-scan.js';
import { ItemSkipError } from './errors.js';

/** The longest list element. The search text of an item ends at 1 MiB too, and larger ones cost much memory on Linux. */
export const MAX_ELEMENT_BYTES = 1024 * 1024;

/** `parts` as a stream that owns each of them until it is read. Destroyed before that, it wipes the rest. */
function ownedStream(parts: readonly Buffer[]): Readable {
  let next = 0;
  return new Readable({
    objectMode: true,
    highWaterMark: 1,
    read() {
      this.push(next < parts.length ? parts[next++]! : null);
    },
    destroy(error, callback) {
      const waiting = this.readableEnded ? 0 : this.readableLength; // pushed, and not read by anyone
      for (const part of parts.slice(Math.max(0, next - waiting))) part.fill(0);
      callback(error);
    },
  });
}

export interface GroupedSource {
  readonly source: string;
  readonly list: string;
  readonly mime: string;
  readonly tags: string[];
  /** The time of one element, `YYYY-MM-DDTHH:MM:SSZ`. */
  timeOf(element: Buffer): string | undefined;
  /** How much of the time names the group: 10 characters for a day, 7 for a month. Without a time it is `undated`. */
  readonly keyLength: number;
  /** The item of one group, as buffers that the pipeline wipes (R31-9). */
  itemOf(group: ElementGroup): { parts: Buffer[]; path: string; sourceTs?: string };
}

export interface ListSource {
  readonly source: string;
  readonly list: string;
  /** See `JsonListOptions.root`. */
  readonly root?: boolean;
  readonly maxElementBytes: number;
}

export interface ListElement {
  /** The original bytes: one JSON value in UTF-8. BORROWED, as in `JsonListPart`. */
  readonly bytes: Buffer;
  /** Count this element as an error instead. */
  refuse(code: ItemErrorCode, reason: string): void;
}

/** The good elements of a list. `files`: its parts, in order. One broken part does not hide the next one. */
export async function* listElements(files: readonly ArchiveEntry[], source: ListSource, options?: SplitOptions): AsyncGenerator<ListElement> {
  const limit = Math.min(source.maxElementBytes, options?.maxItemBytes ?? DEFAULT_MAX_ITEM_BYTES);
  const refuse = (entry: ArchiveEntry, code: ItemErrorCode, number: number, reason: string, observedBytes?: number): void => {
    const info = {
      code, source: source.source, entryPath: entry.path, itemPath: `${entry.path}:${number}`, message: `${entry.path}, entry ${number}: ${reason}`,
      ...(observedBytes !== undefined ? { limitBytes: limit, observedBytes } : {}),
    };
    if (options?.onItemError === undefined) throw new ItemSkipError(info);
    options.onItemError(info);
  };
  for (const entry of files) {
    let number = 0;
    let lists = false;
    for await (const part of readJsonList(entry.open(), { list: source.list, root: source.root === true, maxElementBytes: limit })) {
      if (part.kind === 'list') {
        lists = true;
      } else if (part.kind === 'broken') {
        lists = true;
        refuse(entry, 'LIST_BROKEN', number + 1, 'The file is damaged or is not complete from here on. What stands before it was read.');
      } else if (part.kind === 'too-long') {
        number++;
        refuse(entry, 'ENTRY_TOO_LONG', number, `The entry is longer than ${limit} bytes.`, part.size);
      } else if (part.kind === 'element') {
        number++;
        const at = number;
        if (!isUtf8(part.bytes) || !isJsonValue(part.bytes)) refuse(entry, 'ENTRY_NOT_JSON', at, 'The entry is not JSON in UTF-8.');
        else yield { bytes: part.bytes, refuse: (code, reason) => refuse(entry, code, at, reason) };
      }
    }
    if (!lists) refuse(entry, 'LIST_MISSING', 0, `The file has no list "${source.list}".`);
  }
}

export async function* splitGrouped(files: readonly ArchiveEntry[], source: GroupedSource, options?: SplitOptions): AsyncGenerator<RawItem> {
  const groups = new ElementGroups();
  function* items(closed: readonly ElementGroup[]): Generator<RawItem> {
    let handedOver = 0;
    try {
      for (const group of closed) {
        const { parts, path, sourceTs } = source.itemOf(group);
        const stream = ownedStream(parts);
        handedOver++;
        let resumed = false;
        try {
          yield { bytes: stream, bytesHandedOver: true, path, mime: source.mime, ...(sourceTs !== undefined ? { sourceTs } : {}), tags: source.tags };
          resumed = true;
        } finally {
          if (!resumed) stream.destroy();
        }
      }
    } finally {
      for (const { elements } of closed.slice(handedOver)) elements.fill(0); // the reader stopped before these
    }
  }
  try {
    for await (const { bytes } of listElements(files, { source: source.source, list: source.list, maxElementBytes: MAX_ELEMENT_BYTES }, options)) {
      const time = source.timeOf(bytes);
      yield* items(groups.add(time?.slice(0, source.keyLength) ?? 'undated', bytes, time));
    }
    yield* items(groups.finish());
  } finally {
    groups.drop();
  }
}
