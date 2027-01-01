// A-78: a changed line of a records file is a new version of its record. Search and timeline list the newest version
// only, and a redaction covers the older ones too. All data is synthetic.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { writeZipArchive } from 'importers/fixtures';
import { initVault, PASSPHRASE, runInline, scratch } from './helpers.mjs';

const line = (id, text, fields = {}) => JSON.stringify({ v: 1, id, title: `Title ${id}`, text, time: '2024-03-10T08:30:00Z', ...fields });

async function home(t) {
  const dir = scratch(t, 'foundry-versions-');
  const { home: vault } = await initVault(dir);
  const run = (argv, options = {}) => runInline(dir, [...argv, '--vault', vault, '--passphrase-stdin'], { stdin: `${PASSPHRASE}\n`, ...options });
  const json = async argv => {
    const result = await run([...argv, '--json']);
    assert.equal(result.code, 0, `${argv.join(' ')}: ${result.stderr}`);
    return JSON.parse(result.stdout);
  };
  let files = 0;
  const add = async (lines, ...options) => {
    const path = join(dir, `${++files}.zip`);
    await writeZipArchive(path, [{ path: 'backthought-records/v1/calls/a.jsonl', data: Buffer.from(lines.join('\n')), compression: 'deflate' }]);
    const { itemsAdded, itemsAlreadyPresent, itemsRefusedRedacted } = await json(['import', path, ...options]);
    return [itemsAdded, itemsAlreadyPresent, itemsRefusedRedacted];
  };
  /** The words of `words` that a search finds, each with the number of hits. */
  const found = async words => {
    const out = {};
    for (const word of words) {
      const { results } = await json(['search', word]);
      if (results.length > 0) out[word] = results.length;
    }
    return out;
  };
  const seqOf = async word => {
    const { results } = await json(['search', word]);
    assert.equal(results.length, 1, word);
    return results[0].eventSeq;
  };
  const titles = async () => (await json(['timeline'])).items.map(item => item.title);
  /** The same answers from the index as it is, and from one that is made again. */
  const both = async check => {
    await check('as it is');
    await json(['index', 'rebuild']);
    await check('made again');
  };
  return { vault, run, json, add, found, seqOf, titles, both };
}
const redact = (...seqs) => ['redact', ...seqs.map(String), '--confirm', seqs.join(',')];
const YEAR = 'me/records/calls/2024';

test('a changed line replaces the earlier version of its record, and every other record stays', async t => {
  const h = await home(t);
  assert.deepEqual(await h.add([line('one', 'aldervane'), line('two', 'aldervane other')]), [2, 0, 0]);
  assert.deepEqual(await h.add([line('one', 'brackenfell'), line('two', 'aldervane other')]), [1, 1, 0]);
  await h.both(async when => {
    assert.deepEqual(await h.found(['aldervane', 'brackenfell']), { aldervane: 1, brackenfell: 1 }, when);
    assert.deepEqual(await h.titles(), ['Title one', 'Title two'], when);
  });
  // A corrected time can move the record to the collection of another year.
  assert.deepEqual(await h.add([line('one', 'corriedale', { time: '2023-12-31T23:30:00Z' })]), [1, 0, 0]);
  await h.both(async when => assert.deepEqual(await h.found(['brackenfell', 'corriedale']), { corriedale: 1 }, when));
  // Known limit: an import never stores the same line twice, so going back to an earlier text changes nothing.
  assert.deepEqual(await h.add([line('one', 'brackenfell')]), [0, 1, 0]);
  assert.deepEqual(await h.found(['brackenfell', 'corriedale']), { corriedale: 1 });
  // A collection that the person named is a place of its own.
  assert.deepEqual(await h.add([line('one', 'dunmarrow')], '--collection', 'me/family'), [1, 0, 0]);
  await h.both(async when => assert.deepEqual(await h.found(['corriedale', 'dunmarrow']), { corriedale: 1, dunmarrow: 1 }, when));
});

test('a redaction covers the older versions, and a rekey does not bring them back', async t => {
  const h = await home(t);
  await h.add([line('one', 'aldervane'), line('two', 'eskerlight')]);
  await h.add([line('one', 'brackenfell')]);
  await h.add([line('one', 'corriedale')]);
  const newest = await h.seqOf('corriedale');
  const result = await h.json(redact(newest));
  assert.deepEqual(result.redactions.map(r => [r.olderVersionOf, r.hidden, r.removedFromIndex]),
    [[newest, true, true], [newest, true, true], [undefined, true, true]]);
  assert.equal(result.redactions.at(-1).seq, newest);
  assert.equal(result.itemsHiddenTotal, 3);
  const words = ['aldervane', 'brackenfell', 'corriedale', 'eskerlight'];
  await h.both(async when => assert.deepEqual(await h.found(words), { eskerlight: 1 }, when));
  assert.deepEqual(await h.add([line('one', 'aldervane'), line('one', 'brackenfell'), line('one', 'corriedale')]), [0, 0, 3]);
  await h.json(['vault', 'rekey', YEAR]);
  await h.both(async when => assert.deepEqual(await h.found(words), { eskerlight: 1 }, when));
  // A later version is a new text of the record, and it shows.
  await h.add([line('one', 'fallowmere')]);
  assert.deepEqual(await h.found([...words, 'fallowmere']), { eskerlight: 1, fallowmere: 1 });
});

