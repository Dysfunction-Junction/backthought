// A-81: which file of the drop folder comes next, and what happens to it afterwards. No server and no vault: the clock and
// the import are stand-ins, the files are real. All data is made up.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { it } from 'node:test';
import { parsePartName } from 'importers';
import { BAD_FILE_CODES, DROP_FOLDER_FILE, DropFolder, MACHINE_CODES, partOf, readDropFolderOn, writeDropFolderOn } from '../dist/index.js';

const source = path => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const START = Date.parse('2026-06-01T12:00:00Z');
const HOUR = 3_600_000;
const read = (added = 1, more = {}) => ({ code: 0, killed: false,
  json: { itemsAdded: added, itemsAlreadyPresent: 0, itemsSkipped: 0, itemsRefusedRedacted: 0, ...more } });
const fails = code => ({ code: 2, killed: false, errorLine: `backthought: made up [${code}]` });
const CRASH = { code: 134, killed: false, errorLine: 'Node.js v24.22.3' };
const STOPPED = { code: null, killed: true };

/** A drop folder that is on. `answers`: a result for each name, or a function; else one new item. */
function folder(t, answers = {}, host = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'backthought-drop-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const home = join(dir, 'home');
  mkdirSync(home);
  const h = { dir, home, now: START, asked: [], may: () => true };
  h.drop = new DropFolder(home, {
    env: {}, now: () => h.now, lowDisk: () => false,
    importFile: async path => {
      const name = basename(path);
      assert.equal(path, join(h.drop.path, name));
      assert.ok(h.asked.push(name) < 100, 'no endless queue');
      const answer = answers[name] ?? read();
      return typeof answer === 'function' ? answer(path) : answer;
    }, ...host,
  });
  h.path = name => join(h.drop.path, name);
  /** `age`: how long before the start the file was changed. */
  h.put = (name, age = HOUR, text = name) => {
    writeFileSync(h.path(name), text);
    utimesSync(h.path(name), (START - age) / 1000, (START - age) / 1000);
  };
  h.look = (ms = 5000) => { h.now += ms; return h.drop.run(() => h.may()); };
  /** Two looks, so every file is settled at the second. */
  h.settle = async () => { await h.look(0); await h.look(); };
  h.files = (name = '') => (existsSync(h.path(name)) ? readdirSync(h.path(name), { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name).sort() : []);
  h.state = () => h.drop.state();
  assert.deepEqual(h.drop.turnOn(false), { ok: true });
  return h;
}
const held = h => h.state().heldFiles.map(({ name, reason }) => [name, reason.split(' ').slice(0, 5).join(' ')]);
const SET = 'Part of a larger export.';
/** A file that nobody may read, or may read again. */
function readable(path, yes) {
  if (process.platform !== 'win32') return chmodSync(path, yes ? 0o600 : 0);
  const run = spawnSync('icacls', [path, ...(yes ? ['/remove:d', '*S-1-1-0'] : ['/deny', '*S-1-1-0:(RD)'])], { windowsHide: true });
  assert.equal(run.status, 0);
}

it('the switch: off when its file is missing or damaged; on makes the folder; off deletes nothing', async t => {
  const h = folder(t);
  assert.equal(h.drop.path, `${h.home}-drop`);
  assert.equal(new DropFolder(h.home + sep, { importFile: async () => undefined }).path, h.drop.path, 'never inside the vault');
  const file = join(h.home, DROP_FOLDER_FILE);
  assert.equal(readFileSync(file, 'utf8'), '{"version":1,"on":true}\n');
  h.put('a.zip');
  for (const text of ['', '{}', '[]', '{"version":1,"on":true,"path":"x"}', '{"version":2,"on":true}', '{"version":1,"on":1}', `{"version":1,"on":true}${' '.repeat(5000)}`]) {
    writeFileSync(file, text);
    assert.equal(readDropFolderOn(h.home), false, text.slice(0, 40));
  }
  rmSync(file);
  await h.settle();
  assert.deepEqual([h.asked, h.state().on], [[], false]);
  writeDropFolderOn(h.home, true);
  assert.deepEqual(h.drop.turnOff(), { ok: true });
  assert.deepEqual(h.files(), ['a.zip']);
});

it('a file is imported after two looks with the same size and time, at least 5 seconds apart', async t => {
  const h = folder(t);
  h.put('a.zip');
  await h.look(0);
  await h.look(4999);
  assert.deepEqual([h.asked, h.state().waiting], [[], 1]);
  h.put('a.zip', HOUR, 'longer now'); // the same time, another size
  await h.look(5000);
  assert.deepEqual(h.asked, []);
  h.put('a.zip', HOUR - 1, 'longer now'); // the same size, another time
  await h.look(5000);
  assert.deepEqual(h.asked, []);
  await h.look(5000);
  assert.deepEqual([h.asked, h.files(), h.files('Imported')], [['a.zip'], [], ['a.zip']]);
  const [{ name, result, added, present, skipped, at }] = h.state().results;
  assert.deepEqual([name, result, added, present, skipped, at], ['a.zip', 'imported', 1, 0, 0, new Date(h.now).toISOString()]);
});

it('the oldest file comes first, then the name; a newer one waits for an older one that is still written', async t => {
  const h = folder(t);
  h.put('c.zip', 1 * HOUR);
  h.put('b.ZIP', 2 * HOUR);
  h.put('a.zip', 2 * HOUR);
  h.put('d.zip', 3 * HOUR);
  await h.look(0);
  h.put('b.ZIP', 2 * HOUR, 'more text');
  await h.look();
  assert.deepEqual([h.asked, h.state().waiting], [['d.zip', 'a.zip'], 2]);
  await h.look();
  assert.deepEqual(h.asked, ['d.zip', 'a.zip', 'b.ZIP', 'c.zip']);
});

it('only .zip files directly in the folder count; subfolders and links are left alone', async t => {
  const h = folder(t);
  mkdirSync(h.path('sub.zip'));
  writeFileSync(h.path('sub.zip/inner.zip'), 'x');
  for (const name of ['a.jsonl', 'b.zip.part']) h.put(name);
  const outside = join(h.dir, 'outside.zip');
  writeFileSync(outside, 'x');
  let links = true;
  try { symlinkSync(outside, h.path('link.zip'), 'file'); } catch { links = false; } // Windows without the right to make one
  await h.settle();
  assert.deepEqual([h.asked, h.state().otherFiles], [[], 2]);
  if (links) assert.deepEqual(held(h), [['link.zip', 'This is a link, not']]);
  assert.ok(existsSync(outside) && existsSync(h.path('sub.zip/inner.zip')));
});

it('parts of a larger export are held and do not stop the others; a number alone makes no part', async t => {
  const h = folder(t);
  for (const name of ['export-20270101.zip', 'export-20270102.zip', 'notes-2.zip', 'takeout-20270101T000000Z-002.zip', 'takeout-x-001.zip',
    'set-1.zip', 'set-3.zip', 'Set-4.zip']) h.put(name);
  await h.settle();
  assert.deepEqual(h.asked, ['Set-4.zip', 'export-20270101.zip', 'export-20270102.zip', 'notes-2.zip', 'takeout-x-001.zip']);
  assert.deepEqual(held(h).sort(), [['set-1.zip', SET], ['set-3.zip', SET], ['takeout-20270101T000000Z-002.zip', SET]]);
  assert.equal(h.state().heldFiles[0].reason, 'Part of a larger export. To import it, put all parts in one folder and choose part 1 in the form on this page.');
});

it('`partOf` answers as the importers do', () => {
  for (const name of ['a-1.zip', 'a-001.ZIP', 'a-b-02.zip', '-1.zip', 'a1.zip', 'a-1.zip.zip', 'takeout-3.zip', 'Takeout-a-3.zip', 'takeouts-3.zip',
    'takeout.zip', 'a-99999999999999999999.zip', 'a\n-1.zip', 'export-20270101.zip']) assert.deepEqual(partOf(name), parsePartName(name), name);
});

it('another part that arrives during the import does not make the first one a bad file', async t => {
  const h = folder(t, { 'set-1.zip': () => { h.put('set-3.zip'); return fails('INVALID_MULTIPART'); } });
  h.put('set-1.zip');
  await h.settle();
  assert.deepEqual([h.files(), h.state().held, h.state().paused], [['set-1.zip', 'set-3.zip'], 2, null]);
});

it('a late part of a Takeout export says that part 1 is imported already; a part 1 alone is a file of its own', async t => {
  const h = folder(t);
  for (let i = 0; i < 2; i++) { // the second time it becomes `takeout-x-001 (2).zip`
    h.put('takeout-x-001.zip');
    await h.settle();
  }
  assert.deepEqual(h.asked, ['takeout-x-001.zip', 'takeout-x-001.zip']);
  rmSync(h.path('Imported/takeout-x-001.zip'));
  h.put('takeout-x-002.zip');
  h.put('takeout-y-002.zip');
  await h.settle();
  assert.deepEqual(Object.fromEntries(h.state().heldFiles.map(({ name, reason }) => [name, reason])), {
    'takeout-x-002.zip': 'Part 1 of this export was imported already, and is in Imported. To import the rest, put all parts in one folder and choose part 1 in the form on this page.',
    'takeout-y-002.zip': 'Part of a larger export. To import it, put all parts in one folder and choose part 1 in the form on this page.',
  });
});

it('a file that changed, went away or became a part while its import failed: no pause, no count, and the next one follows', async t => {
  const h = folder(t, {
    'a.zip': () => { if (h.asked.filter(name => name === 'a.zip').length > 4) return read(); h.put('a.zip', 3 * HOUR - h.asked.length, 'newer'); return fails('ARCHIVE_CHANGED'); },
    'b.zip': () => { rmSync(h.path('b.zip')); return fails('IO'); },
    'takeout-c-001.zip': () => { h.put('takeout-c-002.zip'); return fails('ARCHIVE_CHANGED'); },
  });
  h.put('a.zip', 3 * HOUR);
  for (let i = 0; i < 5; i++) { // more often than three times
    await h.settle();
    assert.equal(h.state().paused, null);
  }
  h.put('b.zip', 2 * HOUR);
  h.put('takeout-c-001.zip', 1.5 * HOUR);
  h.put('d.zip');
  await h.settle();
  assert.deepEqual([h.asked.slice(-3), h.files('Imported'), h.files(), h.state().paused],
    [['b.zip', 'takeout-c-001.zip', 'd.zip'], ['a.zip', 'd.zip'], ['takeout-c-001.zip', 'takeout-c-002.zip'], null]);
  assert.deepEqual(h.state().results.filter(({ result }) => result === 'failed').map(({ name }) => name), ['a.zip'], 'one line for the file that kept changing');
});

it('a file that cannot be opened starts no import; after 2 minutes the newer ones go on, and it is tried again', async t => {
  const h = folder(t);
  h.put('a.zip', 2 * HOUR);
  h.put('b.zip');
  readable(h.path('a.zip'), false);
  await h.settle();
  await h.look(119_000);
  assert.deepEqual([h.asked, h.state().waiting, h.state().held, h.state().paused], [[], 2, 0, null]);
  await h.look(1000);
  assert.deepEqual([h.asked, h.files()], [['b.zip'], ['a.zip']]);
  assert.deepEqual(h.state().heldFiles, [{ name: 'a.zip', reason: 'Another program is using this file, or BackThought may not read it.' }]);
  readable(h.path('a.zip'), true);
  await h.look();
  assert.deepEqual([h.asked, h.state().held], [['b.zip', 'a.zip'], 0]);
});

it('a file that changes during every failed import: one line after the third time in a row, no pause, and a new count after another end', async t => {
  let changes = true;
  const h = folder(t, { 'a.zip': () => { if (!changes) return read(); h.put('a.zip', HOUR - h.asked.length, 'newer'); return fails(h.asked.length % 2 ? 'IO' : 'CRC_MISMATCH'); } });
  const lines = () => h.state().results.filter(({ reason }) => reason === 'This file keeps changing. BackThought tries again when it stays the same.').length;
  h.put('a.zip');
  const seen = [];
  const rounds = async count => { for (let i = 0; i < count; i++) { await h.settle(); seen.push(lines()); assert.equal(h.state().paused, null); } };
  await rounds(7);
  assert.deepEqual([h.asked.length, seen, h.state().results.length], [7, [0, 0, 1, 1, 1, 1, 1], 1]);
  changes = false;
  await h.settle();
  assert.deepEqual(h.files('Imported'), ['a.zip']);
  changes = true;
  h.put('a.zip');
  seen.length = 0;
  await rounds(4);
  assert.deepEqual(seen, [1, 1, 2, 2]);
});

it('a drop folder that became a link during the import: nothing is made or moved through the link', async t => {
  for (const answer of [read(), fails('CRC_MISMATCH')]) {
    const h = folder(t, { 'a.zip': () => { renameSync(h.drop.path, join(h.dir, 'away')); symlinkSync(join(h.dir, 'away'), h.drop.path, 'junction'); return answer; } });
    h.put('a.zip');
    await h.settle();
    assert.deepEqual([h.asked, readdirSync(join(h.dir, 'away'))], [['a.zip'], ['a.zip']]);
    assert.match(h.state().problem, /through a link/u);
  }
});

it('a file that the person took away during its import is imported, without a word about a next time', async t => {
  const h = folder(t, { 'a.zip': () => { rmSync(h.path('a.zip')); return read(); } });
  h.put('a.zip');
  await h.settle();
  const [last] = h.state().results;
  assert.deepEqual([last.result, last.note, h.files('Imported'), h.state().paused], ['imported', undefined, [], null]);
});

it('a file that is replaced right before its move is not moved', async t => {
  const h = folder(t, { 'a.zip': CRASH }, { lowDisk: () => { if (h.asked.length === 3) h.put('a.zip', 1, 'another file'); return false; } });
  h.put('a.zip');
  await h.settle();
  for (let i = 0; i < 2; i++) { h.drop.resume(); await h.look(); }
  assert.deepEqual([h.asked.length, h.files(), h.files('Not imported'), h.state().results.length, h.state().held], [3, ['a.zip'], [], 2, 0]);
});

it('a linked drop folder, or one that is a file, is refused; a missing one is not made again', async t => {
  const h = folder(t);
  const away = join(h.dir, 'away');
  renameSync(h.drop.path, away);
  await h.settle();
  assert.match(h.state().problem, /is missing/u);
  assert.equal(existsSync(h.drop.path), false);
  writeFileSync(join(away, 'a.zip'), 'x');
  symlinkSync(away, h.drop.path, 'junction');
  await h.settle();
  assert.match(h.state().problem, /through a link/u);
  assert.match(h.drop.turnOn(true).error, /through a link/u);
  rmSync(h.drop.path);
  writeFileSync(h.drop.path, 'x');
  assert.match(h.drop.turnOn(true).error, /There is a file/u);
  assert.deepEqual([h.asked, readdirSync(away)], [[], ['a.zip']]);
});

it('a folder that a cloud program copies needs a yes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'backthought-drop-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'Dropbox', 'home');
  mkdirSync(home, { recursive: true });
  const drop = new DropFolder(home, { env: {}, importFile: async () => undefined });
  const asked = drop.turnOn(false);
  assert.equal(asked.needsCloudAck, true);
  assert.match(asked.error, /synced by Dropbox/u);
  assert.deepEqual([existsSync(drop.path), drop.isOn()], [false, false]);
  assert.deepEqual(drop.turnOn(true), { ok: true });
  assert.match(drop.state().cloudWarning, /Dropbox/u);
});

