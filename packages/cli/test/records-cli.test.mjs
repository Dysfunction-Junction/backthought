// A-72: a records file through the command line, from the zip to search, timeline and show. All data is synthetic.
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { IMPORT_SOURCES } from 'importers';
import { writeZipArchive } from 'importers/fixtures';
import { decodeRecoveryKey, openVaultReplay } from 'vault';
import { initVault, PASSPHRASE, runBin, runInline, scratch } from './helpers.mjs';

const CATEGORIES = ['messages', 'calls', 'notes', 'browsing', 'contacts', 'documents', 'other'];
const TIERS = ['public', 'personal', 'private', 'clinical', 'child', 'secret'];
const record = (id, fields = {}) => JSON.stringify({ v: 1, id, title: `Title ${id}`, text: 'Synthetic body.', ...fields });

async function home(t, { bin = false } = {}) {
  const dir = scratch(t, 'foundry-records-');
  const { home: vault, recoveryKey } = await initVault(dir);
  const run = async (argv, program = bin ? runBin : runInline) => {
    const result = await program(dir, [...argv, '--vault', vault, '--passphrase-stdin'], { stdin: `${PASSPHRASE}\n`, timeout: 600_000 });
    assert.equal(result.code, 0, `${argv.join(' ')}: ${result.stderr}`);
    return result.stdout;
  };
  const json = async (argv, program) => JSON.parse(await run([...argv, '--json'], program));
  const zip = async (name, files, compression = 'deflate') => {
    const path = join(dir, name);
    await writeZipArchive(path, Object.entries(files).map(([file, text]) => ({
      path: `backthought-records/v1/${file}.jsonl`, data: Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf8'), compression,
    })));
    return path;
  };
  return { dir, vault, recoveryKey, run, json, zip };
}
const counts = ({ itemsAdded, itemsAlreadyPresent, itemsSkipped, itemsRefusedRedacted }) => [itemsAdded, itemsAlreadyPresent, itemsSkipped, itemsRefusedRedacted];

test('every category arrives with its title, date, text and source, and a second import adds nothing', async t => {
  const h = await home(t);
  const files = Object.fromEntries(CATEGORIES.map((category, i) => [`${category}/a`,
    `${record(`${category}:1`, { time: `2024-03-1${i}T08:30:00Z`, people: ['Nora Fieldling'], origin: 'Synthetic app', text: `quellivarn ${category}\nline two` })}\n`]));
  files['notes/b'] = [record('day', { time: '2024-05-01', text: 'whole day zorvelda' }), record('none', { text: 'no date mirquellon' }),
    record('day', { time: '2024-05-01', text: 'whole day zorvelda' }), 'not json', record('bad', { title: '' }), ''].join('\n');
  const path = await h.zip('records.zip', files);

  // 12 lines: 7 + 2 are new, one is the same line twice, 2 are errors.
  const first = await h.json(['import', path]);
  assert.deepEqual(counts(first), [9, 1, 2, 0]);
  assert.deepEqual(first.skippedByReason, { RECORD_NOT_JSON: 1, RECORD_BAD_FIELD: 1 });
  assert.equal(first.unrecognisedEntries, 0);
  assert.deepEqual(counts(await h.json(['import', path])), [0, 10, 2, 0]);

  const { results } = await h.json(['search', 'quellivarn']);
  assert.deepEqual(results.map(r => r.source).sort(), CATEGORIES.map(category => `records/${category}`).sort());
  const call = results.find(r => r.source === 'records/calls');
  assert.deepEqual([call.title, call.itemDate, call.wholeDay], ['Title calls:1', '2024-03-11T08:30:00.000Z', false]);
  assert.equal((await h.json(['search', 'Fieldling'])).results.length, 7, 'people are searchable');
  const shown = await h.json(['show', call.itemId]);
  assert.equal(shown.text, 'Title: Title calls:1\nDate: 2024-03-11T08:30:00Z\nPeople: Nora Fieldling\nOrigin: Synthetic app\n\nquellivarn calls\nline two');

  // A repeated --source means any of them.
  const some = await h.json(['search', 'quellivarn', '--source', 'records/calls', '--source', 'records/notes']);
  assert.deepEqual(some.results.map(r => r.source).sort(), ['records/calls', 'records/notes']);
  assert.equal((await h.json(['search', 'quellivarn', '--source', 'records/calls'])).results.length, 1);
  assert.equal((await h.json(['timeline', '--source', 'records/calls', '--source', 'records/messages'])).items.length, 2);
  assert.equal((await h.json(['search', 'quellivarn', '--source', "x') OR 1=1 --"])).results.length, 0);

  const [day] = (await h.json(['search', 'zorvelda'])).results;
  assert.deepEqual([day.itemDate, day.wholeDay], ['2024-05-01T12:00:00.000Z', true]);
  assert.match(await h.run(['search', 'zorvelda']), /^2024-05-01 {2}records\/notes/u);
  assert.match(await h.run(['show', day.itemId]), /^Title: Title day\nDate: 2024-05-01\n/u);
  const { items } = await h.json(['timeline']);
  assert.deepEqual([items[0].title, items[0].snippet], ['Title day', 'whole day zorvelda']);
  assert.deepEqual((await h.json(['timeline', '--undated'])).items.filter(item => item.date === null).map(item => item.title), ['Title none']);

  // The index can be made again from the vault with the same result.
  await h.run(['index', 'rebuild']);
  assert.equal((await h.json(['search', 'quellivarn'])).results.length, 7);
});

