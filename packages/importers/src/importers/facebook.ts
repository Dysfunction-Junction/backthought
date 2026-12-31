/**
 * @file importers/facebook.ts
 * The messages of a Facebook export in JSON (A-77):
 * `your_facebook_activity/messages/<folder>/<chat>/message_<n>.json`. One item holds the original messages of one chat
 * and one month (UTC).
 *
 * A long chat is spread over several files, newest first, and a month can begin in one file and end in the next. So
 * `facebookThreads` shows the files of one chat as one entry, before the import starts.
 */
import { Buffer, isUtf8 } from 'node:buffer';
import { Readable } from 'node:stream';
import type { Archive, ArchiveEntry, Importer, RawItem, SplitOptions } from '../types.js';
import { cutLine, describeText } from '../describe.js';
import { dayInWords, instantOf, listParts, readJsonList } from '../json-list.js';
import { arrayElements, isJsonValue, numberOf, objectFields, parseSpan, stringOf } from '../json-scan.js';
import type { JsonSpan } from '../json-scan.js';
import { splitGrouped } from './grouped.js';

export const FACEBOOK_SOURCE_ID = 'facebook/messages';
export const FACEBOOK_MESSAGES_MIME = 'application/vnd.backthought.facebook-messages+json';
/** Case matters: this is the one spelling that Facebook writes. Other apps use `messages/` too, with another first folder. */
const MESSAGE_FILE = /^your_facebook_activity\/messages\/([^/]+\/[^/]+)\/message_(\d{1,6})\.json$/u;
const HEAD = ['participants', 'title', 'thread_path'] as const;

interface ThreadEntry extends ArchiveEntry {
  readonly files: readonly ArchiveEntry[];
}

/** The same archive, with one entry for each chat. */
export function facebookThreads(archive: Archive): Archive {
  const threads = new Map<string, { number: number; entry: ArchiveEntry }[]>();
  const entries: ArchiveEntry[] = [];
  for (const entry of archive.entries) {
    const match = MESSAGE_FILE.exec(entry.path);
    if (match === null) {
      entries.push(entry);
      continue;
    }
    const files = threads.get(match[1]!) ?? [];
    files.push({ number: Number(match[2]), entry });
    threads.set(match[1]!, files);
  }
  for (const found of threads.values()) {
    const files = found.sort((a, b) => a.number - b.number).map(file => file.entry);
    const thread: ThreadEntry = {
      path: files[0]!.path,
      size: files.reduce((sum, file) => sum + file.size, 0),
      compressedSize: files.reduce((sum, file) => sum + file.compressedSize, 0),
      files,
      open: () => Readable.from((async function* all() { for (const file of files) yield* file.open(); })()),
    };
    entries.push(thread);
  }
  return { entries, parts: archive.parts, close: () => archive.close() };
}

/**
 * Facebook writes each byte of a UTF-8 text as one character, so `é` arrives as `Ã©`. A text with only such characters,
 * whose bytes are valid UTF-8, is put right here. The stored bytes keep what Facebook wrote.
 */
export function repairText(text: string): string {
  if (!/[\u0080-\u00ff]/u.test(text) || /[^\u0000-\u00ff]/u.test(text)) return text;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.from(text, 'latin1'));
  } catch {
    return text;
  }
}

const textOf = (bytes: Buffer, span: JsonSpan | undefined): string => repairText(stringOf(bytes, span) ?? '');
const MEDIA = { photos: 'photo', videos: 'video', audio_files: 'audio', gifs: 'GIF', files: 'file', sticker: 'sticker' } as const;
const MAX_NAME_CHARS = 1_000;
const MEDIA_NAMES = Object.keys(MEDIA) as (keyof typeof MEDIA)[];
const MESSAGE_FIELDS = ['sender_name', 'timestamp_ms', 'content', 'share', 'call_duration', 'is_unsent', ...MEDIA_NAMES] as const;

function fieldsOf(element: Buffer): Partial<Record<(typeof MESSAGE_FIELDS)[number], JsonSpan>> {
  return element[0] === 0x7b ? objectFields(element, MESSAGE_FIELDS) : {}; // no object: kept without a date
}

function timeOf(element: Buffer): string | undefined {
  const ms = numberOf(element, fieldsOf(element).timestamp_ms);
  return ms === undefined ? undefined : instantOf(ms);
}

