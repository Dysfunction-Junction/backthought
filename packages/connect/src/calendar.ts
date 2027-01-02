/**
 * Google Calendar: every calendar in the person's list that can be read, with the changes since the last run. Google's
 * marker (sync token) belongs to one calendar. An event that was cancelled is counted and not written: nothing leaves
 * the vault because it vanished online.
 */
import { isStatus } from './session.ts';
import { LineFile } from './zip-writer.ts';
import { at, listOf, objectOf, shortHash, stableJson, textOf } from './values.ts';
import { markerOf, MAX_FILE_BYTES, MAX_LINE_CHARS, ofOneThing, page, pagesOf } from './source.ts';
import type { Progress, Run } from './source.ts';

/** Calendars that Google fills: public holidays, and the birthdays from the contacts. */
const MADE_BY_GOOGLE = /#(?:holiday|contacts)@group\.v\.calendar\.google\.com$/u;
/** An id that cannot be one part of an address. Google has none, and one must not stop the other calendars. */
const NO_ADDRESS = /^\.{1,2}$|[/\\]|\p{Surrogate}/u;
const READABLE: readonly unknown[] = ['owner', 'writer', 'reader']; // the others show only when somebody is busy

export async function readCalendars({ session, zip, base }: Run, progress: Progress): Promise<void> {
  const { counts } = progress;
  const saved = objectOf(at(progress.position, 'tokens'));
  const calendars = new Map<string, { id: string; name: string }>();
  for await (const list of pagesOf(token => session.getObject({ service: 'calendar', path: '/calendar/v3/users/me/calendarList', query: [['maxResults', '250'], ['showHidden', 'true'], ...page(token)] }))) {
    for (const value of listOf(at(list, 'items'))) {
      const calendar = objectOf(value);
      const id = textOf(at(calendar, 'id'), 1_024);
      if (id === undefined || !READABLE.includes(at(calendar, 'accessRole')) || MADE_BY_GOOGLE.test(id)) continue;
      if (NO_ADDRESS.test(id)) {
        counts.calendarsRefused!++;
        continue;
      }
      calendars.set(shortHash('calendar', id), { id, name: textOf(at(calendar, 'summaryOverride'), 1_000) ?? textOf(at(calendar, 'summary'), 1_000) ?? '' });
    }
  }
  // A calendar that is not in the list any more loses its marker. If it comes back, it is read from the start.
  const tokens: Record<string, string> = {};
  for (const hash of calendars.keys()) {
    const token = markerOf(at(saved, hash));
    if (token !== undefined) tokens[hash] = token;
  }
  progress.position = { v: 1, tokens };
  const file = new LineFile(zip, `${base}/calendar.jsonl`);

  const readOne = async (hash: string, id: string, name: string, since: string | undefined): Promise<void> => {
    let marker: string | undefined;
    for await (const events of pagesOf(token => session.getObject({
      service: 'calendar', path: `/calendar/v3/calendars/${encodeURIComponent(id)}/events`,
      query: [['maxResults', '250'], ['singleEvents', 'false'], ...(since === undefined ? [] : [['syncToken', since]] as const), ...page(token)],
    }))) {
      for (const value of listOf(at(events, 'items'))) {
        const event = objectOf(value);
        if (at(event, 'status') === 'cancelled') {
          counts.cancelled!++;
          continue;
        }
        const line = textOf(at(event, 'id'), 1_024) === undefined ? undefined : stableJson({ calendar: hash, event, name });
        if (line === undefined || line.length > MAX_LINE_CHARS) {
          counts.unreadable!++;
          continue;
        }
        file.add(line);
        counts.written!++;
      }
      marker = markerOf(at(events, 'nextSyncToken')); // only on the last page
    }
    if (marker === undefined) delete tokens[hash];
    else tokens[hash] = marker;
  };

  const small = (): Promise<unknown> => session.getObject({ service: 'calendar', path: '/calendar/v3/users/me/calendarList', query: [['maxResults', '1']], tries: 1 });
  let lastFailure: unknown;
  try {
    for (const [hash, { id, name }] of calendars) {
      if (zip.size > MAX_FILE_BYTES) {
        progress.more = true;
        return;
      }
      try {
        try {
          await readOne(hash, id, name, tokens[hash]);
        } catch (error) {
          if (!isStatus(error, 400, 410) || tokens[hash] === undefined) throw error;
          // Google does not know the marker any more, or does not take it. Until the full read is complete the old one stays.
          counts.readAgain!++;
          await readOne(hash, id, name, undefined);
        }
        counts.calendars!++;
      } catch (error) {
        // One calendar that cannot be read does not stop the others. Its marker stays, so nothing is skipped later.
        if (!await ofOneThing(error, small)) throw error;
        // Its owner took it back, or it is another trouble.
        if (isStatus(error, 404) || (isStatus(error, 403) && error.reasons.has('forbidden'))) counts.calendarsRefused!++;
        else {
          counts.calendarsFailed!++;
          lastFailure = error;
        }
      }
    }
    if (lastFailure !== undefined && counts.calendars === 0) throw lastFailure; // not one works: that is no fault of a calendar
  } finally {
    file.end();
  }
}

export const calendarCounts = () => ({ written: 0, cancelled: 0, unreadable: 0, calendars: 0, calendarsRefused: 0, calendarsFailed: 0, readAgain: 0 });
