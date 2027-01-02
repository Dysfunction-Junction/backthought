/**
 * @file importers/google-account.ts
 * The files that `packages/connect` writes for a connected Google account (A-82). One zip for each run:
 *
 *     backthought-account/v1/google/<account>/calendar.jsonl    {"calendar":"<hash>","event":{...},"name":"..."}
 *     backthought-account/v1/google/<account>/contacts.jsonl    the contact as Google sent it
 *     backthought-account/v1/google/<account>/mail/<id>.eml     the mail as it was sent
 *     backthought-account/v1/google/<account>/mail.jsonl        {"date":"...","id":"...","labels":["..."]}
 *
 * `<account>` and `<hash>` are 32 hexadecimal digits of a SHA-256, so no address stands in a path. One item is one
 * event, contact or mail, named by Google's own id. So a later file with the same id gives a new version of the same item
 * (A-78). An item holds the provider's own data only: the name of a calendar and the labels of a mail become tags,
 * because a new name must not make a new version of everything.
 *
 * The path of every item starts with the account. Google's ids of contacts and mails are only unique inside one account.
 * A shared calendar has one id for everybody, but two accounts can see different parts of its events, and the poorer
 * view must not hide the richer one.
 *
 * `changed_at` in the stored event is when Google says that the event or contact was changed last. The newest version of
 * an item is the one with the latest time, also when an older file is imported after a newer one (`versionOrder`).
 */
import { createHash } from 'node:crypto';
import { Buffer, isUtf8 } from 'node:buffer';
import type { Archive, ArchiveEntry, Importer, ItemErrorCode, RawItem, SplitOptions } from '../types.js';
import { DEFAULT_MAX_ITEM_BYTES, normalizeTimestamp, uniqueSorted } from '../defaults.js';
import { cutLine, dayTimestamp, describeText } from '../describe.js';
import { arrayElements, stringOf } from '../json-scan.js';
import type { JsonSpan } from '../json-scan.js';
import { ownedCopyStream } from './calendar.js';
import { fieldsAt, pieces, shortText } from './chats.js';
import { ItemSkipError } from './errors.js';
import { findHeaderEnd, MAX_HEADER_PEEK_BYTES, parseHeaderMetadata } from './mail.js';
import { lines, MAX_RECORD_LINE_BYTES } from './records.js';

export const ACCOUNT_CALENDAR_SOURCE_ID = 'google-account/calendar';
export const ACCOUNT_CONTACTS_SOURCE_ID = 'google-account/contacts';
export const ACCOUNT_MAIL_SOURCE_ID = 'google-account/mail';
export const ACCOUNT_EVENT_MIME = 'application/vnd.backthought.google-event+json';
export const ACCOUNT_CONTACT_MIME = 'application/vnd.backthought.google-contact+json';

const FILE = /^backthought-account\/v1\/google\/([0-9a-f]{32})\/(calendar\.jsonl|contacts\.jsonl|mail\.jsonl|mail\/([A-Za-z0-9_-]{1,64})\.eml)$/u;
const HASH = /^[0-9a-f]{32}$/u;
const CONTACT_ID = /^people\/([A-Za-z0-9_-]{1,200})$/u;
const SIMPLE_ID = /^[A-Za-z0-9_-]{1,200}$/u;
const MAX_ID_CHARS = 1_100; // Google allows 1,024 for an event
const MAX_MAIL_LIST_BYTES = 4 * 1024 * 1024;
const MAX_LABELS = 100;
/** More entries of one list (people of an event, numbers of a contact) are stored, and not searched. */
const MAX_LIST = 200;
const MAX_FIELD_CHARS = 1_000;
const MAX_TITLE_CHARS = 200; // keeps the date line inside the first piece of the index

const whole = (bytes: Buffer): JsonSpan => ({ start: 0, end: bytes.length });
const field = (bytes: Buffer, span: JsonSpan | undefined): string => cutLine(shortText(bytes, span, 4 * MAX_FIELD_CHARS), MAX_FIELD_CHARS);

