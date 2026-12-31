/**
 * @file describe.ts
 * The searchable text of the item types of A-72 (records, web history, chat threads, Markdown notes).
 *
 * All of them have one form, so that the title, the date and the start of the text can be found again in it:
 *
 *     Title: <one line>
 *     Date: <YYYY-MM-DD, or an instant>
 *     <Name>: <one line>          (any number of these)
 *                                 (an empty line)
 *     <the text>
 *
 * The imported values are hostile. A value of a header line is made one line without control characters, so it cannot
 * add a header line or start the text.
 */

/** Control characters, line separators, and the direction overrides, which can disguise text. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu;
const CONTROL_NOT_LINES = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu;

export function oneLineField(value: string): string {
  return value.replace(CONTROL, ' ').replace(/\s+/gu, ' ').trim();
}

/** The same for a value without a limit of its own. It is cut first: cleaning 4 MiB of words takes more than 100 MiB. */
export function cutLine(value: string, limit: number): string {
  return oneLineField(value.length > limit ? `${value.slice(0, limit).toWellFormed()}...` : value);
}

export function bodyText(value: string): string {
  return value.replace(/\r\n?/gu, '\n').replace(CONTROL_NOT_LINES, '');
}

/**
 * The stored date of an item that has a day and no time: noon UTC of that day. The page asks for the items of a day from
 * local midnight to local midnight. Noon UTC is inside that span from UTC-12 to UTC+11, and midnight UTC is on the wrong
 * side of it in all of the Americas. The item's text keeps the day alone, and lists show the day alone.
 */
export const dayTimestamp = (day: string): string => `${day}T12:00:00Z`;

export interface ItemDescription {
  title: string;
  /** `YYYY-MM-DD`, or `YYYY-MM-DDTHH:MM:SSZ`. */
  date?: string;
  fields?: readonly (readonly [name: string, value: string])[];
  /** The text, whole or in pieces that are read only as far as `MAX_BODY_CHARS`. */
  body: string | Iterable<string>;
}

/** = the longest text that the index keeps and the reader shows (`MAX_TEXT_BYTES` of the command line, in bytes). */
const MAX_BODY_CHARS = 1024 * 1024;

/** Clean text of all pieces, or of the first ones when they are longer than anyone will see. Cleaning costs several copies. */
function bodyOf(pieces: Iterable<string>): string {
  let text = '';
  let blank = true;
  for (const piece of pieces) {
    const clean = bodyText(piece);
    text += clean;
    blank &&= clean.trim() === '';
    if (!blank && text.length > MAX_BODY_CHARS) break;
  }
  return text;
}

export function describeText(item: ItemDescription): string {
  const head = [`Title: ${oneLineField(item.title)}`];
  if (item.date !== undefined) head.push(`Date: ${item.date}`);
  for (const [name, value] of item.fields ?? []) {
    const line = oneLineField(value);
    if (line) head.push(`${name}: ${line}`);
  }
  const body = bodyOf(typeof item.body === 'string' ? [item.body] : item.body);
  return body.trim() ? `${head.join('\n')}\n\n${body}` : head.join('\n');
}