test('the level of a line can raise the level of its item, and never lower it', async t => {
  const h = await home(t);
  const path = await h.zip('levels.zip', { 'notes/a': [...TIERS.map(sensitivity => record(sensitivity, { sensitivity, text: 'levelword' })), record('unset', { text: 'levelword' })].join('\n') });
  assert.equal((await h.json(['import', path])).itemsAdded, 7);
  // A-76: only with the option, and it says that something is missing.
  const titles = async argv => {
    const { results, items, hidden } = await h.json(argv);
    return [(results ?? items).map(item => item.title.replace('Title ', '')).sort(), hidden];
  };
  const all = [...TIERS, 'unset'].sort();
  for (const argv of [['search', 'levelword'], ['timeline', '--undated']]) {
    assert.deepEqual(await titles(argv), [all, undefined]);
    assert.deepEqual(await titles([...argv, '--hide-sensitive']), [['personal', 'private', 'public', 'unset'], true]);
    assert.match(await h.run([...argv, '--hide-sensitive']), /\nSome sensitive items are hidden\.\n$/u);
    assert.deepEqual(await titles([...argv, '--hide-sensitive', '--source', 'records/calls']), [[], false], 'nothing hidden behind this filter');
  }
  assert.deepEqual(await titles(['search', 'nothingelse', '--hide-sensitive']), [[], false]);
  assert.deepEqual(await titles(['timeline', '--hide-sensitive']), [[], false], 'the hidden ones have no date, so showing them would add nothing here');
  const levels = {};
  const replay = openVaultReplay(join(h.vault, 'vault'), { recoveryKey: decodeRecoveryKey(h.recoveryKey) });
  try {
    for (const entry of replay.replay()) {
      if (entry.type === 'event' && entry.event.kind === 'item.imported') levels[entry.event.body.path.replace('notes/', '')] = entry.event.sensitivity;
    }
  } finally {
    replay.close();
  }
  assert.deepEqual(levels, { public: 'personal', personal: 'personal', private: 'private', clinical: 'clinical', child: 'child', secret: 'secret', unset: 'personal' });
});

test('hostile values: no id makes a file or an option, and no text makes control codes or another line', async t => {
  const h = await home(t);
  const path = await h.zip('hostile.zip', { 'other/a': ['..', 'CON', 'a:stream', '--fts', '__proto__', 'constructor'].map((id, i) => record(id, {
    title: `<b>t</b> ${i}\u001b[31m\u202e`, text: 'tazzelwick <img src=x onerror=alert(1)><script>alert(2)</script>\u001b]0;x\u0007', people: ['a\nDate: 1999-01-01'],
    item_id: 'fake', tier: 'public', place: 'x', rekeyed_from: 'y', mime: 'text/html', tags: ['sensitivity:public'],
  })).join('\n') });
  const before = readdirSync(h.dir).length;
  assert.equal((await h.json(['import', path])).itemsAdded, 6);
  assert.equal(readdirSync(h.dir).length, before + 1, 'only the stdin file of this test');
  assert.ok(!existsSync(join(h.vault, 'other')));
  const { results } = await h.json(['search', 'tazzelwick']);
  assert.equal(results.length, 6);
  assert.equal(new Set(results.map(r => r.itemId)).size, 6);
  assert.ok(results.every(r => r.itemId !== 'fake' && r.itemDate === null));
  for (const argv of [['search', 'tazzelwick'], ['timeline', '--undated'], ['show', results[0].itemId]]) {
    assert.doesNotMatch(await h.run(argv), /<script|onerror|[\u0000-\u0008\u001b\u202e]/u);
  }
});