it('a move never overwrites', async t => {
  const h = folder(t);
  for (const text of ['first', 'second', 'third']) {
    h.put('a.ZIP', HOUR, text);
    await h.settle();
  }
  assert.deepEqual(h.files('Imported'), ['a (2).ZIP', 'a (3).ZIP', 'a.ZIP']);
  assert.deepEqual(['a.ZIP', 'a (2).ZIP', 'a (3).ZIP'].map(name => readFileSync(h.path(`Imported/${name}`), 'utf8')), ['first', 'second', 'third']);
});

it('a file that cannot be moved stays, is shown, and is not imported again; another one under its name is', async t => {
  for (const [what, block] of [['a file', h => writeFileSync(h.path('Imported'), 'x')],
    ['a link', h => { mkdirSync(join(h.dir, 'away')); symlinkSync(join(h.dir, 'away'), h.path('Imported'), 'junction'); }]]) {
    const h = folder(t);
    block(h);
    h.put('a.zip');
    h.put('b.zip', HOUR / 2);
    await h.settle();
    await h.settle();
    h.drop.resume();
    await h.settle();
    assert.deepEqual(h.asked, ['a.zip', 'b.zip'], what);
    assert.match(h.state().results.at(-1).note, /could not move this file/u);
    assert.deepEqual(held(h).map(([name]) => name), ['a.zip', 'b.zip']);
    assert.ok(h.files().includes('a.zip'));
    if (what === 'a link') assert.deepEqual(readdirSync(join(h.dir, 'away')), []);
    h.put('a.zip', HOUR, 'another file');
    await h.settle();
    assert.deepEqual(h.asked, ['a.zip', 'b.zip', 'a.zip'], what);
  }
});

