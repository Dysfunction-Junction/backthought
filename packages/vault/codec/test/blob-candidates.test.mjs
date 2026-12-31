// A-75: the vault writer compares a new blob with each stored blob of the same length at most once per writer.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs, { mkdtempDisposableSync, readdirSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { readVaultRecord, VaultWriter, verifyVaultDeep } from '../src/index.ts';
import { setBlobIdPrefixForTest } from '../src/vault-writer.ts';
import { blob, event, fixture, unlockFixture, writable } from './vault-fixture.mjs';

const realOpen = fs.openSync;
const realRandom = crypto.randomBytes;
afterEach(() => {
  fs.openSync = realOpen;
  crypto.randomBytes = realRandom;
  syncBuiltinESMExports();
  setBlobIdPrefixForTest(undefined);
});

function makeVault(t) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'foundry-candidates-'));
  t.after(() => { writable(temp.path); temp.remove(); });
  return { directory: temp.path, unlocked: fixture(temp.path) };
}

/** How often `work` opens a file with blobs for reading: once for each candidate that the writer compares. */
function reads(work) {
  let count = 0;
  fs.openSync = (path, flags, ...rest) => {
    if (flags === 'r' && /pack-\d{4}\.fvr$/u.test(String(path))) count++;
    return realOpen(path, flags, ...rest);
  };
  syncBuiltinESMExports();
  try {
    work();
  } finally {
    fs.openSync = realOpen;
    syncBuiltinESMExports();
  }
  return count;
}

/** The same "random" bytes for every run. */
function fixedRandom() {
  let calls = 0;
  crypto.randomBytes = size => {
    const out = Buffer.alloc(size);
    crypto.createHash('shake256', { outputLength: size }).update(String(calls++)).digest().copy(out);
    return out;
  };
  syncBuiltinESMExports();
}

const same = i => `TEST ONLY ${String(i).padStart(6, '0')}`; // every blob has the same length
const everyFile = directory => readdirSync(directory, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
  .map(entry => join(entry.parentPath, entry.name)).filter(path => /[\\/](?:open|segments)[\\/]|HEAD/u.test(path.slice(directory.length)))
  .sort().map(path => [path.slice(directory.length), readFileSync(path).toString('hex')]);

/** Duplicates in one batch, across batches, across a seal and across a reopened writer, and other lengths between them. */
function mixed(directory) {
  const results = [];
  let writer = VaultWriter.open(directory, unlockFixture(directory));
  results.push(writer.appendBatch([event('one'), blob(same(1)), blob(same(2)), blob(same(1)), blob('short'), blob(''), blob('')]));
  results.push(writer.appendBatch([blob(same(3)), blob(same(2)), event('two')]));
  writer.closeSegment();
  results.push(writer.appendBatch([blob(same(3)), blob(same(4)), blob('short')]));
  writer.release();
  writer = VaultWriter.open(directory, unlockFixture(directory));
  results.push(writer.appendBatch([blob(same(4)), blob(same(1)), blob(same(5)), blob(same(5)), blob(same(1)), event('three')]));
  writer.closeSegment();
  writer.release();
  return results;
}

test('the vault files, ids, locations and results are the same as when every candidate is read', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-30T00:00:00Z') }); // a manifest holds its time
  const runs = [() => 0, undefined].map(prefix => { // one prefix for all: every candidate is read, as before A-75
    const { directory } = makeVault(t);
    setBlobIdPrefixForTest(prefix);
    fixedRandom();
    let results;
    const opened = reads(() => { results = mixed(directory); });
    return { results, files: everyFile(directory), opened };
  });
  assert.ok(runs[0].files.length >= 6);
  assert.deepEqual(runs[1].files, runs[0].files);
  assert.deepEqual(runs[1].results, runs[0].results);
  assert.ok(runs[1].opened < runs[0].opened);
  assert.deepEqual(runs[1].results.flat().filter(result => result.type === 'blob').map(result => result.duplicate),
    [false, false, true, false, false, true, false, true, true, false, true, true, true, false, true, true]);
  for (const result of runs[1].results.flat()) {
    if (result.type === 'blob') assert.deepEqual(Object.keys(result.location).sort(), ['offset', 'segment', 'stream'], 'no prefix leaves the writer');
  }
});

test('two different blobs with one prefix are both stored, and a duplicate is always found by its whole id', t => {
  const { directory, unlocked } = makeVault(t);
  setBlobIdPrefixForTest(() => 7);
  const writer = VaultWriter.open(directory, unlocked);
  const [first, second, again] = writer.appendBatch([blob(same(1)), blob(same(2)), blob(same(2))]);
  writer.release();
  assert.deepEqual([first.duplicate, second.duplicate, again.duplicate], [false, false, true]);
  assert.deepEqual(again.location, second.location);
  assert.deepEqual([first, second].map(({ location }) => readVaultRecord(directory, location, unlocked).plaintext.toString()), [same(1), same(2)]);
});

test('blobs of one length: a writer reads none that it wrote itself, and each older one once', t => {
  const { directory, unlocked } = makeVault(t);
  const count = 60;
  const batch = from => Array.from({ length: count }, (_, i) => blob(same(from + i)));
  let writer = VaultWriter.open(directory, unlocked);
  assert.equal(reads(() => { writer.appendBatch(batch(0)); }), 0);
  assert.equal(reads(() => { writer.appendBatch(batch(0)); }), count, 'a duplicate is read and compared, once');
  writer.release();
  writer = VaultWriter.open(directory, unlockFixture(directory));
  assert.equal(reads(() => { writer.appendBatch([blob(same(1000))]); }), count, 'the first new blob compares with all older ones');
  assert.equal(reads(() => { writer.appendBatch(batch(1001)); }), 0, 'and the next ones with none');
  writer.release();
  verifyVaultDeep(directory, unlocked);
});

test('a damaged record fails as before: a duplicate always, another one when it is read', t => {
  for (const reopen of [false, true]) {
    const { directory, unlocked } = makeVault(t);
    let writer = VaultWriter.open(directory, unlocked);
    const [stored] = writer.appendBatch([blob(same(1))]);
    if (reopen) {
      writer.release();
      writer = VaultWriter.open(directory, unlockFixture(directory));
    }
    const path = join(directory, 'open', stored.location.stream);
    const bytes = readFileSync(path);
    bytes[bytes.length - 1] ^= 1;
    fs.writeFileSync(path, bytes);
    assert.throws(() => writer.appendBatch([blob(same(1))]), { code: 'AUTH' });
    assert.throws(() => writer.appendBatch([blob(same(2))]), /reopened/u);
    writer.release();
  }
});

test('after a crash in the middle of a blob, the next writer stores that blob again and still finds the others', t => {
  const { directory, unlocked } = makeVault(t);
  let writer = VaultWriter.open(directory, unlocked);
  const [first, second, last] = writer.appendBatch([blob(same(1)), blob(same(2)), blob(same(3))]);
  writer.release();
  const path = join(directory, 'open', last.location.stream);
  fs.writeFileSync(path, readFileSync(path).subarray(0, -5));
  writer = VaultWriter.open(directory, unlockFixture(directory));
  assert.equal(writer.repairs.length, 1);
  const again = writer.appendBatch([blob(same(3)), blob(same(2)), blob(same(1)), blob(same(3))]);
  writer.release();
  assert.deepEqual(again.map(result => result.duplicate), [false, true, true, true]);
  assert.deepEqual(again.map(result => result.location), [last.location, second.location, first.location, last.location]);
  verifyVaultDeep(directory, unlocked);
});