test('real sizes through the real program: long lines, a hostile unknown field, a million bad lines and many small lines', async t => {
  const h = await home(t, { bin: true });
  const MiB = 1024 * 1024;
  const fill = (id, make) => {
    const frame = Buffer.byteLength(make(''));
    return size => make('x'.repeat(size - frame));
  };
  const long = fill('long', x => record('long', { text: `drelvanor ${x}` }))(8 * MiB);
  const tooLong = fill('over', x => record('over', { text: x }))(8 * MiB + 1);
  const wide = record('wide', { text: `harnivel ${'\u4e16\u754c '.repeat(1_150_000)}` });
  const escaped = record('escaped', { text: 'E' }).replace('"E"', `"${'\\u4e16'.repeat(1_390_000)}"`);
  const nested = record('nested', { text: 'corvandel' }).replace('{', `{"x":[${'[],'.repeat(2_700_000)}[]],`);
  for (const line of [wide, escaped, nested]) assert.ok(Buffer.byteLength(line) > 7.5 * MiB && Buffer.byteLength(line) <= 8 * MiB);
  const big = await h.zip('big.zip', { 'documents/a': [long, tooLong, wide, escaped, nested].join('\n') }, 'store');
  const added = await h.json(['import', big]);
  assert.deepEqual(counts(added), [4, 0, 1, 0]);
  assert.deepEqual(added.skippedByReason, { RECORD_TOO_LONG: 1 });
  for (const word of ['drelvanor', 'harnivel', 'corvandel']) assert.equal((await h.json(['search', word])).results.length, 1, word);
  assert.equal((await h.json(['show', (await h.json(['search', 'harnivel'])).results[0].itemId], runInline)).truncated, true);

  const bad = await h.zip('bad.zip', { 'notes/bad': '{}\n'.repeat(1_000_000) }, 'store');
  const refused = await h.json(['import', bad]);
  assert.deepEqual(counts(refused), [0, 0, 1_000_000, 0]);
  assert.deepEqual(refused.skippedByReason, { RECORD_BAD_FIELD: 1_000_000 });

  const many = await h.zip('many.zip', { 'messages/a': Array.from({ length: 300 }, (_, i) => record(`m${i}`, { text: `Message ${i}` })).join('\n') });
  assert.deepEqual(counts(await h.json(['import', many])), [300, 0, 0, 0]);
  assert.deepEqual(counts(await h.json(['import', many])), [0, 300, 0, 0]);
});

test('A-73: `--as` names the source; an unknown name lists the sources before any secret, and a wrong source reads nothing', async t => {
  const h = await home(t);
  const path = await h.zip('records.zip', { 'notes/a': `${record('one')}\n` });
  assert.deepEqual(counts(await h.json(['import', path, '--as', 'google-takeout'])), [0, 0, 0, 0]);
  assert.match(await h.run(['import', path, '--as', 'google-takeout']), /Nothing in this file could be imported/u);
  assert.deepEqual(counts(await h.json(['import', path, '--as', 'backthought-records'])), [1, 0, 0, 0]);
  assert.deepEqual(counts(await h.json(['import', path])), [0, 1, 0, 0], 'recognised without a name too');
  const wrong = await runInline(h.dir, ['import', path, '--as', 'nonsense', '--vault', h.vault, '--passphrase-stdin'], { stdin: '' });
  assert.equal(wrong.code, 1);
  for (const { id, label } of IMPORT_SOURCES) assert.ok(wrong.stderr.includes(`--as ${id}: ${label}`));
});
