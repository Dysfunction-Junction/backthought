/**
 * The app screen's reads (D-28 part B): everything that knows how the CLI's `search`, `timeline` and `show` are called
 * and what they print. A change in those commands means a change here and nowhere else.
 *
 * - The search words, the item id and the page position are stdin line 2, never process arguments: they are vault data
 *   (a position holds an item date). Arguments carry only a source from a fixed list, checked dates and a number.
 * - Answers are projected field by field. The CLI's own error line is never passed on: each code becomes a sentence.
 * - Text is imported, so it is hostile: control characters and direction overrides are removed here, and the page
 *   inserts it with `textContent` only.
 */
import type { ChildResult } from './child.ts';

export const READ_COMMANDS = ['search', 'timeline', 'show'] as const;
export type ReadCommand = (typeof READ_COMMANDS)[number];

/** The sources the page can filter by: the short name the page uses, and the CLI's names. One filter can stand for several. */
const SOURCES = {
  mail: ['google-takeout/mail'],
  calendar: ['google-takeout/calendar'],
  contacts: ['google-takeout/contacts', 'records/contacts'],
  messages: ['facebook/messages', 'records/messages'],
  chats: ['chatgpt/chats', 'claude/chats'],
  calls: ['records/calls'],
  notes: ['notes/markdown', 'records/notes'],
  browsing: ['google-takeout/chrome', 'records/browsing'],
  documents: ['records/documents'],
  other: ['records/other'],
} as const satisfies Readonly<Record<string, readonly string[]>>;
export type ReadSource = keyof typeof SOURCES;

export type ReadRequest =
  | { command: 'search'; query: string; newest?: boolean; sensitive?: boolean; source?: ReadSource; from?: string; until?: string }
  | { command: 'timeline'; sensitive?: boolean; source?: ReadSource; before?: string; undated?: boolean }
  | { command: 'show'; itemId: string };

/** The page says when there are more. */
export const SEARCH_LIMIT = 100;
export const TIMELINE_LIMIT = 50;
/** `show` prints at most 1 MiB of text; JSON can make one byte six. */
export const MAX_READ_STDOUT_BYTES = 8 * 1024 * 1024;
const MAX_QUERY_CHARS = 1000;
/** The first page of the items without a date: a position before every event number (the timeline sorts them last). */
const UNDATED_START = `undated_${Number.MAX_SAFE_INTEGER}`;
const POSITION = /^(?:undated|\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)_\d{1,16}$/u;
const INSTANT = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u;
const ITEM_ID = /^[\x21-\x7e]{1,512}$/u;

function isSource(value: unknown): value is ReadSource {
  return typeof value === 'string' && Object.hasOwn(SOURCES, value);
}

function instant(value: unknown): value is string {
  return typeof value === 'string' && INSTANT.test(value) && !Number.isNaN(Date.parse(value));
}

/** Read one request from the page. A string is the sentence to show instead. */
export function readRequest(command: ReadCommand, payload: Readonly<Record<string, unknown>>): ReadRequest | string {
  const { source } = payload;
  if (source !== undefined && !isSource(source)) return 'Choose one of the listed sources.';
  // A-76: sensitive records are left out unless the page asks for them.
  const only = { ...(source === undefined ? {} : { source }), ...(payload.sensitive === true ? { sensitive: true } : {}) };
  if (command === 'search') {
    const { query, from, until, newest } = payload;
    if (typeof query !== 'string') return 'Type what you are looking for.';
    if (query.length > MAX_QUERY_CHARS) return 'That search is too long. Use fewer words.';
    if ((from !== undefined && !instant(from)) || (until !== undefined && !instant(until))) return 'Choose a valid date.';
    return {
      command,
      // One line of valid text: stdin is read line by line. Punctuation and spaces do not change a plain search.
      query: query.replace(/[\u0000-\u001f\u007f-\u009f]|\p{Cs}/gu, ' '),
      ...(newest === true ? { newest } : {}),
      ...only,
      ...(from !== undefined ? { from } : {}),
      ...(until !== undefined ? { until } : {}),
    };
  }
  if (command === 'timeline') {
    const { before, undated } = payload;
    if (before !== undefined && (typeof before !== 'string' || !POSITION.test(before))) return 'Reload the timeline.';
    return { command, ...only, ...(before !== undefined ? { before } : {}), ...(undated === true ? { undated: true } : {}) };
  }
  const { itemId } = payload;
  if (typeof itemId !== 'string' || !ITEM_ID.test(itemId)) return 'Choose an item from the list.';
  return { command, itemId };
}

