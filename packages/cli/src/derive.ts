/**
 * Search text for imported items (builder's choice, for A-39).
 *
 * The index's default deriver handles `text/plain` only, but imported items are `message/rfc822`, `text/vcard` and
 * `text/calendar`. The importers' Derivers are async; the index's `derive` hook is synchronous. This module adapts the
 * importers' exported SYNCHRONOUS parsers (`parseEmailMessage`, `parseVcard` + `formatContactText`, `parseIcalendar`)
 * and produces the same kind of text lines the async Derivers produce. Every index call of the command line passes
 * the same `projection` (same version), otherwise the index would rebuild or report a stale generation.
 *
 * Memory: at most `MAX_DERIVE_BYTES` of an item's plaintext is copied for parsing; the copy is zeroed afterwards.
 * A larger item (for example a mail with a big attachment) is parsed from its first `MAX_DERIVE_BYTES`, which hold
 * the headers and the leading text parts. For a calendar cut this way, the completed fields of the cut event are kept.
 * The rendered text of one item is at most `MAX_TEXT_BYTES` (UTF-8) for EVERY type (mail, vCard, plain text,
 * calendar): each is rendered into one byte budget, and the chunks the index receives are capped again in total. A
 * calendar is bounded while it is built and names its calendar once, not once per event.
 */
import { Buffer } from 'node:buffer';
import type { DeriveItem, ProjectionOptions } from 'foundry-index';
import type { ParsedCalendarEvent } from 'importers';
import { oneLine, withoutHtml } from './html.ts';

/** Not 1: an index built with the default (plain-text-only) deriver is rebuilt instead of trusted. */
export const DERIVER_VERSION = 2;
export const MAX_DERIVE_BYTES = 8 * 1024 * 1024;
export const MAX_TEXT_BYTES = 1024 * 1024;
const MAX_CHUNKS = 1024;
const CHUNK_CHARS = 800;

export type Parsers = Pick<typeof import('importers'), 'parseEmailMessage' | 'parseVcard' | 'formatContactText' | 'parseIcalendar'
  | 'DESCRIBED_TYPES'>;

/** The importers' synchronous parsers, as the projection and the write-time classifier use them. */
export async function loadParsers(): Promise<Parsers> {
  const { parseEmailMessage, parseVcard, formatContactText, parseIcalendar, DESCRIBED_TYPES } = await import('importers');
  return { parseEmailMessage, parseVcard, formatContactText, parseIcalendar, DESCRIBED_TYPES };
}

/**
 * The search text of one item from its whole plaintext, with the projection's limits: the first
 * `MAX_DERIVE_BYTES` are parsed (`truncated` when the item has more), and the text is at most
 * `MAX_TEXT_BYTES`. The input is read through a view, never copied or changed. The write-time classifier
 * (`classify.ts`) uses this, so it sees the same text the index stores.
 */
export function itemTextOfPlaintext(parsers: Parsers, mime: string | null, plaintext: Uint8Array): string | undefined {
  const take = Math.min(plaintext.byteLength, MAX_DERIVE_BYTES);
  const view = Buffer.from(plaintext.buffer as ArrayBuffer, plaintext.byteOffset, take);
  return itemText(parsers, mime, view, plaintext.byteLength > MAX_DERIVE_BYTES);
}

/** Split text into chunks of at most 800 characters (cut at whitespace when possible), at most 1,024 chunks. */
export function chunkPlainText(text: string): string[] {
  const chunks: string[] = [];
  let rest = text.replace(/\r\n?/gu, '\n').trim();
  while (rest.length > 0 && chunks.length < MAX_CHUNKS) {
    let cut = rest.length;
    if (rest.length > CHUNK_CHARS) {
      const window = rest.slice(0, CHUNK_CHARS);
      const space = Math.max(window.lastIndexOf('\n'), window.lastIndexOf(' '));
      cut = space >= CHUNK_CHARS / 2 ? space : CHUNK_CHARS;
      if (/[\uD800-\uDBFF]/u.test(rest[cut - 1] ?? '')) cut--;
    }
    const chunk = rest.slice(0, cut).trim();
    if (chunk) chunks.push(chunk);
    rest = rest.slice(cut).trimStart();
  }
  return chunks;
}

