// A-82, end to end: the fake Google, the fetcher as its own process, and the real `import` into a vault of the test.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { writeZipArchive } from '../../importers/dist/fixtures/generators.js';
import { BIN, cleanEnv, initVault, PASSPHRASE, runInline } from '../../cli/test/helpers.mjs';
import { address } from './fake-google.mjs';
import { account, fakeGoogle, scratch } from './helpers.mjs';

async function home(t) {
  const dir = scratch(t);
  const { home: vault } = await initVault(dir);
  const json = async argv => {
    const result = await runInline(dir, [...argv, '--vault', vault, '--passphrase-stdin', '--json'], { stdin: `${PASSPHRASE}\n` });
    assert.equal(result.code, 0, `${argv[0]}: ${result.stderr}`);
    return JSON.parse(result.stdout);
  };
  const add = async path => {
    const { itemsAdded, itemsAlreadyPresent } = await json(['import', path]);
    return [itemsAdded, itemsAlreadyPresent];
  };
  const hits = async word => (await json(['search', word])).results;
  return { dir, json, add, hits };
}

async function filled(t) {
  const google = await fakeGoogle(t);
  google.calendar('work', { summary: 'Garden work' });
  google.event('work', 'e1', { summary: 'aldervane meeting', organizer: { displayName: 'Bo Example', email: address('bo') } });
  google.event('work', 'e2', { summary: 'brackenfell lunch' });
  google.person('c1', { names: [{ displayName: 'Corrie Dale' }], phoneNumbers: [{ value: '555-0100' }] });
  google.mail('m1', { subject: 'dunmarrow plans', labelIds: ['INBOX', 'Label_7'] });
  google.mail('m2', { subject: 'eskerlight news', date: '2019-04-05T06:07:08Z' });
  return { google, me: account(t, google) };
}

test('fetch and import: a first run, a run without changes, a changed event, a new mail, a lost position', async t => {
  const { google, me } = await filled(t);
  const vault = await home(t);
  const addAll = async () => {
    const all = [0, 0];
    for (const file of await me.fetchAll()) (await vault.add(join(me.folder, file))).forEach((count, i) => { all[i] += count; });
    return all;
  };
  assert.deepEqual(await addAll(), [5, 0]);
  for (const word of ['aldervane', 'brackenfell', 'Corrie', 'dunmarrow', 'eskerlight']) assert.equal((await vault.hits(word)).length, 1, word);
  assert.equal((await vault.json(['timeline'])).items.length, 5, 'everything has its date');

  assert.deepEqual(await me.fetchAll(), [], 'nothing new makes no file');

  google.event('work', 'e1', { summary: 'aldervane meeting, moved to fallowmere' });
  google.mail('m3', { subject: 'greywether', date: new Date().toISOString() });
  assert.deepEqual(await addAll(), [2, 0]);
  assert.equal((await vault.hits('aldervane')).length, 1, 'one event, in its newest version');
  assert.equal((await vault.hits('fallowmere')).length, 1);
  assert.equal((await vault.hits('greywether')).length, 1);

  me.kept.positions = {};
  assert.deepEqual(await addAll(), [0, 6], 'everything comes again, and nothing is stored twice');

  google.person('c1', { names: [{ displayName: 'Corrie Dale' }], nicknames: [{ value: 'hollinside' }] });
  google.mail('m1', { subject: 'dunmarrow plans', text: 'inverlay' }); // Gmail does not change a mail; if it did, one is shown
  assert.deepEqual(await addAll(), [2, 0]);
  for (const word of ['Corrie', 'hollinside', 'dunmarrow', 'inverlay']) assert.equal((await vault.hits(word)).length, 1, word);
  assert.equal((await vault.hits('aldervane')).length, 1);
});

test('the import of an account file makes no network call', async t => {
  const { me } = await filled(t);
  const [file] = await me.fetchAll();
  const vault = await home(t);
  const log = join(vault.dir, 'attempts.log');
  writeFileSync(log, '');
  const preload = pathToFileURL(fileURLToPath(new URL('../../cli/test/gates/offline-preload.mjs', import.meta.url))).href;
  const result = spawnSync(process.execPath, ['--import', preload, BIN, 'import', join(me.folder, file), '--vault', join(vault.dir, 'home'), '--passphrase-stdin', '--json'],
    { input: `${PASSPHRASE}\n`, encoding: 'utf8', env: { ...cleanEnv(), CLI_OFFLINE_LOG: log }, windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).itemsAdded, 5);
  assert.equal(readFileSync(log, 'utf8'), '');
});