/** The objects of a list, as far as they are read. */
function* listOf(bytes: Buffer, span: JsonSpan | undefined): Generator<JsonSpan> {
  let count = 0;
  for (const element of (span && arrayElements(bytes, span)) ?? []) {
    if (++count > MAX_LIST) return;
    yield element;
  }
}

/** The first field with a text of each object of a list. */
function textsOf(bytes: Buffer, span: JsonSpan | undefined, ...names: readonly string[]): string[] {
  const found: string[] = [];
  for (const element of listOf(bytes, span)) {
    const spans = fieldsAt(bytes, element, names);
    const text = names.map(name => field(bytes, spans[name])).find(Boolean);
    if (text) found.push(text);
  }
  return found;
}

// --- Calendar ---

interface EventTime { readonly day?: string; readonly instant?: string }

function timeOf(bytes: Buffer, span: JsonSpan | undefined): EventTime {
  const { date, dateTime } = fieldsAt(bytes, span, ['date', 'dateTime']);
  const instant = normalizeTimestamp(shortText(bytes, dateTime, 64));
  if (instant !== undefined) return { instant };
  const day = shortText(bytes, date, 10);
  return /^\d{4}-\d\d-\d\d$/u.test(day) && normalizeTimestamp(day) !== undefined ? { day } : {};
}

const inWords = (instant: string): string => `${instant.slice(0, 10)} ${instant.slice(11, 16)}`;