/** Copy at most `limit` bytes; `truncated` says whether the item had more bytes. */
function copyFrames(frames: Iterable<Uint8Array>, limit = MAX_DERIVE_BYTES): { bytes: Buffer; truncated: boolean } {
  const parts: Buffer[] = [];
  let total = 0;
  let truncated = false;
  for (const frame of frames) {
    if (total >= limit) { // keep iterating so the index can authenticate the rest
      if (frame.length > 0) truncated = true;
      continue;
    }
    const take = Math.min(frame.length, limit - total);
    if (take < frame.length) truncated = true;
    const copy = Buffer.alloc(take);
    copy.set(frame.subarray(0, take));
    parts.push(copy);
    total += take;
  }
  const bytes = Buffer.concat(parts, total);
  for (const part of parts) part.fill(0);
  return { bytes, truncated };
}

/** Collects text pieces up to `limit` (default `MAX_TEXT_BYTES`) UTF-8 bytes. At the cap it stops adding text. */
class TextBudget {
  readonly #pieces: string[] = [];
  #left: number;
  /** True when some text did not fit. (`full` is also true when the text fits exactly.) */
  cut = false;

  constructor(limit = MAX_TEXT_BYTES) {
    this.#left = limit;
  }

  get full(): boolean {
    return this.#left <= 0;
  }

