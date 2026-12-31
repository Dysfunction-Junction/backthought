// A-70 (D-28): `search`, `timeline` and `show` through the command line. All data is synthetic.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import * as importers from 'importers';
import { decodeKeyring, decodeVaultMetadata, ensureCollectionKeys, VaultWriter } from 'vault';
import { syntheticEmail, writeZipArchive } from 'importers/fixtures';
import { parseCommandLine, parseCursor } from '../dist/args.js';
import * as derive from '../dist/derive.js';
import { printable, withoutHtml } from '../dist/html.js';
import { cleanEnv, initVault, PASSPHRASE, runBin, runInline, scratch } from './helpers.mjs';

const { DERIVER_VERSION, displayText, itemTitle, loadProjection, MAX_DERIVE_BYTES, MAX_TEXT_BYTES } = derive;
const WORDS = { plain: 'plovastrine', html: 'mirquellon', partner: 'tazzelwick', event: 'quellivarn', person: 'Zorvelda' };

const mail = (id, date, subject, body, type = 'text/plain') => [
  `From ${id}@xxx Tue Apr 11 14:30:00 +0000 2023`, `From: <${syntheticEmail('sender')}>`, `To: <${syntheticEmail('to')}>`,
  ...(date ? [`Date: ${date}`] : []), ...(subject ? [`Subject: ${subject}`] : []), `Content-Type: ${type}; charset="utf-8"`, '', body, '',
].join('\r\n');

const CALENDAR = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:1', 'DTSTART;VALUE=DATE:20240310', `SUMMARY:Party ${WORDS.event}`,
  'DESCRIPTION:<p>Bring <b>cake</b></p><script>alert(1)</script><a href="x">link</a>', 'END:VEVENT', 'END:VCALENDAR', '',
].join('\r\n');
const CONTACT = ['BEGIN:VCARD', 'VERSION:3.0', `FN:${WORDS.person} Example`, 'END:VCARD', ''].join('\r\n');

/** Add one plain text item with the vault writer: no importer makes one. */
function plantText(home, text) {
  const directory = join(home, 'vault');
  const collection = 'me/test-only-notes';
  const vaultId = decodeVaultMetadata(readFileSync(join(directory, 'VAULT.json'))).vault_id;
  const keyId = ensureCollectionKeys(join(directory, 'keyring', 'keyring.json'), vaultId, { passphrase: PASSPHRASE }, 'me', [collection]).keyIds.get(collection);
  const unlocked = decodeKeyring(readFileSync(join(directory, 'keyring', 'keyring.json')), { passphrase: PASSPHRASE }, vaultId);
  const writer = VaultWriter.open(directory, unlocked);
  try {
    const bytes = Buffer.from(text, 'utf8');
    const size = bytes.length;
    const [blob] = writer.appendBatch([{ type: 'blob', keyId, plaintext: bytes }]);
    writer.appendBatch([{ type: 'event', keyId, event: {
      ts: '2026-12-17T00:00:00Z', kind: 'item.imported', profile: 'me', collection, sensitivity: 'personal', source: 'test-only', tags: [],
      body: { blob: blob.id, path: 'note.txt', mime: 'text/plain', size, item_key: 'a'.repeat(64) },
    } }]);
  } finally {
    writer.release();
  }
}