function readMessage(element: Buffer): { time?: string; sender: string; text: string } {
  const spans = fieldsOf(element);
  const time = timeOf(element);
  const parts = [textOf(element, spans.content)];
  if (spans.share !== undefined && element[spans.share.start] === 0x7b) {
    const share = element.subarray(spans.share.start, spans.share.end);
    const { link, share_text: words } = objectFields(share, ['link', 'share_text']);
    for (const text of [textOf(share, words), textOf(share, link)]) if (text && !parts[0]!.includes(text)) parts.push(text);
  }
  for (const name of MEDIA_NAMES) {
    const span = spans[name];
    if (span === undefined) continue;
    const files = arrayElements(element, span);
    let count = files === undefined && element[span.start] === 0x7b ? 1 : 0; // a sticker is one object
    for (const _file of files ?? []) count++;
    if (count > 0) parts.push(`[${count === 1 ? MEDIA[name] : `${count} ${MEDIA[name]}s`}]`);
  }
  const seconds = numberOf(element, spans.call_duration);
  if (seconds !== undefined) parts.push(`[call, ${seconds} s]`);
  if (spans.is_unsent !== undefined && parseSpan(element, spans.is_unsent) === true) parts.push('[message was taken back]');
  return { ...(time !== undefined ? { time } : {}), sender: cutLine(textOf(element, spans.sender_name), MAX_NAME_CHARS), text: parts.filter(Boolean).join(' ') };
}

const MAX_PEOPLE_SHOWN = 50;

/** The searchable text of one stored month of a chat, oldest message first. */
export function formatFacebookMessages(bytes: Buffer): string {
  const spans = objectFields(bytes, [...HEAD, 'messages']);
  const messages = [...arrayElements(bytes, spans.messages!)!].map(span => readMessage(bytes.subarray(span.start, span.end)));
  messages.sort((a, b) => ((a.time ?? '') < (b.time ?? '') ? -1 : Number((a.time ?? '') > (b.time ?? ''))));
  const people = new Set<string>();
  for (const span of (spans.participants && arrayElements(bytes, spans.participants)) ?? []) {
    if (bytes[span.start] !== 0x7b) continue;
    const person = bytes.subarray(span.start, span.end);
    people.add(cutLine(textOf(person, objectFields(person, ['name']).name), MAX_NAME_CHARS));
  }
  for (const { sender } of messages) people.add(sender);
  people.delete('');
  const names = [...people].slice(0, MAX_PEOPLE_SHOWN).join(', ');
  const time = messages.find(message => message.time !== undefined)?.time;
  // A title of the chat can be missing. 200 characters keep the date line inside the first piece of the index.
  const chat = (cutLine(textOf(bytes, spans.title), MAX_NAME_CHARS) || names || 'Facebook chat').slice(0, 200).toWellFormed();
  return describeText({
    title: `${chat}, ${time === undefined ? 'no date' : dayInWords(time.slice(0, 7))}`,
    ...(time !== undefined ? { date: time } : {}),
    fields: [['People', names], ['Times', time === undefined ? '' : 'UTC']],
    body: messages.map(({ time: at, sender, text }) => `${at === undefined ? '' : `${at.slice(0, 10)} ${at.slice(11, 16)} `}${sender || 'Someone'}: ${text}`).join('\n'),
  });
}

/**
 * The fields beside the messages, from the first file that has them. One that is damaged is left out: inside the item it
 * would make all of the chat unreadable. They stand after the messages, so this reads
 * ahead.
 */
async function readHead(files: readonly ArchiveEntry[]): Promise<[string, Buffer][]> {
  const found = new Map<string, Buffer>();
  for (const file of files) {
    for await (const part of readJsonList(file.open(), { list: '', fields: HEAD, maxElementBytes: 0 })) {
      if (part.kind === 'field' && !found.has(part.name) && isUtf8(part.bytes) && isJsonValue(part.bytes)) found.set(part.name, part.bytes);
    }
    if (found.size > 0) break;
  }
  return HEAD.flatMap(name => (found.has(name) ? [[name, found.get(name)!] as [string, Buffer]] : []));
}

export const facebookImporter: Importer = {
  id: FACEBOOK_SOURCE_ID,
  matches: (entry: ArchiveEntry) => MESSAGE_FILE.test(entry.path),
  async *split(entry: ArchiveEntry, options?: SplitOptions): AsyncIterable<RawItem> {
    const files = (entry as Partial<ThreadEntry>).files ?? [entry];
    const thread = MESSAGE_FILE.exec(entry.path)![1]!;
    const head = await readHead(files);
    yield* splitGrouped(files, {
      source: FACEBOOK_SOURCE_ID,
      list: 'messages',
      mime: FACEBOOK_MESSAGES_MIME,
      tags: ['messages'],
      timeOf,
      keyLength: 7,
      itemOf: ({ key, part, elements, first }) => ({
        parts: listParts(head, 'messages', elements),
        path: `${thread}/${key}${part === 1 ? '' : `/${part}`}`,
        ...(first !== undefined ? { sourceTs: first } : {}),
      }),
    }, options);
  },
};
