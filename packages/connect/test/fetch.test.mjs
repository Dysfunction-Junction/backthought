// A-82: what one run fetches, and where the next one goes on. Everything is made up and stays on 127.0.0.1.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fetchAccount } from '../dist/fetch.js';
import { NetworkWall } from '../dist/network.js';
import { Session } from '../dist/session.js';
import { shortHash } from '../dist/values.js';
import { ZipWriter } from '../dist/zip-writer.js';
import { address } from './fake-google.mjs';
import { account, fakeGoogle, lines, unzip } from './helpers.mjs';

const WORK = 'work-calendar';
const calendarPath = /calendars\/.*\/events$/u;
const day = 86_400_000;
const ago = days => new Date(Date.now() - days * day).toISOString();

async function filled(t) {
  const google = await fakeGoogle(t);
  google.calendar(google.user.email, { summary: 'Home' });
  google.calendar(WORK, { accessRole: 'reader' });
  google.calendar(`en.usa#holiday${address('', 'group.v.calendar.google.com')}`, { accessRole: 'reader' });
  google.calendar(`addressbook#contacts${address('', 'group.v.calendar.google.com')}`, { accessRole: 'reader' });
  google.calendar('busy-only', { accessRole: 'freeBusyReader' });
  for (const id of ['e1', 'e2', 'e3']) google.event(google.user.email, id);
  google.event(WORK, 'w1');
  for (const id of ['c1', 'c2', 'c3']) google.person(id);
  google.mail('a1', { date: ago(3), labelIds: ['INBOX', 'Label_7', 'UNREAD', 'CATEGORY_UPDATES'] });
  google.mail('a2', { date: ago(40) });
  google.mail('a3', { date: ago(3000) });
  google.mail('spam1', { date: ago(2), labelIds: ['SPAM'] });
  google.mail('draft1', { date: ago(2), labelIds: ['DRAFT'] });
  return { google, me: account(t, google) };
}
const ok = result => {
  assert.equal(result.code, 0, result.stderr);
  for (const [name, source] of Object.entries(result.done.sources)) assert.equal(source.status, 'ok', `${name}: ${JSON.stringify(source.error)}`);
  return result.done;
};
const mailsOf = files => Object.keys(files).flatMap(name => /\/mail\/(.+)\.eml$/u.exec(name)?.[1] ?? []).sort();

test('the first run fetches every source into one file, and the second finds nothing new', async t => {
  const { google, me } = await filled(t);
  const first = ok(await me.fetchOnce());
  assert.match(first.file, /^google-[0-9a-f]{16}-account\.zip$/u);
  assert.deepEqual(me.files(), [first.file], 'no .part is left');
  const files = await unzip(join(me.folder, first.file));
  const base = `backthought-account/v1/google/${me.id}`;
  assert.deepEqual(Object.keys(files).sort(), [`${base}/calendar.jsonl`, `${base}/contacts.jsonl`, `${base}/mail.jsonl`, `${base}/mail/a1.eml`, `${base}/mail/a2.eml`, `${base}/mail/a3.eml`]);
  const events = lines(files[`${base}/calendar.jsonl`]);
  assert.deepEqual(events.map(line => [line.calendar, line.name, line.event.id]), [
    ...['e1', 'e2', 'e3'].map(id => [shortHash('calendar', google.user.email), 'Home', id]), [shortHash('calendar', WORK), WORK, 'w1'],
  ]);
  assert.deepEqual(events[0].event, google.calendars.get(google.user.email).events.get('e1').value, 'the whole event, with nothing added');
  assert.deepEqual(lines(files[`${base}/contacts.jsonl`]).map(person => person.resourceName), ['people/c1', 'people/c2', 'people/c3']);
  for (const id of ['a1', 'a2', 'a3']) assert.ok(files[`${base}/mail/${id}.eml`].equals(google.mails.get(id).raw));
  assert.deepEqual(lines(files[`${base}/mail.jsonl`])[0], { date: google.mails.get('a1').ms && new Date(google.mails.get('a1').ms).toISOString().replace(/\.\d+Z/u, 'Z'), id: 'a1', labels: ['inbox', 'Garden Club', 'category updates'] });
  assert.deepEqual([first.sources.calendar.counts.written, first.sources.contacts.counts.written, first.sources.mail.counts.written, first.sources.mail.more], [4, 3, 3, false]);
  assert.ok(google.log.filter(call => !call.path.startsWith('/oauth2.')).every(call => call.method === 'GET'));
  assert.equal(google.requests(/holiday|contacts@|busy-only/u).length, 0);

  me.save({ done: first });
  const second = ok(await me.fetchOnce());
  assert.equal(second.file, null);
  assert.deepEqual(me.files(), [first.file]);
});