/** Google's end of an event with whole days is the day after it. Shown is the last day, when it is another one. */
function endOf(start: EventTime, end: EventTime): string {
  if (end.instant !== undefined) return inWords(end.instant);
  if (end.day === undefined) return '';
  const date = new Date(`${end.day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  const last = date.toISOString().slice(0, 10);
  return start.day === undefined || last <= start.day ? '' : last;
}

function personOf(bytes: Buffer, span: JsonSpan | undefined): string {
  const { displayName, email } = fieldsAt(bytes, span, ['displayName', 'email']);
  const [name, address] = [field(bytes, displayName), field(bytes, email)];
  return name && address ? `${name} <${address}>` : name || address;
}

/** The searchable text of one stored event. */
export function formatAccountEvent(bytes: Buffer): string {
  const spans = fieldsAt(bytes, whole(bytes), ['summary', 'start', 'end', 'location', 'organizer', 'attendees', 'recurrence', 'hangoutLink', 'description']);
  const start = timeOf(bytes, spans.start);
  const date = start.instant ?? start.day;
  const repeats: string[] = [];
  for (const rule of listOf(bytes, spans.recurrence)) repeats.push(field(bytes, rule));
  return describeText({
    title: cutLine(field(bytes, spans.summary), MAX_TITLE_CHARS) || 'Event without a name',
    ...(date !== undefined ? { date } : {}),
    fields: [
      ['End', endOf(start, timeOf(bytes, spans.end))],
      ['Times', start.instant === undefined ? '' : 'UTC'],
      ['Repeats', repeats.filter(Boolean).join('; ')],
      ['Location', field(bytes, spans.location)],
      ['Organizer', personOf(bytes, spans.organizer)],
      ['People', [...listOf(bytes, spans.attendees)].map(span => personOf(bytes, span)).filter(Boolean).join(', ')],
      ['Link', field(bytes, spans.hangoutLink)],
    ],
    body: pieces(bytes, spans.description),
  });
}

// --- Contacts ---

/** The searchable text of one stored contact. */
export function formatAccountContact(bytes: Buffer): string {
  const spans = fieldsAt(bytes, whole(bytes), [
    'names', 'nicknames', 'organizations', 'phoneNumbers', 'emailAddresses', 'addresses', 'birthdays', 'relations', 'urls', 'biographies',
  ]);
  const names = textsOf(bytes, spans.names, 'displayName', 'unstructuredName');
  const phones = textsOf(bytes, spans.phoneNumbers, 'value', 'canonicalForm');
  const mails = textsOf(bytes, spans.emailAddresses, 'value');
  const jobs = [...listOf(bytes, spans.organizations)].map(span => {
    const { title, name } = fieldsAt(bytes, span, ['title', 'name']);
    return [field(bytes, title), field(bytes, name)].filter(Boolean).join(', ');
  }).filter(Boolean);
  const birthdays = [...listOf(bytes, spans.birthdays)].map(span => {
    const { date, text } = fieldsAt(bytes, span, ['date', 'text']);
    const parts = fieldsAt(bytes, date, ['year', 'month', 'day']);
    const number = (part: JsonSpan | undefined): string => {
      const digits = part === undefined || part.end - part.start > 4 ? '' : bytes.toString('latin1', part.start, part.end);
      return /^[1-9]\d{0,3}$/u.test(digits) ? digits.padStart(2, '0') : '';
    };
    const [year, month, day] = [number(parts.year), number(parts.month), number(parts.day)];
    return month && day ? [year, month, day].filter(Boolean).join('-') : field(bytes, text);
  }).filter(Boolean);
  return describeText({
    title: cutLine(names[0] ?? jobs[0] ?? mails[0] ?? phones[0] ?? '', MAX_TITLE_CHARS) || 'Contact without a name',
    fields: [
      ['Other names', [...names.slice(1), ...textsOf(bytes, spans.nicknames, 'value')].join(', ')],
      ['Work', jobs.join('; ')],
      ['Phone', phones.join(', ')],
      ['Email', mails.join(', ')],
      ['Address', textsOf(bytes, spans.addresses, 'formattedValue').join('; ')],
      ['Birthday', birthdays.join(', ')],
      ['Related', textsOf(bytes, spans.relations, 'person').join(', ')],
      ['Links', textsOf(bytes, spans.urls, 'value').join(' ')],
    ],
    body: (function* notes() {
      let gap = '';
      for (const element of listOf(bytes, spans.biographies)) {
        for (const piece of pieces(bytes, fieldsAt(bytes, element, ['value']).value)) {
          yield gap + piece;
          gap = '';
        }
        gap = '\n\n';
      }
    })(),
  });
}

/** When the person last changed the contact, like the date of a contact in an export from Google. */
function changedAt(bytes: Buffer, metadata: JsonSpan | undefined): string | undefined {
  let latest: string | undefined;
  for (const source of listOf(bytes, fieldsAt(bytes, metadata, ['sources']).sources)) {
    const time = normalizeTimestamp(shortText(bytes, fieldsAt(bytes, source, ['updateTime']).updateTime, 64));
    if (time !== undefined && (latest === undefined || time > latest)) latest = time;
  }
  return latest;
}

// --- The files with one JSON object in each line ---

interface LineItem { readonly span: JsonSpan; readonly path: string; readonly sourceTs?: string; readonly tags: string[]; readonly meta?: { readonly changed_at: string } }

const changed = (time: string | undefined): Pick<LineItem, 'meta'> => (time === undefined ? {} : { meta: { changed_at: time } });

type Refuse = (code: ItemErrorCode, number: number, reason: string, observedBytes?: number) => void;

function refuser(source: string, entry: ArchiveEntry, limit: number, options: SplitOptions | undefined): Refuse {
  return (code, number, reason, observedBytes) => {
    const info = {
      code, source, entryPath: entry.path, itemPath: `${entry.path}:${number}`, message: `Line ${number} of ${entry.path}: ${reason}`,
      ...(observedBytes !== undefined ? { limitBytes: limit, observedBytes } : {}),
    };
    if (options?.onItemError === undefined) throw new ItemSkipError(info);
    options.onItemError(info);
  };
}

/** The good lines of an entry. `read` returns undefined when a field that is needed is missing or not valid. */
async function* goodLines<Found>(entry: ArchiveEntry, limit: number, refuse: Refuse, read: (line: Buffer) => Found | undefined): AsyncGenerator<{ line: Buffer; found: Found }> {
  let number = 0;
  for await (const { line, bytes } of lines(entry, limit)) {
    number++;
    if (line === undefined) {
      refuse('RECORD_TOO_LONG', number, `The line is longer than ${limit} bytes.`, bytes);
      continue;
    }
    let found: Found | undefined;
    try {
      if (!isUtf8(line)) throw new Error('not UTF-8');
      found = read(line);
    } catch {
      line.fill(0);
      refuse('RECORD_NOT_JSON', number, 'The line is not one JSON object in UTF-8.');
      continue;
    }
    if (found === undefined) {
      line.fill(0);
      refuse('RECORD_BAD_FIELD', number, 'A field that is needed is missing or not valid.');
      continue;
    }
    yield { line, found };
  }
}

function lineImporter(id: string, file: string, mime: string, read: (line: Buffer, account: string) => LineItem | undefined): Importer {
  return {
    id,
    matches: entry => FILE.exec(entry.path)?.[2] === file,
    async *split(entry: ArchiveEntry, options?: SplitOptions): AsyncIterable<RawItem> {
      const limit = Math.min(MAX_RECORD_LINE_BYTES, options?.maxItemBytes ?? DEFAULT_MAX_ITEM_BYTES);
      const account = FILE.exec(entry.path)![1]!;
      const refuse = refuser(id, entry, limit, options);
      for await (const { line, found } of goodLines(entry, limit, refuse, bytes => read(bytes, account))) {
        const { span, ...item } = found;
        const own = Buffer.from(line.subarray(span.start, span.end));
        line.fill(0);
        const stream = ownedCopyStream(own);
        let resumed = false;
        try {
          yield { bytes: stream, bytesHandedOver: true, mime, ...item };
          resumed = true;
        } finally {
          if (!resumed) stream.destroy();
        }
      }
    },
  };
}

/** An id of a form that we do not know keeps its item, under the hash of the id. */
const idOf = (id: string): string => (SIMPLE_ID.test(id) ? id : `id-${createHash('sha256').update(id).digest('hex').slice(0, 32)}`);

export const accountCalendarImporter: Importer = lineImporter(ACCOUNT_CALENDAR_SOURCE_ID, 'calendar.jsonl', ACCOUNT_EVENT_MIME, (line, account) => {
  const { calendar, event, name } = fieldsAt(line, whole(line), ['calendar', 'event', 'name']);
  const hash = shortText(line, calendar, 32);
  if (event === undefined || line[event.start] !== 0x7b || !HASH.test(hash)) return undefined;
  const { id, start, updated } = fieldsAt(line, event, ['id', 'start', 'updated']);
  const eventId = shortText(line, id, MAX_ID_CHARS);
  if (!eventId) return undefined;
  const { day, instant } = timeOf(line, start);
  const calendarName = cutLine(shortText(line, name), MAX_TITLE_CHARS).toLowerCase();
  return {
    span: event,
    path: `${account}/${hash}/${idOf(eventId)}`,
    ...(instant !== undefined ? { sourceTs: instant } : day !== undefined ? { sourceTs: dayTimestamp(day) } : {}),
    tags: uniqueSorted(['calendar', ...(calendarName ? [calendarName] : [])]),
    ...changed(normalizeTimestamp(shortText(line, updated, 64))),
  };
});

export const accountContactsImporter: Importer = lineImporter(ACCOUNT_CONTACTS_SOURCE_ID, 'contacts.jsonl', ACCOUNT_CONTACT_MIME, (line, account) => {
  const { resourceName, metadata } = fieldsAt(line, whole(line), ['resourceName', 'metadata']);
  const id = CONTACT_ID.exec(shortText(line, resourceName, 256))?.[1];
  if (id === undefined) return undefined;
  const sourceTs = changedAt(line, metadata);
  return { span: whole(line), path: `${account}/${id}`, ...(sourceTs !== undefined ? { sourceTs } : {}), tags: ['contacts'], ...changed(sourceTs) };
});

// --- Mail ---

interface MailFacts { readonly date?: string; readonly labels: string[] }

/** The list with the labels that belongs to a mail of the same zip. */
const mailLists = new WeakMap<ArchiveEntry, ArchiveEntry>();
const readLists = new WeakMap<ArchiveEntry, Promise<ReadonlyMap<string, MailFacts>>>();

/** The view of an archive in which each mail finds its labels. The entries stay as they are. */
export function accountMailLabels(archive: Archive): Archive {
  const lists = new Map<string, ArchiveEntry>();
  for (const entry of archive.entries) {
    const match = FILE.exec(entry.path);
    if (match?.[2] === 'mail.jsonl') lists.set(match[1]!, entry);
  }
  if (lists.size === 0) return archive;
  for (const entry of archive.entries) {
    const match = FILE.exec(entry.path);
    const list = match?.[3] === undefined ? undefined : lists.get(match[1]!);
    if (list !== undefined) mailLists.set(entry, list);
  }
  return archive;
}

async function readMailList(list: ArchiveEntry, refuse: Refuse): Promise<ReadonlyMap<string, MailFacts>> {
  const found = new Map<string, MailFacts>();
  if (list.size > MAX_MAIL_LIST_BYTES) {
    refuse('RECORD_TOO_LONG', 1, `The list of labels is longer than ${MAX_MAIL_LIST_BYTES} bytes.`, list.size);
    return found;
  }
  for await (const { line, found: facts } of goodLines(list, MAX_RECORD_LINE_BYTES, refuse, bytes => {
    const spans = fieldsAt(bytes, whole(bytes), ['id', 'date', 'labels']);
    const id = shortText(bytes, spans.id, 64);
    if (!id) return undefined;
    const labels: string[] = [];
    for (const span of listOf(bytes, spans.labels)) {
      const label = cutLine(stringOf(bytes, span) ?? '', MAX_TITLE_CHARS).toLowerCase();
      if (label && labels.length < MAX_LABELS) labels.push(label);
    }
    const date = normalizeTimestamp(shortText(bytes, spans.date, 64));
    return { id, labels, ...(date !== undefined ? { date } : {}) };
  })) {
    line.fill(0);
    found.set(facts.id, facts);
  }
  return found;
}

/** The start of a mail, up to the end of its header lines. */
async function headerOf(entry: ArchiveEntry): Promise<Buffer> {
  let head = Buffer.alloc(0);
  for await (const chunk of entry.open()) {
    const longer = Buffer.concat([head, chunk]);
    head.fill(0);
    head = longer;
    if (head.length >= MAX_HEADER_PEEK_BYTES || findHeaderEnd(head) !== -1) break;
  }
  return head;
}

export const accountMailImporter: Importer = {
  id: ACCOUNT_MAIL_SOURCE_ID,
  matches(entry: ArchiveEntry): boolean {
    const match = FILE.exec(entry.path);
    return match?.[2] === 'mail.jsonl' || match?.[3] !== undefined;
  },
  async *split(entry: ArchiveEntry, options?: SplitOptions): AsyncIterable<RawItem> {
    const [, account, , id] = FILE.exec(entry.path)!;
    if (id === undefined) { // the list itself is no item; here its errors are counted, once
      await readMailList(entry, refuser(ACCOUNT_MAIL_SOURCE_ID, entry, MAX_MAIL_LIST_BYTES, options));
      return;
    }
    const list = mailLists.get(entry);
    let facts: MailFacts | undefined;
    if (list !== undefined) {
      if (!readLists.has(list)) readLists.set(list, readMailList(list, () => {}));
      facts = (await readLists.get(list)!).get(id);
    }
    const head = await headerOf(entry);
    const { sourceTs = facts?.date, messageId } = parseHeaderMetadata(head);
    head.fill(0);
    yield {
      bytes: entry.open(),
      path: `${account}/${id}`,
      mime: 'message/rfc822',
      ...(sourceTs !== undefined ? { sourceTs } : {}),
      tags: uniqueSorted(['mail', ...(facts?.labels ?? [])]),
      ...(messageId !== undefined ? { meta: { message_id: messageId } } : {}),
    };
  },
};

export const accountImporters: readonly Importer[] = Object.freeze([accountCalendarImporter, accountContactsImporter, accountMailImporter]);