/** The arguments after the command word. Never holds the words, the item id or the position. */
export function readArguments(request: ReadRequest): string[] {
  if (request.command === 'show') return ['--id-stdin'];
  if (request.source !== undefined && !isSource(request.source)) throw new Error('invalid source');
  const source: string[] = request.source === undefined ? [] : SOURCES[request.source].map(name => `--source=${name}`);
  if (request.sensitive !== true) source.push('--hide-sensitive');
  if (request.command === 'search') {
    for (const date of [request.from, request.until]) if (date !== undefined && !instant(date)) throw new Error('invalid date');
    return ['--query-stdin', `--limit=${SEARCH_LIMIT}`, `--sort=${request.newest === true ? 'newest' : 'best'}`, ...source,
      ...(request.from !== undefined ? [`--from=${request.from}`] : []),
      ...(request.until !== undefined ? [`--until=${request.until}`] : [])];
  }
  return [`--limit=${TIMELINE_LIMIT}`, ...source,
    ...(request.undated === true ? ['--undated'] : []),
    ...(readInput(request) !== undefined ? ['--before-stdin'] : [])];
}

/** Stdin line 2, or undefined when the command takes the credential only. */
export function readInput(request: ReadRequest): string | undefined {
  switch (request.command) {
    case 'search': return request.query;
    case 'show': return request.itemId;
    case 'timeline': return request.before ?? (request.undated === true ? UNDATED_START : undefined);
  }
}

/** No control characters (except line breaks and tabs) and no direction overrides, which can disguise text. */
export function clean(value: unknown): string {
  return typeof value !== 'string' ? ''
    : value.replace(/\r\n?/gu, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, '');
}

function listed(value: unknown) {
  if (typeof value !== 'object' || value === null) return undefined;
  const item = value as Record<string, unknown>;
  if (typeof item.itemId !== 'string' || typeof item.source !== 'string') return undefined;
  const source = (Object.keys(SOURCES) as ReadSource[]).find(name => (SOURCES[name] as readonly string[]).includes(item.source as string)) ?? 'other';
  const date = instant(item.itemDate) ? item.itemDate : null;
  const title = clean(item.title).replace(/\s+/gu, ' ').trim();
  return {
    itemId: item.itemId,
    // The name of the title line in the item's text. It belongs to the CLI's source: `contacts` stands for two of them.
    label: Object.hasOwn(TITLE_LABELS, item.source) ? TITLE_LABELS[item.source]! : 'Title',
    title,
    source,
    date,
    // A calendar file is ONE item, dated by its earliest event (accepted for v0.2). An all-day event is stored as
    // midnight UTC and nothing marks it; in local time it would move to the day before in half of the world, so a
    // calendar date at exactly midnight UTC keeps its day. The newer types say it themselves (A-72).
    wholeDay: date !== null && (item.wholeDay === true || (source === 'calendar' && date.endsWith('T00:00:00.000Z'))),
    importedAt: instant(item.importedAt) ? item.importedAt : null,
  };
}

const TITLE_LABELS: Readonly<Record<string, string>> = {
  'google-takeout/mail': 'Subject', 'google-takeout/calendar': 'Calendar', 'google-takeout/contacts': 'Contact',
};
/** The date line of the newer types: always the second line, or the first one after the title was removed. */
const DATE_LINE = /^Date: \d{4}-\d\d-\d\d(?:T\d\d:\d\d:\d\dZ)?$/u;

