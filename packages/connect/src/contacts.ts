/** Google Contacts (People interface), with the changes since the last run. A deleted contact is only counted. */
import { isStatus } from './session.ts';
import { LineFile } from './zip-writer.ts';
import { at, listOf, objectOf, stableJson, textOf } from './values.ts';
import { markerOf, MAX_LINE_CHARS, page, pagesOf } from './source.ts';
import type { Progress, Run } from './source.ts';

/** Every field of a contact but its pictures: those are links that can change while the contact does not. */
const FIELDS = [
  'addresses', 'biographies', 'birthdays', 'calendarUrls', 'clientData', 'emailAddresses', 'events', 'externalIds', 'genders', 'imClients', 'interests', 'locales',
  'locations', 'memberships', 'metadata', 'miscKeywords', 'names', 'nicknames', 'occupations', 'organizations', 'phoneNumbers', 'relations', 'sipAddresses', 'skills', 'urls', 'userDefined',
].join(',');

export async function readContacts({ session, zip, base }: Run, progress: Progress): Promise<void> {
  const { counts } = progress;
  const file = new LineFile(zip, `${base}/contacts.jsonl`);
  const read = async (since: string | undefined): Promise<void> => {
    let marker: string | undefined;
    for await (const people of pagesOf(token => session.getObject({
      service: 'contacts', path: '/v1/people/me/connections',
      query: [['personFields', FIELDS], ['pageSize', '500'], ['requestSyncToken', 'true'], ...(since === undefined ? [] : [['syncToken', since]] as const), ...page(token)],
    }))) {
      for (const value of listOf(at(people, 'connections'))) {
        const person = objectOf(value);
        if (at(objectOf(at(person, 'metadata')), 'deleted') === true) {
          counts.deleted!++;
          continue;
        }
        const line = /^people\/[A-Za-z0-9_-]{1,200}$/u.test(textOf(at(person, 'resourceName'), 256) ?? '') ? stableJson(person) : undefined;
        if (line === undefined || line.length > MAX_LINE_CHARS) {
          counts.unreadable!++;
          continue;
        }
        file.add(line);
        counts.written!++;
      }
      marker = markerOf(at(people, 'nextSyncToken'));
    }
    progress.position = marker === undefined ? undefined : { v: 1, token: marker };
  };
  const since = markerOf(at(progress.position, 'token'));
  try {
    try {
      await read(since);
    } catch (error) {
      // An old marker is a 400 here and a 410 in the calendar. Reading everything again is always right.
      if (since === undefined || !isStatus(error, 400, 410)) throw error;
      progress.position = undefined;
      counts.readAgain!++;
      await read(undefined);
    }
  } finally {
    file.end();
  }
}

export const contactCounts = () => ({ written: 0, deleted: 0, unreadable: 0, readAgain: 0 });