test('a redaction also covers the older versions of a record that only the same bytes hide', async t => {
  const h = await home(t);
  await h.add([line('one', 'aldervane')]);
  await h.add([line('one', 'brackenfell')]);
  await h.add([line('one', 'brackenfell')], '--collection', 'me/family');
  const { results } = await h.json(['search', 'brackenfell', '--collection', 'me/family']);
  const { redactions } = await h.json(redact(results[0].eventSeq));
  // The older version is first, so that a batch that stops halfway cannot leave it for a rekey to copy.
  assert.deepEqual(redactions.map(r => r.seq === results[0].eventSeq), [false, true]);
  await h.json(['vault', 'rekey', YEAR]);
  await h.both(async when => assert.deepEqual(await h.found(['aldervane', 'brackenfell']), {}, when));
});

test('two versions from one second keep their order after a rekey of the older one\'s year', async t => {
  const h = await home(t);
  await h.add([line('one', 'aldervane', { time: '2023-12-31T23:30:00Z' }), line('one', 'brackenfell')]);
  const words = ['aldervane', 'brackenfell'];
  await h.both(async when => assert.deepEqual(await h.found(words), { brackenfell: 1 }, when));
  for (const round of ['first', 'second']) {
    await h.json(['vault', 'rekey', 'me/records/calls/2023']);
    await h.both(async when => assert.deepEqual(await h.found(words), { brackenfell: 1 }, `${round} rekey, ${when}`));
  }
  assert.equal((await h.json(redact(await h.seqOf('brackenfell')))).redactions.length, 2);
  await h.both(async when => assert.deepEqual(await h.found(words), {}, when));
});

test('the redaction of an older version leaves the newer one', async t => {
  const h = await home(t);
  await h.add([line('one', 'aldervane')]);
  const first = await h.seqOf('aldervane');
  await h.add([line('one', 'brackenfell')]);
  const result = await h.json(redact(first));
  assert.deepEqual(result.redactions.map(r => r.seq), [first]);
  await h.both(async when => assert.deepEqual(await h.found(['aldervane', 'brackenfell']), { brackenfell: 1 }, when));
  // The older version has its redaction already, so this one adds an event for the newer version only.
  const newer = await h.seqOf('brackenfell');
  assert.deepEqual((await h.json(redact(newer))).redactions.map(r => r.seq), [first, newer]);
  assert.deepEqual(await h.found(['aldervane', 'brackenfell']), {});
});

test('an import between the two halves of a rekey stays the newest version', async t => {
  for (const point of ['after-begin', 'after-copy']) {
    const h = await home(t);
    await h.add([line('one', 'aldervane'), line('two', 'eskerlight')]);
    await h.add([line('one', 'brackenfell')]);
    const words = ['aldervane', 'brackenfell', 'corriedale', 'eskerlight'];
    const stopped = await h.run(['vault', 'rekey', YEAR], {
      hooks: { rekeyCollectionCheckpoint: reached => { if (reached === point) throw new Error('TEST ONLY crash'); } },
    });
    assert.equal(stopped.code, 2, stopped.stderr);
    await h.both(async when => assert.deepEqual(await h.found(words), { brackenfell: 1, eskerlight: 1 }, `${point}, ${when}`));
    await h.add([line('one', 'corriedale')]);
    await h.json(['vault', 'rekey', YEAR]);
    await h.both(async when => assert.deepEqual(await h.found(words), { corriedale: 1, eskerlight: 1 }, `${point}, ${when}`));
    // The copies have higher event numbers now than the newer import. A second rekey must keep the right order too.
    await h.json(['vault', 'rekey', YEAR]);
    await h.both(async when => assert.deepEqual(await h.found(words), { corriedale: 1, eskerlight: 1 }, `${point}, second rekey, ${when}`));
  }
});

test('the erasure of the newest version\'s collection leaves the version in a collection that was kept', async t => {
  const h = await home(t);
  await h.add([line('one', 'aldervane', { time: '2023-12-31T23:30:00Z' })]);
  await h.add([line('one', 'brackenfell')]);
  assert.deepEqual(await h.found(['aldervane', 'brackenfell']), { brackenfell: 1 });
  const erased = await h.run(['collection', 'erase', YEAR, '--confirm', YEAR]);
  assert.equal(erased.code, 0, erased.stderr);
  await h.both(async when => assert.deepEqual(await h.found(['aldervane', 'brackenfell']), { aldervane: 1 }, when));
});