/** Without the lines that the reader's heading shows already: the title, and the date of a mail or a newer type (which is in UTC here). */
function readerText(item: NonNullable<ReturnType<typeof listed>>, value: unknown): string {
  const lines = clean(value).split('\n');
  if (item.title && lines[0]?.trimEnd() === `${item.label}: ${item.title}`) {
    lines.shift();
    if (item.label === 'Title' && item.date !== null && DATE_LINE.test(lines[0] ?? '')) lines.shift();
  }
  if (item.source === 'mail' && item.date !== null) {
    const end = lines.indexOf('');
    const at = lines.findIndex(line => line.startsWith('Date: ') && Date.parse(line.slice(6)) === Date.parse(item.date!));
    if (at !== -1 && (end === -1 || at < end)) lines.splice(at, 1);
  }
  return lines.join('\n').replace(/^\n+/u, '');
}

/** = the snippet length of `backthought timeline`. */
const TIMELINE_SNIPPET_CHARS = 200;

/**
 * A list entry is small and shows the title and the date already, so a preview drops them, and of a mail's header lines
 * (with full addresses) it keeps the sender's name. `text` is one line; a search preview can start and end anywhere. The
 * timeline's preview of a mail starts at its body already.
 */
function preview(item: NonNullable<ReturnType<typeof listed>>, text: string): string {
  const cut = text.startsWith('... ');
  let rest = cut ? text.slice(4) : text;
  const first = `${item.label}: ${item.title}`;
  if (item.source === 'calendar') rest = withoutStamps(rest, cut);
  const titled = item.title !== '' && rest.startsWith(first);
  if (titled) rest = rest.slice(first.length).trim();
  // Without a date of its own, such words are the person's text (= `readerText`).
  if (titled && item.label === 'Title') return item.date === null ? rest : rest.replace(/^Date: \d{4}-\d\d-\d\d(?:T\d\d:\d\d:\d\dZ)?(?: |$)/u, '');
  if (item.source === 'mail') return mailPreview(item, rest, first, cut);
  return cut && !titled ? `... ${rest}` : rest;
}

/**
 * A calendar preview without its "Start:" and "End:" times. It comes from the search index, which stores a clock time
 * with a time zone as if it were UTC, so any time shown from there could be wrong. A cut can leave a part of one at
 * either end. The reader shows the times.
 */
function withoutStamps(text: string, cut: boolean): string {
  return (cut ? text.replace(/^\d[\dT:.-]*Z(?: |$)/u, '') : text)
    .replace(/(?:\b(?:Start|End)(?::? ?[\dT:.-]*Z?)? ?)+\.\.\.$/u, '...')
    .replace(/\b(?:Start|End): \d{4}-\d\d-\d\d(?:T[\d:.]+Z?)?(?: |$)/gu, '')
    .trimEnd();
}

const GMAIL_LABEL = '(?:inbox|sent|opened|unread|important|starred|archived|drafts?|spam|trash|chats?|category [a-z]+)';
const LABELS = new RegExp(`^Labels: (?:[^,]{1,80}, )*?${GMAIL_LABEL}(?: |$)`, 'u');
const FIRST_LABELS = new RegExp(`^Labels: (?:${GMAIL_LABEL}, )+`, 'u');

/**
 * Without the "Labels:" line of a Gmail export. In one line of text nothing marks the end of the list, but it is sorted,
 * and Gmail's own labels are known. A last label that the person made stays, because it could be the first words.
 */
function withoutLabels(text: string): string {
  const list = LABELS.exec(text)?.[0];
  const names = list?.slice('Labels: '.length).trimEnd().split(', ');
  if (names?.every((name, i) => i === 0 || names[i - 1]! < name)) return text.slice(list!.length);
  return text.replace(FIRST_LABELS, 'Labels: ');
}

