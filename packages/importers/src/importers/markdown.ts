/**
 * @file importers/markdown.ts
 * A zip of a folder with Markdown notes, for example an Obsidian vault (A-77). Each `.md` file is one item with the
 * file's exact bytes. This importer takes any `.md` file, so it runs only when the person chose this source.
 *
 * The file name is needed for the title, and the search text is made from the bytes and the MIME type alone. So the path
 * travels in the MIME type: `text/markdown; name="<path, percent-encoded>"`.
 */
import { Buffer } from 'node:buffer';
import type { ArchiveEntry, Importer, RawItem } from '../types.js';
import { normalizeTimestamp } from '../defaults.js';
import { dayTimestamp, describeText, oneLineField } from '../describe.js';

export const MARKDOWN_SOURCE_ID = 'notes/markdown';
export const MARKDOWN_MIME = 'text/markdown';
/** Settings and deleted notes of Obsidian, and the shadow files that macOS adds to a zip. */
const SKIPPED = /(?:^|\/)(?:\.obsidian|\.trash|__MACOSX)\//iu;
const MAX_FRONT_BYTES = 64 * 1024;
/** Longer properties stay where they are, at the start of the text. */
const MAX_PROPERTIES_CHARS = 400;
/** Keeps the date line inside the first piece of the index. */
const MAX_TITLE_CHARS = 200;

/** The lines between `---` at the very start and the next `---`, and the position after them. */
function frontMatter(text: string): { lines: string[]; end: number } | undefined {
  const first = /^---[ \t]*\r?\n/u.exec(text);
  if (first === null) return undefined;
  const lines: string[] = [];
  for (let at = first[0].length; at < text.length && at <= MAX_FRONT_BYTES;) {
    const lineEnd = text.indexOf('\n', at);
    const line = text.slice(at, lineEnd === -1 ? text.length : lineEnd).trimEnd();
    at = lineEnd === -1 ? text.length : lineEnd + 1;
    if (line === '---' || line === '...') return { lines, end: at };
    lines.push(line);
  }
  return undefined;
}

const DATE_VALUE = /^(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d(?::\d\d)?)(?:\.\d{1,9})? ?(Z|[+-]\d\d:?\d\d)?)?$/u;

/**
 * `date`, or else `created`, when it is clearly a date: a day, or an instant when a time and its zone are given. A time
 * without a zone could be any of 27 hours, so only its day counts.
 */
function noteDate(lines: readonly string[]): string | undefined {
  for (const name of ['date', 'created']) {
    const line = lines.find(entry => entry.toLowerCase().startsWith(`${name}:`));
    const match = line === undefined ? null : DATE_VALUE.exec(line.slice(name.length + 1).trim().replace(/^(["'])(.*)\1$/u, '$2'));
    if (match === null) continue;
    const [, day, time, zone] = match;
    if (normalizeTimestamp(day!) === undefined) continue;
    if (time === undefined || zone === undefined) return day!;
    const instant = new Date(`${day}T${time.length === 5 ? `${time}:00` : time}${zone === 'Z' || zone.includes(':') ? zone : `${zone.slice(0, 3)}:${zone.slice(3)}`}`);
    if (Number.isNaN(instant.getTime()) || !/^\d{4}-/u.test(instant.toISOString())) return day!;
    return `${instant.toISOString().slice(0, 19)}Z`;
  }
  return undefined;
}

/** The text of a `# heading` line, or undefined. */
function headingOf(line: string): string | undefined {
  const match = /^ {0,3}#{1,6}[ \t]+/u.exec(line);
  if (match === null) return undefined;
  const text = line.slice(match[0].length).trimEnd();
  let end = text.length;
  while (text[end - 1] === '#') end--; // `# Title #`
  return oneLineField(end === 0 || /[ \t]/u.test(text[end - 1]!) ? text.slice(0, end) : text) || undefined;
}

/** The first heading outside a code block, and where its line starts and ends. */
function firstHeading(text: string): { title: string; start: number; end: number } | undefined {
  let fence = '';
  for (let at = 0; at < text.length;) {
    const lineEnd = text.indexOf('\n', at);
    const end = lineEnd === -1 ? text.length : lineEnd;
    const mark = /^ {0,3}(```|~~~)/u.exec(text.slice(at, at + 6))?.[1];
    if (mark !== undefined) {
      if (fence === '') fence = mark;
      else if (fence === mark) fence = '';
    } else if (fence === '') {
      const title = headingOf(text.slice(at, end));
      if (title !== undefined) return { title, start: at, end };
    }
    at = end + 1;
  }
  return undefined;
}

/** The searchable text of one stored note. The Markdown stays as its author wrote it. */
export function formatMarkdown(bytes: Buffer, _truncated: boolean, mime: string | null): string {
  let path = '';
  try {
    path = decodeURIComponent(/;\s*name="([^"]*)"/u.exec(mime ?? '')?.[1] ?? '');
  } catch {
    // Not written by this importer: no name.
  }
  const text = new TextDecoder().decode(bytes);
  const front = frontMatter(text);
  const properties = front === undefined ? '' : front.lines.map(line => line.trim()).filter(Boolean).join('; ');
  const moved = properties.length <= MAX_PROPERTIES_CHARS;
  let body = front !== undefined ? text.slice(front.end) : text;
  const heading = firstHeading(body);
  const title = heading?.title ?? path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/iu, '');
  // A heading at the start is the title line; it is not shown twice.
  if (heading !== undefined && heading.title.length <= MAX_TITLE_CHARS && body.slice(0, heading.start).trim() === '') body = body.slice(heading.end);
  if (front !== undefined && !moved) body = `${text.slice(0, front.end)}${body}`;
  const date = front && noteDate(front.lines);
  return describeText({
    title: title.length > MAX_TITLE_CHARS ? title.slice(0, MAX_TITLE_CHARS).toWellFormed() : title || 'Note',
    ...(date !== undefined ? { date } : {}),
    fields: [['File', path], ...(moved ? [['Properties', properties] as const] : [])],
    body,
  });
}

async function startOf(entry: ArchiveEntry): Promise<string> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of entry.open()) {
    parts.push(Buffer.from(chunk as Uint8Array));
    size += (chunk as Uint8Array).length;
    if (size > MAX_FRONT_BYTES) break;
  }
  const bytes = Buffer.concat(parts, size);
  const text = new TextDecoder().decode(bytes);
  for (const part of [...parts, bytes]) part.fill(0);
  return text;
}

export const markdownImporter: Importer = {
  id: MARKDOWN_SOURCE_ID,
  matches: (entry: ArchiveEntry) => /\.md$/iu.test(entry.path) && !SKIPPED.test(entry.path),
  async *split(entry: ArchiveEntry): AsyncIterable<RawItem> {
    const front = frontMatter(await startOf(entry));
    const date = front && noteDate(front.lines);
    // The pipeline copies the entry's own chunks and refuses a file over its item limit.
    yield {
      bytes: entry.open(),
      path: entry.path,
      mime: `${MARKDOWN_MIME}; name="${encodeURIComponent(entry.path.toWellFormed())}"`,
      ...(date !== undefined ? { sourceTs: date.length === 10 ? dayTimestamp(date) : date } : {}),
      tags: ['notes'],
    };
  },
};