async function home(t) {
  const dir = scratch(t, 'foundry-read-');
  const { home: vault, recoveryKey } = await initVault(dir);
  const run = (argv, options = {}) => runInline(dir, [...argv, '--vault', vault, '--passphrase-stdin'], { stdin: `${PASSPHRASE}\n`, ...options });
  const ok = async (argv, options) => {
    const result = await run(argv, options);
    assert.equal(result.code, 0, `${argv.join(' ')}: ${result.stderr}`);
    return result.stdout;
  };
  const json = async (argv, options) => JSON.parse(await ok([...argv, '--json'], options));
  const add = async (name, entries, options = []) => {
    const path = join(dir, name);
    await writeZipArchive(path, entries.map(([file, text]) => ({ path: file, data: Buffer.from(text, 'utf8'), compression: 'deflate' })));
    await ok(['import', path, ...options]);
  };
  await add('owner.zip', [
    ['Takeout/Mail/All.mbox', mail(1, 'Tue, 11 Apr 2023 14:30:00 +0000', 'Plain news', `I don't know ${WORDS.plain}.\u001b[2J`)
      + mail(2, 'Wed, 12 Apr 2023 08:00:00 +0000', 'Web page', `<html><body><p>Hello ${WORDS.html}</p><img src=x></body></html>`, 'text/html')
      + mail(3, 'Tue, 01 Jan 1901 00:00:00 +0000', '', 'An old message.')],
    ['Takeout/Calendar/home.ics', CALENDAR],
    ['Takeout/Contacts/All/All.vcf', CONTACT],
  ]);
  return { dir, vault, recoveryKey, run, ok, json, add };
}