/** `rest`: a mail preview without its title. */
function mailPreview(item: NonNullable<ReturnType<typeof listed>>, preview: string, first: string, cut: boolean): string {
  let rest = preview;
  // The words before "From:" are the end of the subject, or this is not the header.
  const from = /^(.*?) ?\bFrom: "?([^<>"]+?)"? <[^<>]*(?:>|$)/u.exec(rest);
  const sender = from !== null && (from[1] === '' || first.endsWith(from[1]!)) ? `From ${from[2]}.` : '';
  if (sender) rest = rest.slice(from![0].length).trim();
  // Everything up to the header's own date is header; without it the preview ends inside the header.
  const stamp = item.date === null ? null : /(?:^|.*? )(\d{4}-\d\d-\d\dT[\d:.]+Z)(?: |$)/u.exec(rest);
  if (stamp !== null && Date.parse(stamp[1]!) === Date.parse(item.date!)) rest = withoutLabels(rest.slice(stamp[0].length));
  else if (sender) rest = '';
  else if (cut) return `... ${rest}`;
  return `${sender} ${rest}`.trim();
}

function listedAll(command: ReadCommand, values: unknown) {
  if (!Array.isArray(values)) return undefined;
  const items = [];
  for (const value of values) {
    const item = listed(value);
    if (item === undefined) return undefined;
    let snippet = clean((value as Record<string, unknown>).snippet).replace(/\s+/gu, ' ').trim();
    // The timeline cuts at 200 characters, often inside a word.
    if (command === 'timeline' && [...snippet].length >= TIMELINE_SNIPPET_CHARS - 1) snippet = snippet.replace(/ \S*$/u, ' ...');
    const { label: _label, ...shown } = item;
    items.push({ ...shown, snippet: command === 'timeline' && item.source === 'mail' ? snippet : preview(item, snippet) });
  }
  return items;
}

/** The `[CODE]` at the end of the command's one error line, or undefined. */
export const errorCode = (line: string | undefined): string | undefined => /\[([A-Z0-9_]+)\]\s*$/u.exec(line ?? '')?.[1];

const SENTENCES: Readonly<Record<string, string>> = {
  NOT_FOUND: 'This item is not in your vault any more. Search again to refresh the list.',
  BUSY: 'Another BackThought command is using your vault. Wait for it to finish, then try again.',
  TIMEOUT: 'This took too long and was stopped. Try again.',
  USAGE: 'That search has too many words. Use fewer words.',
  NO_VAULT: 'BackThought cannot find your vault. Check that its drive is connected, then try again.',
};

export interface ReadAnswer {
  status: number;
  body: { ok: boolean; [field: string]: unknown };
}

export const LOCKED: ReadAnswer = {
  status: 401, body: { ok: false, code: 'locked', error: 'BackThought is locked. Enter your passphrase to go on.' },
};

/** What the page gets for one finished child. `code: 'locked'` means the held passphrase does not open the vault. */
export function readAnswer(request: ReadRequest, result: ChildResult): ReadAnswer {
  const code = result.code === 0 ? undefined : errorCode(result.errorLine) ?? 'UNKNOWN';
  if (code === 'AUTH') return LOCKED;
  const json = typeof result.json === 'object' && result.json !== null ? result.json as Record<string, unknown> : {};
  if (code === undefined && request.command === 'show') {
    const item = listed(json);
    if (item !== undefined && (typeof json.text === 'string' || json.text === null)) {
      const { label: _label, ...shown } = item;
      return { status: 200, body: { ok: true, item: { ...shown, text: readerText(item, json.text), truncated: json.truncated === true } } };
    }
  } else if (code === undefined) {
    const items = listedAll(request.command, request.command === 'search' ? json.results : json.items);
    if (items !== undefined) {
      return { status: 200, body: { ok: true, items, hidden: json.hidden === true, ...(request.command === 'search'
        ? { more: items.length >= SEARCH_LIMIT }
        : { next: typeof json.next === 'string' && POSITION.test(json.next) ? json.next : null }) } };
    }
  }
  const known = code === undefined ? undefined : SENTENCES[code];
  return { status: 200, body: { ok: false, code: code === 'NOT_FOUND' ? 'not_found' : 'failed',
    error: known ?? `BackThought could not read your vault. Close other BackThought windows and try again. (Error code: ${code ?? 'OUTPUT'})` } };
}