test('later runs fetch only what changed; what was deleted is counted and not written', async t => {
  const { google, me } = await filled(t);
  me.save(await me.fetchOnce());
  google.event(WORK, 'w1', { summary: 'Moved' });
  google.event(google.user.email, 'e2', { status: 'cancelled' });
  google.person('c2', { metadata: { deleted: true } });
  google.person('c4');
  google.mail('b1', { date: ago(0) });
  google.mail('b2', { date: ago(500) }); // an old mail that arrives late
  google.rescue('spam1');
  const { file, sources } = ok(await me.fetchOnce());
  const files = await unzip(join(me.folder, file));
  const base = `backthought-account/v1/google/${me.id}`;
  assert.deepEqual(lines(files[`${base}/calendar.jsonl`]).map(line => line.event.summary), ['Moved']);
  assert.deepEqual(lines(files[`${base}/contacts.jsonl`]).map(person => person.resourceName), ['people/c4']);
  assert.deepEqual(mailsOf(files), ['b1', 'b2', 'spam1']);
  assert.deepEqual([sources.calendar.counts.cancelled, sources.contacts.counts.deleted], [1, 1]);
});

test('markers that are too old: calendar and contacts are read again, mail from two days before the newest one', async t => {
  const { google, me } = await filled(t);
  me.save(await me.fetchOnce());
  google.mail('old-not-listed', { date: ago(8) });
  google.mail('within-overlap', { date: ago(4) });
  google.mail('new', { date: ago(0) });
  google.expireMarkers();
  const { file, sources } = ok(await me.fetchOnce());
  const files = await unzip(join(me.folder, file));
  assert.deepEqual(mailsOf(files), ['a1', 'new', 'within-overlap']);
  assert.deepEqual([sources.calendar.counts.readAgain, sources.calendar.counts.written, sources.contacts.counts.readAgain, sources.contacts.counts.written, sources.mail.counts.readAgain], [2, 4, 1, 3, 1]);
  me.save({ done: { sources } });
  assert.equal(ok(await me.fetchOnce()).file, null);
});

test('much mail comes in files of 200, the newest first, and none is lost when Google lists them in any order', async t => {
  const google = await fakeGoogle(t);
  google.shuffled = true;
  for (let i = 0; i < 450; i++) google.mail(`m${i}`, { date: ago(i / 20) }); // 22 days
  for (let i = 0; i < 30; i++) google.mail(`o${i}`, { date: ago(800) }); // all in one second
  google.mail('oldest', { date: '1996-01-01T00:00:00Z' });
  const me = account(t, google);
  const first = ok(await me.fetchOnce());
  assert.deepEqual([first.sources.mail.counts.written, first.sources.mail.more], [200, true]);
  me.save({ done: first });
  google.mail('arrived', { date: ago(0) }); // while the older ones still come
  const second = ok(await me.fetchOnce());
  const now = mailsOf(await unzip(join(me.folder, second.file)));
  assert.ok(now.includes('arrived') && now.length === 200 && !now.some(id => id.startsWith('o')));
  me.save({ done: second });
  const files = [first.file, second.file, ...await me.fetchAll()];
  const all = [];
  for (const file of files) all.push(...mailsOf(await unzip(join(me.folder, file))));
  assert.deepEqual(all.sort(), [...google.mails.keys()].sort(), 'each mail once');
});

test('a file ends before 50 MB, a larger mail comes alone, and one that is too large is counted', async t => {
  const google = await fakeGoogle(t);
  const MB = 1024 * 1024;
  for (const [id, size, days] of [['big0', 20, 1], ['big1', 20, 1], ['alone', 52, 40], ['big2', 20, 80], ['over', 1, 120], ['small', 1, 160]]) {
    google.mail(id, { date: ago(days), raw: Buffer.alloc(size * MB, `Subject: ${id}\n\nfilling text `) });
  }
  google.fault(/messages\/over$/u, 'huge');
  const me = account(t, google);
  const files = await me.fetchAll();
  const inEach = [];
  for (const file of files) inEach.push(mailsOf(await unzip(join(me.folder, file))));
  assert.deepEqual(inEach, [['big0', 'big1'], ['alone'], ['big2', 'small']]);
  const { mail } = me.kept.positions;
  assert.deepEqual([mail.pending, mail.later, mail.done], [[], {}, true]);
});