// Known limit of A-82, written down as it is: an export (Takeout) and an account are two sources, so what is in both
// is there twice. When that is solved, this test must change.
test('the same mail, event and contact from an export and from the account are two items each, in both orders', async t => {
  const { google, me } = await filled(t);
  const [file] = await me.fetchAll();
  const mail = google.mails.get('m1').raw.toString('utf8').replaceAll('\r\n', '\n');
  const vault = await home(t);
  const takeout = join(vault.dir, 'takeout.zip');
  await writeZipArchive(takeout, [
    { path: 'Takeout/Mail/All mail Including Spam and Trash.mbox', data: Buffer.from(`From 1@xxx Mon May 04 10:00:00 +0000 2026\nX-GM-THRID: 1\nX-Gmail-Labels: Inbox,Garden Club\n${mail}\n`) },
    { path: 'Takeout/Calendar/Garden work.ics', data: Buffer.from(`BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:e1${'@'}google.com\r\nDTSTART:20260504T100000Z\r\nDTEND:20260504T110000Z\r\nSUMMARY:aldervane meeting\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`) },
    { path: 'Takeout/Contacts/All Contacts/All Contacts.vcf', data: Buffer.from('BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Corrie Dale\r\nTEL:555-0100\r\nEND:VCARD\r\n') },
  ]);
  const second = await home(t);
  assert.deepEqual([await vault.add(takeout), await vault.add(join(me.folder, file))], [[3, 0], [5, 0]]);
  assert.deepEqual([await second.add(join(me.folder, file)), await second.add(takeout)], [[5, 0], [3, 0]]);
  for (const one of [vault, second]) for (const word of ['dunmarrow', 'aldervane', 'Corrie']) assert.equal((await one.hits(word)).length, 2, word);
});

test('an address in the text of an event can be read and searched', async t => {
  const { me } = await filled(t);
  const [file] = await me.fetchAll();
  const vault = await home(t);
  await vault.add(join(me.folder, file));
  const [hit] = await vault.hits('aldervane');
  const shown = JSON.stringify(await vault.json(['show', hit.itemId]));
  assert.ok(shown.includes(address('bo')), shown);
});

test('an older file that is imported after a newer one hides nothing, and a redaction covers it', async t => {
  const { google, me } = await filled(t);
  const first = await me.fetchOnce();
  me.save(first);
  google.event('work', 'e1', { summary: 'aldervane, newfennel' });
  google.person('c1', { names: [{ displayName: 'Corrie Dale' }], nicknames: [{ value: 'hollinside' }] });
  const second = await me.fetchOnce();
  const vault = await home(t);
  const old = join(me.folder, first.done.file);
  assert.deepEqual([await vault.add(join(me.folder, second.done.file)), await vault.add(old)], [[2, 0], [5, 0]]);
  const check = async when => {
    for (const word of ['newfennel', 'aldervane', 'hollinside', 'Corrie']) assert.equal((await vault.hits(word)).length, 1, `${word} ${when}`);
    assert.equal((await vault.hits('meeting')).length, 0, when);
  };
  await check('as it is');
  await vault.json(['index', 'rebuild']);
  await check('made again');

  const [{ eventSeq }] = await vault.hits('newfennel');
  const { redactions } = await vault.json(['redact', String(eventSeq), '--confirm', String(eventSeq)]);
  assert.equal(redactions.length, 2, 'the version that was imported later is older, so it goes too');
  assert.equal((await vault.hits('aldervane')).length, 0);
  await vault.json(['index', 'rebuild']);
  assert.equal((await vault.hits('aldervane')).length, 0);
});

test('two changes with the same time of Google: the one that was imported last is shown', async t => {
  const { google, me } = await filled(t);
  const vault = await home(t);
  const at = { updated: '2026-07-08T09:10:11.000Z' };
  for (const summary of ['quillmoor', 'rushmere', 'saltwick']) {
    google.event('work', 'e9', { summary, ...at });
    for (const file of await me.fetchAll()) await vault.add(join(me.folder, file));
  }
  const counts = [];
  for (const word of ['quillmoor', 'rushmere', 'saltwick']) counts.push((await vault.hits(word)).length);
  assert.deepEqual(counts, [0, 0, 1]);
});

test('a shared calendar in two accounts is there for each of them', async t => {
  const { google, me } = await filled(t);
  const vault = await home(t);
  const [mine] = await me.fetchAll();
  google.user = { sub: '200000000000000000042', email: address('bo.plumword') };
  google.event('work', 'e1', { summary: undefined, visibility: 'private' }); // the other account sees only that there is something
  const other = account(t, google);
  const [theirs] = await other.fetchAll();
  await vault.add(join(me.folder, mine));
  await vault.add(join(other.folder, theirs));
  assert.equal((await vault.hits('aldervane')).length, 1);
  assert.equal((await vault.hits('brackenfell')).length, 2);
});