it('a file that is replaced during its import stays and is imported again, also after an error', async t => {
  const swap = result => path => { h.put(basename(path), 1, 'newer'); return h.asked.length > 3 ? read() : result; };
  const h = folder(t, { 'a.zip': swap(read()), 'b.zip': swap(read(0)), 'c.zip': swap(fails('ENCRYPTED_ENTRY')) });
  for (const name of ['a.zip', 'b.zip', 'c.zip']) h.put(name);
  await h.settle();
  assert.deepEqual([h.asked, h.files(), h.files('Imported'), h.files('Not imported')], [['a.zip', 'b.zip', 'c.zip'], ['a.zip', 'b.zip', 'c.zip'], [], []]);
  assert.match(h.state().results.at(-1).note, /changed meanwhile/u);
});

it('what was read goes to Imported, also when everything was there already or was erased before; with no readable record it does not', async t => {
  const h = folder(t, { 'a.zip': read(0, { itemsAlreadyPresent: 2 }), 'b.zip': read(0, { itemsSkipped: 3, itemsAlreadyPresent: 1 }), 'c.zip': read(0, { itemsRefusedRedacted: 4 }),
    'd.zip': read(0, { itemsSkipped: 3 }) });
  for (const name of ['a.zip', 'b.zip', 'c.zip', 'd.zip']) h.put(name);
  await h.settle();
  assert.deepEqual(h.files('Imported'), ['a.zip', 'b.zip', 'c.zip']);
  assert.deepEqual(h.files('Not imported'), ['d.zip']);
  const [last, ...moved] = h.state().results;
  assert.deepEqual([last.result, last.reason], ['refused', 'No record in this file could be read.']);
  assert.deepEqual(moved.map(({ added, present, skipped, erased }) => [added, present, skipped, erased]), [[0, 0, 0, 4], [0, 1, 3, 0], [0, 2, 0, 0]]);
});

