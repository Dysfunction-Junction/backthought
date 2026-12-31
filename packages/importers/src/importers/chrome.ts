/**
 * @file importers/chrome.ts
 * The web history of a Google Takeout export (A-77): `Takeout/Chrome/History.json`, a list of visits. One item holds the
 * original visits of one UTC day.
 */
import type { Buffer } from 'node:buffer';
import type { ArchiveEntry, Importer, RawItem, SplitOptions } from '../types.js';
import { dayTimestamp, describeText, oneLineField } from '../describe.js';
import { dayInWords, instantOf, joinElements } from '../json-list.js';
import { arrayElements, JsonScanError, numberOf, objectFields, stringOf } from '../json-scan.js';
import type { JsonSpan } from '../json-scan.js';
import { splitGrouped } from './grouped.js';

export const CHROME_SOURCE_ID = 'google-takeout/chrome';
export const CHROME_HISTORY_MIME = 'application/vnd.backthought.chrome-history+json';
const LIST = 'Browser History';
const MAX_URL_CHARS = 500;

/** One visit. Every field can be missing: other versions of the export can differ. */
function readVisit(element: Buffer): { time?: string; title: string; url: string } {
  let spans: Partial<Record<'title' | 'url' | 'time_usec', JsonSpan>>;
  try {
    spans = objectFields(element, ['title', 'url', 'time_usec']);
  } catch (error) {
    if (!(error instanceof JsonScanError)) throw error;
    spans = {}; // not an object: kept without a date
  }
  const usec = numberOf(element, spans.time_usec);
  const time = usec === undefined ? undefined : instantOf(usec / 1000);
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
    body: visits.map(({ time, title, url }) => {
      const address = url.length > MAX_URL_CHARS ? `${url.slice(0, MAX_URL_CHARS).toWellFormed()}...` : url;
      return [time?.slice(11, 16), oneLineField(title), oneLineField(address)].filter(Boolean).join(' ');
    }).join('\n'),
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
    keyOf: element => readVisit(element).time?.slice(0, 10) ?? 'undated',
    itemOf: ({ key, part, elements }) => ({
      bytes: joinElements([], LIST, elements),
      path: part === 1 ? key : `${key}/${part}`,
      ...(key !== 'undated' ? { sourceTs: dayTimestamp(key) } : {}),
    }),
  }, options),
};
