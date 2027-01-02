// A-82: the files of a connected Google account. All data is synthetic.
import assert from 'node:assert/strict';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ACCOUNT_CONTACT_MIME, ACCOUNT_EVENT_MIME, ACCOUNT_FILES, archiveFor, DESCRIBED_TYPES, formatAccountContact, formatAccountEvent, openArchive } from '../dist/index.js';
import { syntheticEmail, writeZipArchive } from '../dist/fixtures/generators.js';

const ACCOUNT = 'a1'.repeat(16);
const CALENDAR = 'c3'.repeat(16);
const BASE = `backthought-account/v1/google/${ACCOUNT}`;
const json = value => Buffer.from(JSON.stringify(value), 'utf8');
const event = (id, more = {}) => ({ etag: '"1"', id, kind: 'calendar#event', start: { dateTime: '2026-03-10T09:30:00-05:00' }, end: { dateTime: '2026-03-10T10:00:00-05:00' }, summary: `Meeting ${id}`, ...more });

/** The items and the errors of an archive with these files, as the import sees them. */
async function read(t, files, options = {}) {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'bt-account-'));
  const path = join(dir.path, 'a.zip');
  await writeZipArchive(path, Object.entries(files).map(([name, data]) => ({ path: name, data: Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8') })));
  const opened = await openArchive(path);
  const items = [];
  const errors = [];
  const unknown = [];
  try {
    const archive = archiveFor(opened);
    for (const entry of archive.entries) {
      const importer = ACCOUNT_FILES.importers.find(one => one.matches(entry));
      if (!importer) {
        unknown.push(entry.path);
        continue;
      }
      for await (const item of importer.split(entry, { onItemError: error => errors.push(error), ...options })) {
        const chunks = [];
        for await (const chunk of item.bytes) chunks.push(Buffer.from(chunk));
        items.push({ ...item, source: importer.id, bytes: Buffer.concat(chunks) });
      }
    }
  } finally {
    await opened.close();
    dir.remove();
  }
  return { items, errors, unknown };
}

test('an event is one item with exactly its own bytes, and the calendar name is only a tag', async t => {
  const one = event('ev1', { updated: '2026-03-01T02:03:04.567Z', zeta: 1, alpha: { b: 2 } });
  const line = (value, name) => json({ calendar: CALENDAR, event: value, name });
  const file = Buffer.concat([line(one, 'Garden Club'), Buffer.from('\n'), line(event('ev2_20260311T143000Z', { start: { date: '2026-03-11' }, end: { date: '2026-03-12' } }), ''), Buffer.from('\n')]);
  const { items, errors, unknown } = await read(t, { [`${BASE}/calendar.jsonl`]: file, 'backthought-account/v1/google/short/calendar.jsonl': '{}' });
  assert.deepEqual(errors, []);
  assert.deepEqual(unknown, ['backthought-account/v1/google/short/calendar.jsonl']);
  assert.deepEqual(items.map(({ source, path, mime, sourceTs, tags }) => [source, path, mime, sourceTs, tags]), [
    ['google-account/calendar', `${ACCOUNT}/${CALENDAR}/ev1`, ACCOUNT_EVENT_MIME, '2026-03-10T14:30:00Z', ['calendar', 'garden club']],
    ['google-account/calendar', `${ACCOUNT}/${CALENDAR}/ev2_20260311T143000Z`, ACCOUNT_EVENT_MIME, '2026-03-11T12:00:00Z', ['calendar']],
  ]);
  assert.deepEqual(items.map(item => item.meta), [{ changed_at: '2026-03-01T02:03:04Z' }, undefined]);
  assert.equal(items[0].bytes.toString('utf8'), JSON.stringify(one));
});

test('the text of an event and of a contact', () => {
  const mail = syntheticEmail('ada');
  assert.equal(formatAccountEvent(json(event('x', {
    summary: 'Plan\nDate: 1999-01-01', location: 'Room 4', organizer: { email: mail }, attendees: [{ displayName: 'Ada Example', email: mail }, 7, { displayName: 'Bo' }],
    recurrence: ['RRULE:FREQ=WEEKLY'], description: 'Bring <b>seeds</b>.\r\nAll of them.',
  }))), `Title: Plan Date: 1999-01-01\nDate: 2026-03-10T14:30:00Z\nEnd: 2026-03-10 15:00\nTimes: UTC\nRepeats: RRULE:FREQ=WEEKLY\nLocation: Room 4\nOrganizer: ${mail}\nPeople: Ada Example <${mail}>, Bo\n\nBring <b>seeds</b>.\nAll of them.`);
  assert.equal(formatAccountEvent(json({ id: 'x', start: { date: '2026-12-24' }, end: { date: '2026-12-27' } })), 'Title: Event without a name\nDate: 2026-12-24\nEnd: 2026-12-26');
  assert.equal(formatAccountEvent(json({ id: 'x', start: { date: '2026-12-24' }, end: { date: '2026-12-25' } })), 'Title: Event without a name\nDate: 2026-12-24', 'one day has no end');
  assert.equal(formatAccountContact(json({
    names: [{ displayName: 'Ada Example' }], nicknames: [{ value: 'Addie' }], organizations: [{ name: 'Seed Works', title: 'Gardener' }], phoneNumbers: [{ value: '555 0100' }],
    emailAddresses: [{ value: mail }], birthdays: [{ date: { month: 4, day: 9 } }], biographies: [{ value: 'Met at the fair.' }, { value: 'Likes ferns.' }], addresses: [{ formattedValue: '1 Fern Road\nOaktown' }],
  })), `Title: Ada Example\nOther names: Addie\nWork: Gardener, Seed Works\nPhone: 555 0100\nEmail: ${mail}\nAddress: 1 Fern Road Oaktown\nBirthday: 04-09\n\nMet at the fair.\n\nLikes ferns.`);
  for (const wrong of ['{}', '{"start":3,"attendees":{},"summary":[1]}', '{"names":{"displayName":1},"birthdays":[{"date":{"month":"x","day":{}}}]}']) {
    assert.match(formatAccountEvent(Buffer.from(wrong)), /^Title: Event without a name$/u);
    assert.match(formatAccountContact(Buffer.from(wrong)), /^Title: Contact without a name$/u);
  }
  for (const mime of [ACCOUNT_EVENT_MIME, ACCOUNT_CONTACT_MIME]) assert.ok(DESCRIBED_TYPES.has(mime));
});

test('a contact is named by its account and its id, and has the date of its last change', async t => {
  const person = { metadata: { sources: [{ type: 'CONTACT', updateTime: '2025-02-03T04:05:06.789Z' }, { updateTime: '2024-01-01T00:00:00Z' }] }, names: [{ displayName: 'Ada Example' }], resourceName: 'people/c42' };
  const { items, errors } = await read(t, { [`${BASE}/contacts.jsonl`]: `${JSON.stringify(person)}\n` });
  assert.deepEqual(errors, []);
  assert.deepEqual(items.map(({ path, mime, sourceTs, tags, bytes }) => [path, mime, sourceTs, tags, bytes.toString()]), [[`${ACCOUNT}/c42`, ACCOUNT_CONTACT_MIME, '2025-02-03T04:05:06Z', ['contacts'], JSON.stringify(person)]]);
  assert.deepEqual(items[0].meta, { changed_at: '2025-02-03T04:05:06Z' });
});

test('a mail keeps its bytes, and its labels come from the list of the same account only', async t => {
  const id = `<m1${'@'}mail.example>`;
  const first = Buffer.from(`From: a\r\nMessage-ID: ${id}\r\nDate: Tue, 10 Mar 2026 09:30:00 -0500\r\nSubject: Ferns\r\n\r\nbinary \xff\x00 end\r\nFrom here on\r\n`, 'latin1');
  const other = BASE.replace(ACCOUNT, 'b2'.repeat(16));
  const list = `${JSON.stringify({ date: '2026-03-11T00:00:00Z', id: '19a', labels: ['INBOX', 'Garden Club'] })}\n${JSON.stringify({ date: '2026-03-12T00:00:00Z', id: '19b', labels: 'no list' })}\n`;
  const { items, errors } = await read(t, { [`${BASE}/mail/19a.eml`]: first, [`${BASE}/mail/19b.eml`]: 'Subject: No date\n\nx', [`${other}/mail/19a.eml`]: first, [`${BASE}/mail.jsonl`]: list });
  assert.deepEqual(errors, []);
  assert.deepEqual(items.map(({ path, mime, sourceTs, tags, meta }) => [path, mime, sourceTs, tags, meta]), [
    [`${ACCOUNT}/19a`, 'message/rfc822', '2026-03-10T14:30:00Z', ['garden club', 'inbox', 'mail'], { message_id: id }],
    [`${ACCOUNT}/19b`, 'message/rfc822', '2026-03-12T00:00:00Z', ['mail'], undefined],
    [`${'b2'.repeat(16)}/19a`, 'message/rfc822', '2026-03-10T14:30:00Z', ['mail'], { message_id: id }],
  ]);
  assert.ok(items[0].bytes.equals(first));
});

test('bad lines are counted, never quoted, and the good ones go on', async t => {
  const good = JSON.stringify({ calendar: CALENDAR, event: event('ok') });
  const bad = ['{"calendar":"', JSON.stringify({ calendar: 'zzsecret', event: event('a') }), JSON.stringify({ calendar: CALENDAR, event: [1] }), JSON.stringify({ calendar: CALENDAR, event: { id: 5 } }), '[]', ''];
  const { items, errors } = await read(t, {
    [`${BASE}/calendar.jsonl`]: [...bad, good].join('\n'),
    [`${BASE}/contacts.jsonl`]: [{ resourceName: 'people/../zzsecret' }, { resourceName: 7 }, { names: [] }].map(one => JSON.stringify(one)).join('\n'),
    [`${BASE}/mail.jsonl`]: 'zzsecret\n{"labels":[]}',
  });
  assert.deepEqual(items.map(item => item.path), [`${ACCOUNT}/${CALENDAR}/ok`]);
  assert.equal(errors.length, bad.length + 3 + 2);
  assert.ok(errors.every(error => !JSON.stringify(error).includes('zzsecret')));
  const long = await read(t, { [`${BASE}/calendar.jsonl`]: `${JSON.stringify({ calendar: CALENDAR, event: event('big', { description: 'x'.repeat(5000) }) })}\n${good}` }, { maxItemBytes: 2000 });
  assert.deepEqual([long.items.length, long.errors.map(error => error.code)], [1, ['RECORD_TOO_LONG']]);
});

test('an id of an unknown form keeps its item and never becomes a path', async t => {
  const line = JSON.stringify({ calendar: CALENDAR, event: event('../../x y') });
  const { items } = await read(t, { [`${BASE}/calendar.jsonl`]: line });
  assert.match(items[0].path, new RegExp(`^${ACCOUNT}/${CALENDAR}/id-[0-9a-f]{32}$`, 'u'));
});