test('one source that fails leaves the others, and its position stays', async t => {
  const { google, me } = await filled(t);
  me.save(await me.fetchOnce());
  const before = structuredClone(me.kept.positions);
  google.event(WORK, 'w2');
  google.person('c9');
  google.fault(/connections$/u, { status: 403, body: { error: { code: 403, status: 'PERMISSION_DENIED', details: [{ reason: 'SERVICE_DISABLED' }] } } });
  const result = await me.fetchOnce();
  assert.equal(result.code, 0);
  const { calendar, contacts, mail } = result.done.sources;
  assert.deepEqual([calendar.status, contacts.status, contacts.error.code, mail.status], ['ok', 'failed', 'API_OFF', 'ok']);
  assert.deepEqual(contacts.position, before.contacts);
  assert.notDeepEqual(calendar.position, before.calendar);
});

test('a mail that always fails does not stop the others, and is given up after some runs', async t => {
  const { google, me } = await filled(t);
  google.fault(/messages\/a1$/u, { status: 500 }, Infinity);
  const first = ok(await me.fetchOnce());
  assert.deepEqual([first.sources.mail.counts.written, first.sources.mail.position.later, first.sources.mail.more], [2, { a1: 1 }, false]);
  me.save({ done: first });
  let last;
  for (let round = 2; round <= 5; round++) me.save({ done: last = ok(await me.fetchOnce()) });
  assert.deepEqual([last.sources.mail.counts.unreadable, last.sources.mail.position.later], [1, {}]);

  // Three in a row are an outage: the run stops, and nothing is given up.
  const other = account(t, google);
  for (let i = 0; i < 5; i++) google.mail(`n${i}`, { date: ago(0) });
  google.fault(/messages\/n\d$/u, { status: 503 }, Infinity);
  const outage = await other.fetchOnce();
  assert.equal(outage.done.sources.mail.error.code, 'UNAVAILABLE');
  const { pending, later } = outage.done.sources.mail.position;
  assert.equal(new Set([...pending, ...Object.keys(later)]).size, pending.length + Object.keys(later).length);
  assert.ok(['n0', 'n1', 'n2', 'n3', 'n4'].every(id => pending.includes(id) || later[id] === 1));
});

test('a mail that vanished is counted; wrong ids, types and depths never stop or break a file', async t => {
  const { google, me } = await filled(t);
  google.fault(/messages\/a2$/u, { body: { id: 'a2', labelIds: 'no list', raw: 'eHh4' } });
  google.fault(/messages\/a3$/u, { status: 404 });
  const calendar = google.calendars.get(WORK).events;
  let deep = 'x';
  for (let i = 0; i < 200; i++) deep = [deep];
  for (const [id, value] of Object.entries({ x1: { id: '' }, x2: { id: 7 }, x3: 'text', x4: null, x5: { id: 'x5', deep } })) calendar.set(id, { seq: 1, value });
  google.people.get('c1').value.resourceName = '../../c1';
  const { done } = await me.fetchOnce();
  assert.equal(done.sources.calendar.counts.unreadable, 5);
  assert.equal(done.sources.contacts.counts.unreadable, 1);
  assert.deepEqual([done.sources.mail.counts.gone, done.sources.mail.counts.written, done.sources.mail.position.later], [1, 1, { a2: 1 }]);
  const files = await unzip(join(me.folder, done.file));
  assert.ok(Object.keys(files).every(name => !name.includes('..')));
});

test('answers of a wrong form fail with one code: no object, no list, a page that leads to itself', async t => {
  for (const body of ['[]', 'nonsense', '{"connections":{}}', '{"nextPageToken":7}', '{"nextPageToken":"same"}']) {
    const { google, me } = await filled(t);
    google.fault(/connections$/u, { body }, Infinity);
    const { done } = await me.fetchOnce();
    assert.equal(done.sources.contacts.error.code, 'BAD_ANSWER', body);
    assert.equal(done.sources.contacts.position, null);
  }
});

test('fewer permissions: the rest works, and the run says which one is missing', async t => {
  const { google, me } = await filled(t);
  google.allowed = ['contacts'];
  const { done } = await me.fetchOnce();
  assert.deepEqual(Object.values(done.sources).map(source => source.status), ['not-allowed', 'ok', 'not-allowed']);
  assert.equal(google.requests(/calendar|gmail/u).length, 0);
});

test('a damaged position starts again from the beginning', async t => {
  const { me } = await filled(t);
  me.kept.positions = { calendar: { tokens: 7 }, contacts: { token: [] }, mail: { history: '5', pending: ['../x'] } };
  const { sources } = ok(await me.fetchOnce());
  assert.deepEqual([sources.calendar.counts.written, sources.contacts.counts.written, sources.mail.counts.written], [4, 3, 3]);
});