it('an unknown file goes to Not imported with its text', async t => {
  const h = folder(t, { 'a.zip': read(0) });
  h.put('a.zip');
  await h.settle();
  assert.deepEqual([h.files(), h.files('Not imported')], [[], ['a.zip']]);
  const [{ result, reason }] = h.state().results;
  assert.deepEqual([result, reason], ['refused',
    'BackThought does not know this file. If it is a ChatGPT or Claude export, or notes, use the form on this page.']);
});

it('the codes of a bad file are those of the archive reader, and the codes of the computer are those of the vault and the index', () => {
  const union = [...source('importers/src/archive/errors.ts').split(';')[0].matchAll(/'([A-Z_]+)'/gu)].map(match => match[1]);
  assert.deepEqual([...BAD_FILE_CODES].sort(), union.filter(code => code !== 'EMPTY_ARCHIVE_DIR').sort());
  const errors = source('cli/src/errors.ts');
  for (const table of ['VAULT_MESSAGES', 'INDEX_MESSAGES']) {
    const codes = [...errors.split(`const ${table}`)[1].split('\n};')[0].matchAll(/^ {2}([A-Z_]+):/gmu)].map(match => match[1]);
    assert.ok(codes.length > 5);
    for (const code of codes) if (code !== 'ERASED') assert.ok(MACHINE_CODES.has(code), code);
  }
  for (const code of BAD_FILE_CODES) assert.equal(MACHINE_CODES.has(code), false, code);
});