test('search, timeline and show: dates, titles, filters, paging, readable text without HTML', async t => {
  const h = await home(t);
  const one = async query => {
    const { results } = await h.json(['search', query]);
    assert.equal(results.length, 1, query);
    return results[0];
  };
  const plain = await one("don't");
  assert.equal(plain.title, 'Plain news');
  assert.equal(plain.itemDate, '2023-04-11T14:30:00.000Z');
  assert.equal(plain.date, plain.itemDate);
  assert.match(plain.importedAt, /^20\d\d-/u);
  assert.notEqual(plain.importedAt, plain.itemDate);
  assert.equal((await one('plovas')).itemId, plain.itemId, 'part of the last word');
  const person = await one(WORDS.person);
  assert.deepEqual([person.itemDate, person.date, person.title], [null, null, `${WORDS.person} Example`]);
  assert.match(await h.ok(['search', WORDS.person]), /^imported 20\d\d-\S+ {2}\S+ {2}event \d+ {2}.*Zorvelda/u);
  assert.match(await h.ok(['search', WORDS.plain]), /^2023-04-11T\S+ {2}\S+ {2}event \d+ {2}.*plovastrine/u);

  // Dates filter the item date; the import time has its own filter.
  const hits = async (...argv) => (await h.json(['search', ...argv])).results.length;
  assert.equal(await hits(WORDS.plain, '--from', '2023-04-11', '--until', '2023-04-12'), 1);
  assert.equal(await hits(WORDS.plain, '--from', '2024-01-01'), 0);
  assert.equal(await hits(WORDS.person, '--from', '1900-01-01'), 0, 'no item date');
  assert.equal(await hits(WORDS.person, '--imported-from', '2020-01-01'), 1);
  assert.equal(await hits(WORDS.person, '--imported-until', '2020-01-01'), 0);

  // No searchable word, and a bad raw expression.
  for (const query of ['', '!!', '"', '*']) assert.equal(await h.ok(['search', query]), 'No results.\n', query);
  assert.equal(await hits(`${WORDS.plain} OR ${WORDS.html}`), 0);
  assert.equal(await hits(`${WORDS.plain} OR ${WORDS.html}`, '--fts'), 2);
  const bad = await h.run(['search', "secretish'", '--fts', '--debug']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /\[USAGE\]/u);
  assert.ok(!bad.stderr.includes('secretish'), bad.stderr);
  const long = await h.run(['search', 'a b c '.repeat(3) + Array.from({ length: 101 }, (_, i) => `w${i}`).join(' ')]);
  assert.deepEqual([long.code, /\[USAGE\]/u.test(long.stderr)], [1, true]);

  // The timeline.
  const all = await h.json(['timeline']);
  assert.deepEqual(all.items.map(item => item.title), [`Party ${WORDS.event}`, 'Web page', 'Plain news', null]);
  assert.equal(all.items[0].itemDate, '2024-03-10T00:00:00.000Z');
  assert.equal(all.items[3].itemDate, '1901-01-01T00:00:00.000Z');
  assert.equal(all.next, null);
  assert.match(all.items[2].snippet, /^I don't know plovastrine\./u, 'the body, not the header lines');
  assert.match(all.items[1].snippet, /^Hello mirquellon/u);
  assert.match(await h.ok(['timeline']), /event \d+ {2}Plain news \| I don't know/u);
  // The newest match, also when an older one matches better.
  const sorted = (await h.json(['search', 'Plain OR news OR Hello OR old', '--fts', '--sort', 'newest'])).results;
  assert.deepEqual(sorted.map(hit => hit.itemDate.slice(0, 4)), ['2023', '2023', '1901']);
  assert.equal(sorted[0].title, 'Web page');
  assert.deepEqual(Object.keys(sorted[0]), Object.keys(plain));
  assert.ok(all.items.every(item => [...item.snippet].length <= 200));
  const withUndated = await h.json(['timeline', '--undated']);
  assert.equal(withUndated.items.at(-1).itemId, person.itemId);
  const pages = [];
  for (let next; next !== null;) {
    const page = await h.json(['timeline', '--undated', '--limit', '2', ...(next ? ['--before', next] : [])]);
    pages.push(...page.items.map(item => item.itemId));
    next = page.next;
  }
  assert.deepEqual(pages, withUndated.items.map(item => item.itemId));
  const text = await h.ok(['timeline', '--limit', '1']);
  assert.match(text, /^2024-03-10T\S+ {2}\S+ {2}event \d+ {2}[^\n]*\nMore items: add --before 2024-03-10T00:00:00\.000Z_\d+\n$/u);
  assert.equal(await h.ok(['timeline', '--source', 'none']), 'No items.\n');

  // One item.
  const shown = await h.json(['show', plain.itemId]);
  assert.deepEqual([shown.title, shown.itemDate, shown.importedAt, shown.profile, shown.truncated],
    ['Plain news', plain.itemDate, plain.importedAt, 'me', false]);
  assert.ok(shown.text.includes(`I don't know ${WORDS.plain}.`));
  assert.ok(!(await h.ok(['show', plain.itemId])).includes('\u001b'), 'stored text cannot steer the terminal');
  const event = await h.json(['show', (await one(WORDS.event)).itemId]);
  assert.match(event.text, /Bring +cake/u);
  assert.ok(event.text.includes('link'));
  const page = await h.json(['show', (await one(WORDS.html)).itemId]);
  for (const { text: value } of [event, page]) assert.doesNotMatch(value, /<\/?(?:p|b|a|img|script|html|body)\b|alert/u);
});

test('hidden, erased and redacted items appear in none of the three commands, and show answers as for an unknown id', async t => {
  const h = await home(t);
  await h.ok(['consent', 'record', 'partner', '--basis', 'exported-by-them']);
  await h.add('partner.zip', [['Takeout/Mail/All.mbox', mail(9, 'Thu, 13 Apr 2023 08:00:00 +0000', 'Partner', `Text ${WORDS.partner}.`)]],
    ['--profile', 'partner']);
  const id = async word => (await h.json(['search', word])).results[0];
  const redacted = await id(WORDS.plain);
  const collection = await id(WORDS.event);
  const erased = await id(WORDS.partner);
  for (const item of [redacted, collection, erased]) assert.equal((await h.run(['show', item.itemId])).code, 0);
  const listed = (await h.json(['timeline', '--undated'])).items.length;

  // Stop each erasure after its event, before the keys and the index change: the item is hidden, and the index is stale.
  const collections = (await h.json(['collection', 'list', '--reveal'])).collections.map(entry => entry.name ?? entry.collection);
  const calendar = collections.find(name => name.includes('calendar'));
  const stop = { hooks: { eraseCheckpoint: point => { if (point === 'after-event') throw new Error('TEST ONLY stop'); } } };
  assert.equal((await h.run(['collection', 'erase', calendar, '--confirm', calendar], stop)).code, 2);
  const unknown = await h.run(['show', '99999999']);
  assert.deepEqual([unknown.code, unknown.stdout], [2, '']);
  assert.match(unknown.stderr, /\[NOT_FOUND\]/u);
  const gone = async (item, word) => {
    const result = await h.run(['show', item.itemId]);
    assert.deepEqual([result.code, result.stdout, result.stderr], [2, '', unknown.stderr], word);
    assert.deepEqual((await h.json(['search', word])).results, [], word);
    assert.ok(!(await h.json(['timeline', '--undated'])).items.some(entry => entry.itemId === item.itemId), word);
  };
  await gone(collection, WORDS.event);
  await h.ok(['collection', 'erase', calendar, '--confirm', calendar]);
  await gone(collection, WORDS.event);
  await h.ok(['redact', String(redacted.eventSeq), '--confirm', String(redacted.eventSeq)]);
  await gone(redacted, WORDS.plain);
  await h.ok(['profile', 'erase', 'partner', '--confirm', 'partner']);
  await gone(erased, WORDS.partner);
  assert.equal((await h.json(['timeline', '--undated'])).items.length, listed - 3);
});

test('the query, the item id and the timeline position arrive on stdin line 2', async t => {
  const h = await home(t);
  const stdin = value => ({ stdin: `${PASSPHRASE}\n${value}\n` });
  const { results } = await h.json(['search', '--query-stdin'], stdin("  don't  "));
  assert.equal(results.length, 1);
  assert.deepEqual((await h.json(['search', '--query-stdin'], stdin(''))).results, []);
  assert.equal((await h.json(['show', '--id-stdin'], stdin(results[0].itemId))).title, 'Plain news');
  assert.equal((await h.run(['show', '--id-stdin'], stdin(''))).code, 2);
  const first = await h.json(['timeline', '--limit', '1']);
  const second = await h.json(['timeline', '--before-stdin'], stdin(first.next));
  assert.equal(second.items.length, 3);
  // The recovery key, CRLF line endings, and the shipped bin with its worker thread.
  const bin = runBin(h.dir, ['show', '--id-stdin', '--json', '--vault', h.vault, '--recovery-key-stdin'],
    { stdin: `${h.recoveryKey}\r\n${results[0].itemId}\r\n` });
  assert.equal(bin.code, 0, bin.stderr);
  assert.equal(JSON.parse(bin.stdout).title, 'Plain news');
  for (const input of [PASSPHRASE, `${PASSPHRASE}\nplanted-one\nplanted-two\n`]) {
    const refused = await h.run(['search', '--query-stdin', '--debug'], { stdin: input });
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /exactly two lines/u);
    assert.ok(!refused.stderr.includes('planted') && !refused.stderr.includes(PASSPHRASE));
  }
  const wrong = await h.run(['timeline', '--before-stdin', '--debug'], stdin('planted-position'));
  assert.equal(wrong.code, 1);
  assert.ok(!wrong.stderr.includes('planted'));
});

test('arguments: stdin values need a stdin credential, and positions and dates are checked', () => {
  const parse = argv => parseCommandLine(argv, cleanEnv());
  const usage = argv => assert.throws(() => parse(argv), error => error.code === 'USAGE' && !error.message.includes('planted'), argv.join(' '));
  for (const argv of [
    ['search', '--query-stdin'], ['show', '--id-stdin'], ['timeline', '--before-stdin'], ['show'], ['show', ''],
    ['timeline', '--before', 'planted'], ['timeline', '--before', '2024-01-01T00:00:00.000Z_0'], ['timeline', '--before', 'undated_5'],
    ['timeline', '--before', '2024-13-01T00:00:00.000Z_5'], ['timeline', '--from', '+012345-01-01T00:00:00Z'],
    ['timeline', '--before', '2024-01-01T00:00:00.000Z_5', '--before-stdin', '--passphrase-stdin'], ['timeline', '--tier', 'public'],
    ['search', 'q', '--imported-from', 'planted'], ['search', 'q', '--sort', 'planted'], ['search', 'q', '--sort', 'Newest'], ['timeline', '--sort', 'newest'], ['show', '1', '--limit', '3'],
  ]) usage(argv);
  // The secret guard refuses a value next to the flag that reads it from stdin, and any extra word.
  for (const argv of [['search', 'planted', '--query-stdin', '--passphrase-stdin'], ['show', '1', '--id-stdin', '--passphrase-stdin'],
    ['timeline', 'planted'], ['show', '1', 'planted']]) assert.throws(() => parse(argv), /secrets/iu);
  assert.deepEqual(parse(['timeline', '--undated', '--before', 'undated_5']).before, { sourceAt: null, eventSeq: 5 });
  assert.deepEqual(parseCursor('2024-01-01T00:00:00.000Z_5', false), { sourceAt: '2024-01-01T00:00:00.000Z', eventSeq: 5 });
  assert.equal(parse(['search', 'q', '--sort', 'newest']).filters.sort, 'newest');
  const parsed = parse(['search', 'q', '--fts', '--imported-from', '2024-01-01', '--imported-until', '2025-01-01']);
  assert.deepEqual([parsed.filters.fts, parsed.filters.importedFrom, parsed.filters.importedUntil], [true, '2024-01-01', '2025-01-01']);
});

const ALL_DAY = [
  'BEGIN:VCALENDAR', 'X-WR-CALNAME:Home', 'BEGIN:VEVENT', 'SUMMARY:Trip', 'DTSTART;VALUE=DATE:20241224', 'DTEND;VALUE=DATE:20241227', 'END:VEVENT',
  'BEGIN:VEVENT', 'SUMMARY:One day', 'DTSTART:20240229', 'DTEND:20240301', 'END:VEVENT',
  'BEGIN:VEVENT', 'SUMMARY:Bad end', 'DTSTART:20240229', 'DTEND:20240229', 'END:VEVENT',
  'BEGIN:VEVENT', 'SUMMARY:No end', 'DTSTART:20240229', 'END:VEVENT',
  'BEGIN:VEVENT', 'SUMMARY:Timed', 'DTSTART:20241224T000000Z', 'DTEND:20241225T000000Z', 'END:VEVENT', 'END:VCALENDAR', '',
].join('\r\n');

test('show writes an all-day event as days, with the last day included; timed events stay instants', () => {
  assert.equal(displayText(importers, 'text/calendar', [Buffer.from(ALL_DAY)]).text, [
    'Calendar: Home', '', 'Event: Trip', 'Start: 2024-12-24', 'End: 2024-12-26', '', 'Event: One day', 'Start: 2024-02-29', 'End: 2024-02-29', '',
    'Event: Bad end', 'Start: 2024-02-29', 'End: 2024-02-29', '', 'Event: No end', 'Start: 2024-02-29', '',
    'Event: Timed', 'Start: 2024-12-24T00:00:00Z', 'End: 2024-12-25T00:00:00Z',
  ].join('\n'));
});

const ZONES = [
  'BEGIN:VCALENDAR', 'X-WR-CALNAME:Zones', 'BEGIN:VEVENT', 'SUMMARY:Zoned brimquastle', 'DTSTART;TZID=America/Chicago:20261222T090000',
  'DTEND;TZID=America/New_York:20261222T113000', 'END:VEVENT',
  'BEGIN:VEVENT', 'SUMMARY:Floating', 'DTSTART:20261222T090000', 'DTEND:20261222T100000', 'END:VEVENT',
  'BEGIN:VEVENT', 'SUMMARY:Instant', 'DTSTART:20261222T090000Z', 'DTEND:20261222T040000-0600', 'END:VEVENT',
  'BEGIN:VEVENT', `SUMMARY:Long name`, `DTSTART;TZID=${'z'.repeat(65)}:20261222T090000`, 'END:VEVENT',
  'BEGIN:VEVENT', 'SUMMARY:UTC', 'DTSTART;TZID=Etc/UTC:20261222T090000', 'END:VEVENT', 'END:VCALENDAR', '',
].join('\r\n');

test('show writes a time with a zone name or without any zone as wall-clock time; the item date is still read as UTC', async t => {
  const h = await home(t);
  await h.add('zones.zip', [['Takeout/Calendar/zones.ics', ZONES]]);
  const [hit] = (await h.json(['search', 'brimquastle'])).results;
  const shown = await h.json(['show', hit.itemId]);
  assert.equal(shown.text, [
    'Calendar: Zones', '', 'Event: Zoned brimquastle', 'Start: 2026-12-22T09:00:00 (America/Chicago)', 'End: 2026-12-22T11:30:00 (America/New_York)', '',
    'Event: Floating', 'Start: 2026-12-22T09:00:00', 'End: 2026-12-22T10:00:00', '',
    'Event: Instant', 'Start: 2026-12-22T09:00:00Z', 'End: 2026-12-22T10:00:00Z', '',
    'Event: Long name', 'Start: 2026-12-22T09:00:00', '', 'Event: UTC', 'Start: 2026-12-22T09:00:00Z',
  ].join('\n'));
  assert.deepEqual([shown.itemDate, hit.itemDate], ['2026-12-22T09:00:00.000Z', '2026-12-22T09:00:00.000Z']);
});

test('the indexed text of times with and without a zone is the same as in v0.1', async () => {
  // Checked against the code before the zone names were shown. If it changes, DERIVER_VERSION must change too.
  const { version, derive: chunks } = await loadProjection();
  assert.equal(version, 2);
  assert.deepEqual([...chunks({ mime: 'text/calendar' }, [Buffer.from(ZONES)])], [[
    'Calendar: Zones', '', 'Event: Zoned brimquastle', 'Start: 2026-12-22T09:00:00Z', 'End: 2026-12-22T11:30:00Z', '',
    'Event: Floating', 'Start: 2026-12-22T09:00:00Z', 'End: 2026-12-22T10:00:00Z', '',
    'Event: Instant', 'Start: 2026-12-22T09:00:00Z', 'End: 2026-12-22T10:00:00Z', '',
    'Event: Long name', 'Start: 2026-12-22T09:00:00Z', '', 'Event: UTC', 'Start: 2026-12-22T09:00:00Z',
  ].join('\n')]);
});

test('the indexed text of an all-day event is the same as in v0.1, with the same deriver version', async () => {
  // This text was checked against the code before the all-day change. If it changes, DERIVER_VERSION must change too.
  const { version, derive: chunks } = await loadProjection();
  assert.deepEqual([version, DERIVER_VERSION], [2, 2]);
  assert.deepEqual([...chunks({ mime: 'text/calendar' }, [Buffer.from(ALL_DAY)])], [[
    'Calendar: Home', '', 'Event: Trip', 'Start: 2024-12-24T00:00:00Z', 'End: 2024-12-27T00:00:00Z', '',
    'Event: One day', 'Start: 2024-02-29T00:00:00Z', 'End: 2024-03-01T00:00:00Z', '',
    'Event: Bad end', 'Start: 2024-02-29T00:00:00Z', 'End: 2024-02-29T00:00:00Z', '', 'Event: No end', 'Start: 2024-02-29T00:00:00Z', '',
    'Event: Timed', 'Start: 2024-12-24T00:00:00Z', 'End: 2024-12-25T00:00:00Z',
  ].join('\n')]);
});

test('a timeline snippet of a mail starts at its body, or is the sender when the first chunk holds no body', () => {
  const { timelineText } = derive;
  const from = `Ann <${syntheticEmail('ann')}>`;
  const head = `Subject: Hi\nFrom: ${from}\nTo: x\nDate: 2024-01-01T00:00:00Z`;
  const mime = 'message/rfc822';
  assert.equal(timelineText(mime, `${head}\n\nFrom: a line of the body\nSubject: too\n\nTo: end`), 'From: a line of the body\nSubject: too\n\nTo: end');
  assert.equal(timelineText(mime, `${head}\n\n<p>Hello <b>you</b></p>`).trim(), 'Hello  you');
  for (const none of [head, `${head}\n\n`, `${head}\n\n<img src=x>`]) assert.equal(timelineText(mime, none), from, none);
  assert.equal(timelineText(mime, 'Subject: From: x'), '');
  assert.equal(timelineText(mime, null), '');
  for (const type of ['text/plain', 'text/calendar', 'text/vcard']) assert.equal(timelineText(type, `${head}\n\nBody`), `${head}\n\nBody`);
});

test('markup in a plain text item is kept in show, search and timeline; in a mail it is removed', async t => {
  const h = await home(t);
  plantText(h.vault, 'Use <button>Submit</button> for\u0007 the zorblatticle form.');
  const literal = 'Use <button>Submit</button> for';
  const [hit] = (await h.json(['search', 'zorblatticle'])).results;
  assert.ok(hit.snippet.startsWith(literal), hit.snippet);
  const row = (await h.json(['timeline', '--undated'])).items.find(item => item.itemId === hit.itemId);
  assert.ok(row.snippet.startsWith(literal), row.snippet);
  assert.ok((await h.json(['show', hit.itemId])).text.startsWith(literal));
  for (const argv of [['search', 'zorblatticle'], ['timeline', '--undated'], ['show', hit.itemId]]) {
    const text = await h.ok(argv);
    assert.ok(text.includes(`${literal} the`), argv[0]);
    assert.ok(!text.includes('\u0007'), argv[0]);
  }
  assert.doesNotMatch(displayText(importers, 'message/rfc822', [Buffer.from(mail(1, '', 'Sub', 'Use <button>Submit</button>'))]).text, /<\/?button/u);
  assert.equal(itemTitle('Use <b>', 'Text/Plain; charset=utf-8', null), 'Use <b>');
  assert.equal(itemTitle('Use <b>', 'message/rfc822', null), 'Use');
});

test('a MIME type that names an Object.prototype member gives no title', () => {
  for (const mime of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) assert.equal(itemTitle(null, mime, 'hello'), null, mime);
});

test('withoutHtml takes linear time on a long run of spaces', () => {
  // The first version took 8 s for 80,000 spaces, and four times as long for each doubling.
  const started = performance.now();
  assert.equal(withoutHtml(`<p>${' '.repeat(200_000)}x \t\ny`), `${' '.repeat(200_001)}x\ny`);
  const took = performance.now() - started;
  assert.ok(took < 5_000, `${Math.round(took)} ms`);
});

test('only <style> and <script> blocks are dropped, not elements whose names start the same way', () => {
  assert.equal(withoutHtml('a<stylesheet>keep</stylesheet><style>x</style>b').replace(/ +/gu, ' '), 'a<stylesheet>keep b');
  assert.equal(withoutHtml('a<scripture>keep</scripture><script>x</script>b').replace(/ +/gu, ' '), 'a<scripture>keep b');
  for (const open of ['<style>', '<STYLE type="a">', '<style\n>', '<style/>']) assert.equal(withoutHtml(`a${open}x</style>b`), 'a b', open);
});

test('displayText says when text was cut, by the input limit and by the text limit', () => {
  const show = (mime, bytes) => displayText(importers, mime, [Buffer.from(bytes)]);
  assert.deepEqual(show('text/plain', 'short\r\ntext'), { text: 'short\ntext', truncated: false });
  assert.deepEqual(show('image/png', 'x'), { text: null, truncated: false });
  assert.equal(show('text/plain', 'x'.repeat(MAX_TEXT_BYTES)).truncated, false, 'an exact fit is not cut');
  const over = show('text/plain', 'x'.repeat(MAX_TEXT_BYTES + 1));
  assert.deepEqual([over.text.length, over.truncated], [MAX_TEXT_BYTES, true]);
  const large = Buffer.alloc(MAX_DERIVE_BYTES + 1, 'z');
  large.write(mail(1, '', 'Large', 'Readable part.'));
  assert.equal(show('message/rfc822', large).truncated, true);
  const events = `BEGIN:VCALENDAR\r\n${`BEGIN:VEVENT\r\nSUMMARY:${'e'.repeat(1000)}\r\nEND:VEVENT\r\n`.repeat(1100)}END:VCALENDAR\r\n`;
  assert.equal(show('text/calendar', events).truncated, true);
  // A calendar is parsed only up to 4 MiB: the event after the padding is not shown, and the result says it was cut.
  const padded = `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nSUMMARY:first\r\nEND:VEVENT\r\n${'X-PAD:x\r\n'.repeat(500_000)}BEGIN:VEVENT\r\nSUMMARY:last\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
  const calendar = show('text/calendar; charset=utf-8', padded);
  assert.deepEqual([calendar.text, calendar.truncated], ['Event: first', true]);
});

test('titles come from the first line of the text; HTML and control characters are removed for display', () => {
  for (const [stored, mime, head, expected] of [
    [null, 'message/rfc822', 'Subject: Hello\nFrom: x', 'Hello'], [null, 'message/rfc822', 'Subject: (no subject)\nFrom: x', null],
    [null, 'message/rfc822', 'Subject: \nSubject: body', null], [null, 'text/vcard', 'Contact: A B\nPhones: 1', 'A B'],
    [null, 'text/calendar', 'Calendar: Home\n\nEvent: x', 'Home'], [null, 'text/calendar', 'Event: (untitled event)', null],
    [null, 'text/plain', 'Subject: not a mail', null], [null, null, null, null], ['Stored', 'message/rfc822', 'Subject: x', 'Stored'],
    [null, 'message/rfc822', `Subject: ${'🎉'.repeat(300)}`, '🎉'.repeat(200)], [null, 'message/rfc822', 'Subject: <b>x</b>', 'x'],
  ]) assert.equal(itemTitle(stored, mime, head), expected, String(head).slice(0, 40));

  const address = `Name <${syntheticEmail('a')}>`;
  for (const same of [address, 'a < b > c', 'List<String>', '1 <2', '&amp;', '<https://example.invalid/?a=b>',
    `<mailto:${syntheticEmail('a')}>`, 'std::vector<std::string>', '<not a tag>']) assert.equal(withoutHtml(same), same);
  for (const [html, expected] of [
    ['x<br>y', 'x\ny'], [`<b>${address}</b>`, ` ${address}`], ['<<b>script>', '< script>'], ['<SCRIPT>a</SCRIPT >b', ' a b'],
    ['a<style>p{}</style>b', 'a b'], ['<!-- c -->d', ' d'], ['<p>&lt;b&gt;</p>', ' &lt;b&gt;'], ['cut <img src=x', 'cut < img src=x'],
  ]) assert.equal(withoutHtml(html).replace(/\n$/u, ''), expected, html);
  for (const tag of ['<dialog open>', '<marquee>', '<applet>', '<path d="M0">', '<o:p>', '</o:p>', '<x onclick=alert(1)>', '<x/onclick=y>',
    '<x a b onclick=y>', '</unknown>', '<!DOCTYPE html>', '<![endif]>', '<?xml version="1.0"?>']) {
    assert.equal(withoutHtml(`l${tag}r`), 'l r', tag);
  }
  assert.doesNotMatch(withoutHtml(`<img alt="a>b" title="<c" ${'x'.repeat(9000)}>`), /<\/?img/iu);
  const started = Date.now();
  for (const piece of ['<b ', '<style>', '<!--', '<script', '</p', '<', '<x a', '<x:', 'x ', '\n', ' \n', '\t', '<a ', '<a a', '<a:a',
    '<br ', '</a ', '<style ', '<style>x</style>', '<stylesheet', '<!-- -->', '<!-- ', '&amp;', '<p>', 'a']) {
    for (const start of ['<p>', '<p><a ', '<p><a', '<p></a']) withoutHtml(start + piece.repeat(Math.floor(MAX_TEXT_BYTES / piece.length)));
  }
  assert.ok(Date.now() - started < 20_000, 'linear time on hostile text');
  assert.equal(printable('a\u001b[31mb\u0007\u009bc\n\td\u202e'), 'a[31mbc\n\td');
});
