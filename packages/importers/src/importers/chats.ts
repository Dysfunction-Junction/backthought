/**
 * @file importers/chats.ts
 * What the chats of ChatGPT and Claude share (A-80). Both exports hold `conversations.json`, a list with one entry for
 * each chat. One item is one chat with its original bytes, and its path is the chat's own id. So a later export, in
 * which the chat is longer, gives a new version of the same item (A-78), and only the newest one is listed.
 *
 * Both apps use the same file name, so the person chooses the app. An entry of another kind is refused.
 */
import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import type { ArchiveEntry, Importer, RawItem, SplitOptions } from '../types.js';
import { cutLine, describeText } from '../describe.js';
import { objectFields, stringOf, stringPieces } from '../json-scan.js';
import type { JsonSpan } from '../json-scan.js';
import { ownedCopyStream } from './calendar.js';
import { listElements } from './grouped.js';

/** = the largest item whose text is read (`MAX_DERIVE_BYTES` of the command line). */
export const MAX_CHAT_BYTES = 8 * 1024 * 1024;
/**
 * A hostile chat of 8 MiB can hold a million empty messages, and a list of them would not fit in the worker. A real
 * message takes more than 300 bytes in both exports, so a real chat of 8 MiB has fewer than 28,000.
 */
export const MAX_CHAT_MESSAGES = 50_000;
/** Large ChatGPT exports are split into `conversations-000.json` and so on. */
const CHAT_FILE = /(?:^|\/)conversations(?:-\d{1,6})?\.json$/u;
const ID = /^[A-Za-z0-9._:-]{1,200}$/u;
const MAX_TITLE_CHARS = 200; // keeps the date line inside the first piece of the index
const PIECE_BYTES = 64 * 1024;

export type Fields<Name extends string> = Partial<Record<Name, JsonSpan>>;

/** The fields of the object in `span`, as spans of `bytes`. Anything else has none. */
export function fieldsAt<Name extends string>(bytes: Buffer, span: JsonSpan | undefined, wanted: readonly Name[]): Fields<Name> {
  if (span === undefined || bytes[span.start] !== 0x7b) return {};
  const found = objectFields(bytes.subarray(span.start, span.end), wanted);
  for (const name of wanted) {
    const inner = found[name];
    if (inner !== undefined) found[name] = { start: inner.start + span.start, end: inner.end + span.start };
  }
  return found;
}

/** A short string, such as an id, a name or a type. A longer one is not decoded. */
export function shortText(bytes: Buffer, span: JsonSpan | undefined, limit = 1_000): string {
  return span === undefined || span.end - span.start > limit * 12 + 2 ? '' : stringOf(bytes, span) ?? '';
}

/** A text of any length, in pieces. Anything that is no string has none. */
export function pieces(bytes: Buffer, span: JsonSpan | undefined): Iterable<string> {
  return span !== undefined && bytes[span.start] === 0x22 ? stringPieces(bytes, span, PIECE_BYTES) : [];
}

export interface ChatMessage {
  readonly who: string;
  readonly time?: string;
  /** The parts of the message: each starts on its own line. A plain array is a label that stands for something, such as `[picture]`. */
  readonly parts: Iterable<Iterable<string>>;
  /** A line above the first message with this heading, when other messages stand before it. */
  readonly heading?: string;
}

/** The messages as text. One without any text is left out. */
export function* chatBody(messages: Iterable<ChatMessage>): Generator<string> {
  let gap = '';
  let above: string | undefined;
  for (const { who, time, parts, heading } of messages) {
    let before = `${gap}${heading === undefined || heading === above || gap === '' ? '' : `${heading}\n\n`}${time === undefined ? '' : `${time.slice(0, 10)} ${time.slice(11, 16)} `}${who}: `;
    for (const part of parts) {
      let blank = true;
      for (const piece of part) {
        if (blank && !piece.trim()) continue;
        if (blank) yield before;
        blank = false;
        yield piece;
      }
      if (!blank) {
        before = '\n';
        gap = '\n\n';
        above = heading;
      }
    }
  }
}

export interface ChatHead {
  readonly id: string;
  readonly title: string;
  readonly started?: string;
  readonly changed?: string;
}

export function describeChat(app: string, head: ChatHead, body: Iterable<string>): string {
  const { started, changed } = head;
  return describeText({
    title: cutLine(head.title, MAX_TITLE_CHARS) || `${app} chat without a name`,
    ...(started !== undefined ? { date: started } : {}),
    fields: [['App', app], ['Last change', changed === undefined || changed === started ? '' : `${changed.slice(0, 10)} ${changed.slice(11, 16)}`], ['Times', started === undefined ? '' : 'UTC']],
    body,
  });
}

/** True when a message has words. Labels do not count. */
function hasWords(messages: Iterable<ChatMessage>): boolean {
  for (const { parts } of messages) {
    for (const part of parts) {
      if (Array.isArray(part)) continue;
      for (const piece of part) if (piece.trim()) return true;
    }
  }
  return false;
}

/**
 * The path of a chat, which decides what it replaces (A-78). A chat without any words has a path of its own: an export
 * that lost the messages of a chat must not hide the version that has them.
 */
function pathOf(head: ChatHead, bytes: Buffer, words: boolean): string {
  if (!ID.test(head.id)) return `no-id/${createHash('sha256').update(bytes).digest('hex').slice(0, 32)}`;
  return words ? head.id : `empty/${head.id}`;
}

/** `headOf`: undefined when the entry is no chat of this app. `messagesOf`: its messages, read only as far as they are asked for. */
export function chatImporter<Head extends ChatHead>(
  app: string, id: string, mime: string, headOf: (bytes: Buffer) => Head | undefined, messagesOf: (bytes: Buffer, head: Head) => Iterable<ChatMessage>,
): Importer {
  return {
    id,
    matches: (entry: ArchiveEntry) => CHAT_FILE.test(entry.path) && !/(?:^|\/)__MACOSX\//u.test(entry.path),
    async *split(entry: ArchiveEntry, options?: SplitOptions): AsyncIterable<RawItem> {
      for await (const { bytes, refuse } of listElements([entry], { source: id, list: 'conversations', root: true, maxElementBytes: MAX_CHAT_BYTES }, options)) {
        const head = bytes[0] === 0x7b ? headOf(bytes) : undefined;
        if (head === undefined) {
          refuse('ENTRY_OTHER_KIND', `The entry is no chat from ${app}.`);
          continue;
        }
        const path = pathOf(head, bytes, hasWords(messagesOf(bytes, head)));
        const stream = ownedCopyStream(Buffer.from(bytes)); // the bytes belong to the archive
        let resumed = false;
        try {
          yield {
            bytes: stream,
            bytesHandedOver: true,
            path,
            mime,
            ...(head.started !== undefined ? { sourceTs: head.started } : {}),
            tags: ['chats'],
          };
          resumed = true;
        } finally {
          if (!resumed) stream.destroy();
        }
      }
    },
  };
}