it('a bad file goes to Not imported and the next one follows; the code counts at the end of the line only', async t => {
  const answers = Object.fromEntries([...BAD_FILE_CODES].map((code, i) => [`${String(i).padStart(2, '0')}.zip`, fails(code)]));
  const h = folder(t, { ...answers, 'x.zip': { code: 2, killed: false, errorLine: 'backthought: [CRC_MISMATCH] is not at the end' } });
  for (const name of Object.keys(answers)) h.put(name);
  h.put('x.zip', HOUR / 2);
  await h.settle();
  assert.deepEqual(h.files('Not imported'), Object.keys(answers));
  assert.deepEqual([h.files(), h.state().paused], [['x.zip'], 'The import ended without a result.']);
});

it('a zip that looks cut off waits until it is 2 minutes old, without a new try in between', async t => {
  for (const code of ['INVALID_FORMAT', 'TRUNCATED_CENTRAL_DIRECTORY']) {
    for (const age of [0, -24 * HOUR]) { // now, and a time in the future
      const h = folder(t, { 'a.zip': fails(code) });
      h.put('a.zip', age);
      await h.settle();
      await h.look(60_000);
      assert.deepEqual([h.asked.length, h.files(), h.state().waiting, h.state().paused], [1, ['a.zip'], 1, null], `${code} ${age}`);
      await h.look(60_000);
      assert.deepEqual([h.asked.length, h.files('Not imported')], [2, ['a.zip']], `${code} ${age}`);
    }
  }
});