  /** Add one piece; returns false when the cap is reached (the piece may have been cut to fit). */
  add(piece: string): boolean {
    if (this.#left <= 0) {
      if (piece) this.cut = true;
      return false;
    }
    const size = Buffer.byteLength(piece);
    if (size <= this.#left) {
      this.#pieces.push(piece);
      this.#left -= size;
      return this.#left > 0;
    }
    // Cut to fit. Every code unit takes at least one UTF-8 byte, so the first `#left` code units hold at least
    // `#left` bytes. Cut those bytes at `#left`, moved back to the start of a character (never inside one).
    const head = Buffer.from(piece.slice(0, this.#left), 'utf8');
    let cut = Math.min(this.#left, head.length);
    while (cut > 0 && cut < head.length && (head[cut]! & 0xc0) === 0x80) cut--;
    this.#pieces.push(head.subarray(0, cut).toString('utf8'));
    this.#left = 0;
    this.cut = true;
    return false;
  }

  text(): string {
    // One piece is returned as it is (no copy); the output is the same as the join.
    if (this.#pieces.length === 1) return this.#pieces[0]!;
    return this.#pieces.join('');
  }
}

/**
 * A calendar cut by the 8 MiB input limit: the parser keeps only events it saw END:VEVENT for. Drop every field that
 * may be incomplete, then close an open event so its completed fields stay. A field is complete when the next
 * physical line starts a new field (not a space or tab, which would continue it). So:
 * - the text after the last line break never ended: drop it (it may also end inside a UTF-8 character);
 * - if that text was empty or a continuation, the field before it is not proven complete either: drop it too.
 */
function closeTruncatedCalendar(ics: string): string {
  const lines = ics.split(/\r?\n/u);
  const cut = lines.pop() ?? '';
  if (cut === '' || /^[ \t]/u.test(cut)) {
    while (lines.length > 0 && /^[ \t]/u.test(lines[lines.length - 1]!)) lines.pop(); // its continuation lines
    lines.pop(); // the field they continue
  }
  let open = false;
  for (const line of lines) {
    const upper = line.trim().toUpperCase();
    if (upper === 'BEGIN:VEVENT') open = true;
    else if (upper === 'END:VEVENT') open = false;
  }
  if (open) lines.push('END:VEVENT');
  lines.push('END:VCALENDAR');
  return lines.join('\r\n') + '\r\n';
}

const person = (a: { name?: string; address: string }) => (a.name ? `${a.name} <${a.address}>` : a.address);

/** The last day of an all-day event: DTEND is the day after it. Never before the first day. */
function lastDay(ev: ParsedCalendarEvent): string {
  const day = new Date(Date.parse(ev.dtend!) - 86_400_000).toISOString().slice(0, 10);
  const first = ev.dtstart?.slice(0, 10);
  return first !== undefined && day < first ? first : day;
}

/** A local time without the Z that would make it an instant, and its zone name when there is one. */
const localTime = (value: string, zone: string) => value.replace(/Z$/u, '') + (zone ? ` (${zone})` : '');

/**
 * One event's lines. The calendar name is rendered once per item, at the top, not per event. `shown` (display only,
 * A-70) writes an all-day date as a day, and a time without a UTC offset as local time. The indexed text never does: that would need a new `DERIVER_VERSION`.
 */
function eventText(ev: ParsedCalendarEvent, shown: boolean): string {
  const lines = [`Event: ${ev.summary ?? '(untitled event)'}`];
  let { dtstart, dtend } = ev;
  if (shown && dtstart) {
    if (ev.startsAllDay) dtstart = dtstart.slice(0, 10);
    else if (ev.startZone !== undefined) dtstart = localTime(dtstart, ev.startZone);
  }
  if (shown && dtend) {
    if (ev.endsAllDay) dtend = lastDay(ev);
    else if (ev.endZone !== undefined) dtend = localTime(dtend, ev.endZone);
  }
  if (dtstart) lines.push(`Start: ${dtstart}`);
  if (dtend) lines.push(`End: ${dtend}`);
  if (ev.location) lines.push(`Location: ${ev.location}`);
  if (ev.organizer) lines.push(`Organizer: ${person(ev.organizer)}`);
  if (ev.attendees.length > 0) lines.push(`Attendees: ${ev.attendees.map(person).join(', ')}`);
  if (ev.categories.length > 0) lines.push(`Categories: ${ev.categories.join(', ')}`);
  if (ev.description) lines.push(`Description: ${ev.description}`);
  return lines.join('\n');
}

/**
 * The text of one item, at most `MAX_TEXT_BYTES` (UTF-8), or undefined when its type has no text deriver. Parse
 * failures yield no text. `truncated`: `bytes` is the first `MAX_DERIVE_BYTES` of a larger item. Every type (mail,
 * vCard, plain text, calendar) is rendered into ONE `TextBudget`, piece by piece, so the byte cap is the same for all.
 */
export function itemText(parsers: Parsers, mime: string | null, bytes: Buffer, truncated = false): string | undefined {
  const budget = new TextBudget();
  return renderItem(parsers, mime, bytes, truncated, budget) ? budget.text() : undefined;
}

/**
 * A-70: `show` parses this much of a calendar. Parsed events take many times their size in memory: 8 MiB of small events
 * brought `show` with a passphrase to its 256 MiB ceiling on Linux. The text of such a calendar is cut at 1 MiB anyway.
 */
export const MAX_SHOWN_CALENDAR_BYTES = 4 * 1024 * 1024;

/**
 * A-70: the readable text of one item for display, from its plaintext frames (`shownText`). Null when its type has no
 * text. `truncated`: the item is larger than the part that is parsed, or its text is larger than `MAX_TEXT_BYTES`.
 */
export function displayText(parsers: Parsers, mime: string | null, frames: Iterable<Uint8Array>): { text: string | null; truncated: boolean } {
  const { bytes, truncated } = copyFrames(frames, mediaType(mime) === 'text/calendar' ? MAX_SHOWN_CALENDAR_BYTES : undefined);
  try {
    const budget = new TextBudget();
    if (!renderItem(parsers, mime, bytes, truncated, budget, true)) return { text: null, truncated: false };
    return { text: shownText(mime, budget.text().replace(/\r\n?/gu, '\n')).trim(), truncated: truncated || budget.cut };
  } finally {
    bytes.fill(0);
  }
}

/** The types whose markup is what their author wrote (a chat about code is full of it). */
const KEEPS_MARKUP: ReadonlySet<string> = new Set(['text/plain', 'text/markdown', 'application/vnd.backthought.chatgpt-chat+json', 'application/vnd.backthought.claude-chat+json']);

/** A-70: text for display. Types outside `KEEPS_MARKUP` lose HTML. */
export function shownText(mime: string | null, text: string): string {
  return KEEPS_MARKUP.has(mediaType(mime)) ? text : withoutHtml(text);
}

/**
 * A-70: the text of an item's timeline snippet, from its first chunk. The title and the date of a mail are shown beside
 * it, so its snippet starts at the body: after the first blank line, which `renderItem` writes between the header lines
 * and the body. Without a body in the first chunk it is the sender. Nothing inside the body is removed. The types of A-72
 * have the same form.
 */
export function timelineText(mime: string | null, head: string | null): string {
  const text = head ?? '';
  const type = mediaType(mime);
  if (type !== 'message/rfc822' && !isDescribed(type)) return shownText(mime, text);
  const blank = text.indexOf('\n\n');
  const body = blank === -1 ? '' : shownText(mime, text.slice(blank + 2));
  if (body.trim()) return body;
  return /^(?:From|People): (.+)$/mu.exec(blank === -1 ? text : text.slice(0, blank))?.[1] ?? '';
}

/** A MIME type without its parameters, in lower case. */
function mediaType(mime: string | null): string {
  return (mime ?? '').split(';', 1)[0]!.trim().toLowerCase();
}

/** The types of A-72, which `importers` renders in one form: `Title:`, `Date:`, other lines, an empty line, the text. */
const isDescribed = (type: string): boolean => type.startsWith('application/vnd.backthought.') || type === 'text/markdown';

/**
 * A-72: true when an item's date is a day and not an instant, from the start of its text. A page must not move a day into
 * another time zone. The date line is always inside the first chunk: a title has at most 300 characters. Undefined for
 * the older types, whose text does not tell it.
 */
export function isWholeDay(mime: string | null, head: string | null): boolean | undefined {
  if (!isDescribed(mediaType(mime))) return undefined;
  return /^Title: [^\n]*\nDate: \d{4}-\d\d-\d\d(?:\n|$)/u.test(head ?? '');
}

/** The first line `renderItem` writes for each type, and the text it writes when the item has no title. */
const TITLE_LINES: ReadonlyMap<string, RegExp> = new Map([ // a Map: the MIME type is stored data, such as `constructor`
  ['message/rfc822', /^Subject: (?!\(no subject\)$)(.+)$/mu],
  ['text/vcard', /^Contact: (.+)$/mu],
  ['text/calendar', /^(?:Calendar|Event): (?!\(untitled event\)$)(.+)$/mu],
]);
const DESCRIBED_TITLE = /^Title: (.+)$/u;
const MAX_TITLE_CHARS = 200;

/**
 * A-70: an item's title. The importers store none, so it is read from the first line of the item's text (`head`: the
 * text or its first chunk): the subject of a mail, the name of a contact, or the name of a calendar (its first event
 * when it has none). Existing vaults need no new import and no index rebuild for it.
 */
export function itemTitle(stored: string | null, mime: string | null, head: string | null): string | null {
  const first = (head ?? '').trimStart().split('\n', 1)[0]!.trimEnd();
  const type = mediaType(mime);
  const title = stored ?? (isDescribed(type) ? DESCRIBED_TITLE : TITLE_LINES.get(type))?.exec(first)?.[1] ?? '';
  return oneLine(shownText(mime, title), MAX_TITLE_CHARS) || null;
}

/** Render the item's text into `budget`. False when its type has no text deriver. A parse failure adds no text. `shown`: see `eventText`. */
function renderItem(
  parsers: Parsers, mime: string | null, bytes: Buffer, truncated: boolean, budget: TextBudget, shown = false,
): boolean {
  const type = (mime ?? '').split(';', 1)[0]!.trim().toLowerCase();
  const described = parsers.DESCRIBED_TYPES.get(type);
  if (!described && !['message/rfc822', 'text/vcard', 'text/calendar', 'text/plain'].includes(type)) return false;
  try {
    if (described) {
      budget.add(described(bytes, truncated, mime));
    } else if (type === 'message/rfc822') {
      const mail = parsers.parseEmailMessage(bytes);
      const head = [`Subject: ${mail.subject}`];
      if (mail.from.length > 0) head.push(`From: ${mail.from.map(person).join(', ')}`);
      if (mail.to.length > 0) head.push(`To: ${mail.to.map(person).join(', ')}`);
      if (mail.cc.length > 0) head.push(`Cc: ${mail.cc.map(person).join(', ')}`);
      if (mail.date) head.push(`Date: ${mail.date}`);
      if (mail.labels.length > 0) head.push(`Labels: ${mail.labels.join(', ')}`);
      if (mail.attachments.length > 0) head.push(`Attachments: ${mail.attachments.map(a => a.filename).join(', ')}`);
      if (mail.bodyText) head.push('', mail.bodyText);
      // ONE piece: the same text (and the same cut at the cap) as adding each line, without building a new
      // concatenated string per line (that cost the 1 GiB import its memory headroom).
      budget.add(head.join('\n'));
    } else if (type === 'text/vcard') {
      const contact = parsers.parseVcard(bytes.toString('utf8'));
      if (contact) budget.add(parsers.formatContactText(contact));
    } else if (type === 'text/calendar') {
      const ics = bytes.toString('utf8');
      const calendar = parsers.parseIcalendar(truncated ? closeTruncatedCalendar(ics) : ics);
      // Bounded while it is built: the name once, then events until the 1 MiB cap.
      if (calendar.calendarName) budget.add(`Calendar: ${calendar.calendarName}\n\n`);
      calendar.events.forEach((ev, i) => {
        if (budget.full) budget.cut = true;
        else budget.add((i > 0 ? '\n\n' : '') + eventText(ev, shown));
      });
    } else {
      budget.add(new TextDecoder().decode(bytes));
    }
  } catch {
    // A parse failure yields no text (text added before the failure stays: it is already within the cap).
  }
  return true;
}

/**
 * Chunks of at most `MAX_TEXT_BYTES` in total (UTF-8). `itemText` already caps the text; this second cap is on what
 * the index actually receives, so no chunking change can push one item's search text past 1 MiB.
 */
export function capChunks(chunks: readonly string[]): string[] {
  const out: string[] = [];
  let left = MAX_TEXT_BYTES;
  for (const chunk of chunks) {
    const budget = new TextBudget(left);
    budget.add(chunk);
    const kept = budget.text();
    if (kept) out.push(kept);
    left -= Buffer.byteLength(kept);
    if (left <= 0 || kept.length < chunk.length) break;
  }
  return out;
}

/** Build the projection options every index call of the command line uses. */
export async function loadProjection(): Promise<ProjectionOptions> {
  const parsers = await loadParsers();
  return {
    version: DERIVER_VERSION,
    derive(item: DeriveItem, frames: Iterable<Uint8Array>): Iterable<string> {
      const { bytes, truncated } = copyFrames(frames);
      try {
        return capChunks(chunkPlainText(itemText(parsers, item.mime, bytes, truncated) ?? ''));
      } finally {
        bytes.fill(0);
      }
    },
  };
}
