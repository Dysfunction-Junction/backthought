/**
 * @file importers/chrome.ts
 * The web history of a Google Takeout export (A-77): `Takeout/Chrome/History.json`, a list of visits. One item holds the
 * original visits of one UTC day.
 */
import type { Buffer } from 'node:buffer';
import type { ArchiveEntry, Importer, RawItem, SplitOptions } from '../types.js';
import { cutLine, dayTimestamp, describeText } from '../describe.js';
import { dayInWords, instantOf, joinElements } from '../json-list.js';
import { arrayElements, numberOf, objectFields, stringOf } from '../json-scan.js';
import type { JsonSpan } from '../json-scan.js';
import { splitGrouped } from './grouped.js';

export const CHROME_SOURCE_ID = 'google-takeout/chrome';
export const CHROME_HISTORY_MIME = 'application/vnd.backthought.chrome-history+json';
const LIST = 'Browser History';
const MAX_URL_CHARS = 500;
const MAX_TITLE_CHARS = 2_000;

type Spans = Partial<Record<'title' | 'url' | 'time_usec', JsonSpan>>;

/** Every field can be missing: other versions of the export can differ. An entry that is no object has none. */
function fieldsOf(element: Buffer): Spans {
  return element[0] === 0x7b ? objectFields(element, ['title', 'url', 'time_usec']) : {};
}

function timeOf(element: Buffer, spans: Spans = fieldsOf(element)): string | undefined {
  const usec = numberOf(element, spans.time_usec);
  return usec === undefined ? undefined : instantOf(usec / 1000);
}

function readVisit(element: Buffer): { time?: string; title: string; url: string } {
  const spans = fieldsOf(element);
  const time = timeOf(element, spans);
  return { ...(time !== undefined ? { time } : {}), title: stringOf(element, spans.title) ?? '', url: stringOf(element, spans.url) ?? '' };
}

/** The searchable text of one stored day. */
export function formatChromeHistory(bytes: Buffer): string {
  const visits = [...arrayElements(bytes, objectFields(bytes, [LIST])[LIST]!)!].map(span => readVisit(bytes.subarray(span.start, span.end)));
  visits.sort((a, b) => ((a.time ?? '') < (b.time ?? '') ? -1 : Number((a.time ?? '') > (b.time ?? ''))));
  const times = visits.flatMap(visit => visit.time ?? []);
  const day = times[0]?.slice(0, 10);
  return describeText({
    title: day === undefined ? 'Web history without a date' : `Web history, ${dayInWords(day)}`,
    ...(day !== undefined ? { date: day } : {}),
    fields: times.length === 0 ? [] : [['Times', `${times[0]!.slice(11, 16)} to ${times.at(-1)!.slice(11, 16)} (UTC)`]],
    body: visits.map(({ time, title, url }) => (
      [time?.slice(11, 16), cutLine(title, MAX_TITLE_CHARS), cutLine(url, MAX_URL_CHARS)].filter(Boolean).join(' '))).join('\n'),
  });
}

export const chromeImporter: Importer = {
  id: CHROME_SOURCE_ID,
  matches: (entry: ArchiveEntry) => /^takeout\/chrome\/(?:browser ?)?history\.json$/iu.test(entry.path),
  split: (entry: ArchiveEntry, options?: SplitOptions): AsyncIterable<RawItem> => splitGrouped([entry], {
    source: CHROME_SOURCE_ID,
    list: LIST,
    mime: CHROME_HISTORY_MIME,
    tags: ['browsing'],
    timeOf: element => timeOf(element),
    keyLength: 10,
    itemOf: ({ key, part, elements }) => ({
      bytes: joinElements([], LIST, elements),
      path: part === 1 ? key : `${key}/${part}`,
      ...(key !== 'undated' ? { sourceTs: dayTimestamp(key) } : {}),
    }),
  }, options),
};