it('a failure of the computer or the vault leaves the file, stops the queue and never counts against the file', async t => {
  const codes = ['BUSY', 'IO', 'TIMEOUT', 'INTERRUPTED', 'USAGE', 'NO_VAULT', 'LINKED_FOLDER', 'INVALID_HOME_POINTER', 'ARCHIVE_CHANGED', 'PRE_PROFILE_VAULT',
    'REKEY_IN_PROGRESS', 'VAULT_DAMAGED', 'INDEX_DAMAGED', 'AUTH', 'MAC', 'KEY', 'KDF', 'VERSION', 'INVENTORY', 'CHAIN', 'SIGNATURE', 'HEAD', 'ANCHOR',
    'FILE', 'FILE_SIZE', 'FILE_HASH', 'SEQUENCE', 'LENGTH', 'SCHEMA', 'CANONICAL', 'ADDON', 'FORMAT', 'CONFIG', 'EXTENSION', 'PLAIN_POLICY', 'PROJECTION',
    'KEYRING_OLDER'];
  assert.deepEqual([...MACHINE_CODES].sort(), [...codes].sort());
  for (const code of codes) {
    const h = folder(t, { 'a.zip': fails(code) });
    h.put('a.zip', 2 * HOUR);
    h.put('b.zip');
    await h.settle();
    await h.look(HOUR);
    assert.deepEqual([h.asked, h.files()], [['a.zip'], ['a.zip', 'b.zip']], code);
    assert.equal(h.state().paused, `backthought: made up [${code}]`);
    for (let i = 0; i < 4; i++) { h.drop.resume(); await h.look(); }
    assert.deepEqual([h.asked.length, h.files()], [5, ['a.zip', 'b.zip']], code);
  }
});