test('a calendar that was taken back does not stop the others', async t => {
  const { google, me } = await filled(t);
  google.fault(/calendars\/work-calendar/u, { status: 404 });
  const { sources } = ok(await me.fetchOnce());
  assert.deepEqual([sources.calendar.counts.calendarsRefused, sources.calendar.counts.written], [1, 3]);
  assert.equal(google.requests(calendarPath).length, 3);
});

test('at most one mail is in memory: the largest one, and many together', async t => {
  const google = await fakeGoogle(t);
  google.calendar('work');
  const report = `data:text/javascript,${encodeURIComponent("process.on('exit', () => process.stderr.write(`peak ${process.resourceUsage().maxRSS}\\n`))")}`;
  const peak = async me => {
    const result = await me.fetchOnce({ nodeArgs: ['--import', report] });
    ok(result);
    return Number(/peak (\d+)/u.exec(result.stderr)[1]) / 1024;
  };
  const empty = await peak(account(t, google));
  for (let i = 0; i < 9; i++) google.mail(`many${i}`, { date: ago(1), raw: Buffer.alloc(5 * 1024 * 1024, 'filling text ') });
  const many = await peak(account(t, google));
  google.mails.clear();
  google.mail('largest', { date: ago(1), raw: Buffer.alloc(48 * 1024 * 1024, 'filling text ') });
  const largest = await peak(account(t, google));
  t.diagnostic(`peak ${Math.round(empty)} MiB without mail, ${Math.round(many)} MiB with 9 mails of 5 MiB, ${Math.round(largest)} MiB with one of 48 MiB`);
  // The answer with the largest mail has 64 MiB. It is there twice for a moment: as it arrives, and as one piece.
  assert.ok(many < 260 && largest < 300);
});

test('a mail whose text breaks off, or that is another one than asked for, leaves no trace in the file', async t => {
  const { google, me } = await filled(t);
  const good = Buffer.alloc(300_000, 'filling text ').toString('base64url');
  google.fault(/messages\/a1$/u, { body: { id: 'a1', labelIds: [], raw: `${good}!!!!` } });
  google.fault(/messages\/a2$/u, { body: { id: 'a3', labelIds: [], raw: good } });
  const { file, sources } = ok(await me.fetchOnce());
  assert.deepEqual(mailsOf(await unzip(join(me.folder, file))), ['a3']);
  assert.ok(readFileSync(join(me.folder, file)).length < 10_000, 'the dropped bytes are cut off');
  assert.deepEqual(sources.mail.position.later, { a1: 1, a2: 1 });
  me.save({ done: { sources } });
  assert.equal(ok(await me.fetchOnce()).sources.mail.counts.written, 2, 'the next run tries them again');
});

test('an id in a saved position that is no id starts again and is never asked for', async t => {
  const { google, me } = await filled(t);
  me.save(await me.fetchOnce());
  me.kept.positions.mail.pending = ['../../x'];
  assert.equal(ok(await me.fetchOnce()).sources.mail.counts.written, 3);
  assert.equal(google.requests(/\.\./u).length, 0);
});

test('a file that cannot be written stops the whole run, and a finished file is never replaced', async t => {
  const { google, me } = await filled(t);
  const network = new NetworkWall({ port: google.port });
  t.after(() => network.close());
  const session = new Session(network, google.client, me.id, 'plumword-refresh-0', () => {});
  await assert.rejects(fetchAccount(session, { account: me.id, folder: join(me.folder, 'gone'), positions: {} }), error => error.code === 'FILE');

  writeFileSync(join(me.folder, 'same.zip'), 'finished');
  const zip = new ZipWriter(me.folder, 'same');
  zip.begin('a');
  zip.end();
  assert.throws(() => zip.finish(), error => error.code === 'FILE');
  zip.abort();
  assert.equal(readFileSync(join(me.folder, 'same.zip'), 'utf8'), 'finished');
});

test('a calendar that is hidden in the list is read too, and an id that is no part of an address is only counted', async t => {
  const { google, me } = await filled(t);
  google.calendar('tucked-away', { hidden: true });
  google.event('tucked-away', 'h1');
  for (const id of ['..', 'a/b', 'a\\b', '\ud800']) google.calendar(id);
  const { calendar } = ok(await me.fetchOnce()).sources;
  assert.deepEqual([calendar.counts.written, calendar.counts.calendars, calendar.counts.calendarsRefused], [5, 3, 4]);
});

test('one mail that Google always refuses does not hold back the older ones', async t => {
  for (const status of [400, 403]) {
    const { google, me } = await filled(t);
    google.fault(/messages\/a1$/u, { status }, Infinity);
    const { mail } = ok(await me.fetchOnce()).sources;
    assert.deepEqual([mail.counts.written, mail.position.pending, mail.position.later], [2, [], { a1: 1 }]);
  }
});