it('an unknown failure stops the queue; the third one of the same file sets the file aside and goes on', async t => {
  for (const answer of [fails('INTERNAL'), fails('SOMETHING_NEW'), fails('ERASED'), CRASH, { code: 0, killed: false }]) {
    const h = folder(t, { 'a.zip': answer });
    h.put('a.zip', 2 * HOUR);
    h.put('b.zip');
    await h.settle();
    h.drop.resume();
    await h.look();
    assert.deepEqual([h.asked, h.files('Not imported')], [['a.zip', 'a.zip'], []]);
    assert.ok(h.state().paused);
    h.drop.resume();
    await h.look();
    assert.deepEqual([h.asked, h.files('Not imported'), h.files('Imported'), h.state().paused], [['a.zip', 'a.zip', 'a.zip', 'b.zip'], ['a.zip'], ['b.zip'], null]);
  }
  // A changed file starts again, and a full disk is not the fault of the file.
  const changed = folder(t, { 'a.zip': CRASH });
  const full = folder(t, { 'a.zip': CRASH }, { lowDisk: () => true });
  for (let i = 0; i < 4; i++) {
    for (const h of [changed, full]) {
      if (h === changed || i === 0) h.put('a.zip', HOUR + i);
      h.drop.resume();
      await h.settle();
    }
  }
  assert.deepEqual([changed.files(), full.files(), full.asked.length > 3], [['a.zip'], ['a.zip'], true]);
});

it('a stopped import leaves the file and stops the queue until it may go on', async t => {
  let stop = true;
  const h = folder(t, { 'a.zip': () => (stop ? STOPPED : read()) });
  h.put('a.zip', 2 * HOUR);
  h.put('b.zip');
  await h.settle();
  await h.look();
  assert.deepEqual([h.asked, h.files(), h.state().paused], [['a.zip'], ['a.zip', 'b.zip'], 'You stopped the import.']);
  stop = false;
  h.drop.resume();
  await h.look();
  assert.deepEqual(h.files('Imported'), ['a.zip', 'b.zip']);
});

it('asks before every file whether it may start, and a folder that was turned off starts none', async t => {
  const h = folder(t, { 'b.zip': () => { h.drop.turnOff(); return read(); } });
  for (const name of ['a.zip', 'b.zip', 'c.zip']) h.put(name);
  h.may = () => h.asked.length < 1;
  await h.settle();
  assert.deepEqual(h.asked, ['a.zip']);
  h.may = () => true;
  await h.look();
  assert.deepEqual([h.asked, h.files()], [['a.zip', 'b.zip'], ['c.zip']]);
});

it('two looks at the same time import a file once', async t => {
  let end;
  const h = folder(t, { 'a.zip': () => new Promise(done => { end = () => done(read()); }) });
  h.put('a.zip');
  await h.look(0);
  const first = h.look();
  await h.look();
  assert.deepEqual([h.asked, h.state().current], [['a.zip'], 'a.zip']);
  end();
  await first;
  assert.deepEqual([h.asked, h.state().current, h.files('Imported')], [['a.zip'], null, ['a.zip']]);
});

it('more than 1,000 entries: says so and imports nothing, because the oldest file is not known', async t => {
  const h = folder(t);
  for (let i = 0; i < 1000; i++) writeFileSync(h.path(`${i}.txt`), '');
  h.put('a.zip');
  await h.settle();
  assert.deepEqual(h.asked, []);
  assert.match(h.state().problem, /more than 1,000/u);
  rmSync(h.path('0.txt'));
  await h.settle();
  assert.deepEqual([h.asked, h.state().problem, h.state().otherFiles], [['a.zip'], null, 999]);
});

it('a name is shown without what can disguise it, and short; the last 20 results are kept', async t => {
  const h = folder(t);
  h.put(`${'x'.repeat(120)}.zip`, 2 * HOUR);
  h.put('a\u202egpj\u2066.zip', 3 * HOUR);
  await h.settle();
  const [long, disguised] = h.state().results.map(({ name }) => name);
  assert.deepEqual([disguised, long.length, long.endsWith('x.zip')], ['agpj.zip', 78, true]);
  for (let i = 0; i < 22; i++) h.put(`${i}.zip`);
  await h.settle();
  assert.equal(h.state().results.length, 20);
});
