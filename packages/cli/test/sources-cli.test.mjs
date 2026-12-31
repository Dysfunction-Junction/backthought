// A-77: Chrome history, Facebook messages and Markdown notes through the command line. All data is synthetic.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { writeZipArchive } from 'importers/fixtures';
import { initVault, PASSPHRASE, runInline, scratch } from './helpers.mjs';

async function home(t) {
  const dir = scratch(t, 'foundry-sources-');
  const { home: vault } = await initVault(dir);
  const run = async argv => {
    const result = await runInline(dir, [...argv, '--vault', vault, '--passphrase-stdin'], { stdin: `${PASSPHRASE}\n` });
    assert.equal(result.code, 0, `${argv.join(' ')}: ${result.stderr}`);
    return result.stdout;
  };
  let zips = 0;
  const load = async (files, ...more) => {
    const path = join(dir, `${++zips}.zip`);
    await writeZipArchive(path, Object.entries(files).map(([file, data]) => ({ path: file, data: Buffer.from(typeof data === 'string' ? data : JSON.stringify(data), 'utf8') })));
    const { itemsAdded, itemsAlreadyPresent, itemsSkipped, unrecognisedEntries } = JSON.parse(await run(['import', path, ...more, '--json']));
    return [itemsAdded, itemsAlreadyPresent, itemsSkipped, unrecognisedEntries];
  };
  return { run, load, json: async argv => JSON.parse(await run([...argv, '--json'])) };
}

test('Chrome history arrives by itself with an export from Google, and a newer export adds only the new days', async t => {
  const h = await home(t);
  const visit = (iso, title) => ({ title, url: 'https://example.org/a', time_usec: Date.parse(iso) * 1000 });
  const old = [visit('2023-12-31T23:00:00Z', 'Year end corvandel'), visit('2023-12-30T10:00:00Z', 'Older corvandel')];
  const file = 'Takeout/Chrome/History.json';
  assert.deepEqual(await h.load({ [file]: { 'Browser History': old } }), [2, 0, 0, 0]);
  assert.deepEqual(await h.load({ [file]: { 'Browser History': old } }, '--as', 'google-takeout'), [0, 2, 0, 0]);
  assert.deepEqual(await h.load({ [file]: { 'Browser History': [visit('2024-01-02T10:00:00Z', 'New corvandel'), ...old] } }), [1, 2, 0, 0]);
  const { items } = await h.json(['timeline', '--source', 'google-takeout/chrome']);
  assert.deepEqual(items.map(item => [item.title, item.wholeDay, item.snippet]), [
    ['Web history, 2 January 2024', true, '10:00 New corvandel https://example.org/a'],
    ['Web history, 31 December 2023', true, '23:00 Year end corvandel https://example.org/a'],
    ['Web history, 30 December 2023', true, '10:00 Older corvandel https://example.org/a'],
  ]);
  assert.equal((await h.json(['search', 'corvandel'])).results.length, 3);
});

test('Facebook: the files of a chat become months, also after the import is repeated, and the text is repaired', async t => {
  const h = await home(t);
  const latin = text => Buffer.from(text, 'utf8').toString('latin1');
  const chat = messages => ({ participants: [{ name: latin('Zoë Testperson') }], messages, title: latin('Zoë Testperson'), thread_path: 'inbox/z_1' });
  const at = (iso, content) => ({ sender_name: latin('Zoë Testperson'), timestamp_ms: Date.parse(iso), content: latin(content) });
  const folder = 'your_facebook_activity/messages/inbox/z_1';
  const files = {
    [`${folder}/message_1.json`]: chat([at('2024-03-20T10:00:00Z', 'Größe zelvinor'), at('2024-03-10T10:00:00Z', 'middle zelvinor')]),
    [`${folder}/message_2.json`]: chat([at('2024-03-01T10:00:00Z', 'first zelvinor'), at('2024-02-01T10:00:00Z', 'February zelvinor')]),
    [`${folder}/photos/1.jpg`]: 'x',
  };
  assert.deepEqual(await h.load(files), [2, 0, 0, 1]);
  assert.deepEqual(await h.load(files, '--as', 'facebook-messages'), [0, 2, 0, 1]);
  const { results } = await h.json(['search', 'Größe', '--source', 'facebook/messages']);
  assert.deepEqual(results.map(item => [item.title, item.itemDate]), [['Zoë Testperson, March 2024', '2024-03-01T10:00:00.000Z']]);
  assert.match((await h.json(['show', results[0].itemId])).text, /\n\n2024-03-01 10:00 Zoë Testperson: first zelvinor\n[^\n]*middle zelvinor\n2024-03-20 10:00 Zoë Testperson: Größe zelvinor$/u);
});

test('Markdown notes arrive only when chosen, with their markup and file name', async t => {
  const h = await home(t);
  const files = {
    'Notes/Garden plan.md': 'Plant <b>beans</b> plevandor.', 'Notes/Dated.md': '---\ndate: 2024-05-06\n---\n# Spring beds\nplevandor two',
    'Notes/Empty.md': '', 'Notes/.obsidian/x.md': 'settings', 'Notes/picture.png': 'x',
  };
  assert.deepEqual(await h.load(files), [0, 0, 0, 5]);
  assert.deepEqual(await h.load(files, '--as', 'markdown-notes'), [3, 0, 0, 2]);
  assert.deepEqual(await h.load(files, '--as', 'markdown-notes'), [0, 3, 0, 2]);
  const { results } = await h.json(['search', 'plevandor']);
  assert.deepEqual(results.map(item => [item.title, item.itemDate, item.wholeDay]).sort(), [['Garden plan', null, false], ['Spring beds', '2024-05-06T12:00:00.000Z', true]]);
  assert.equal((await h.json(['show', results.find(item => item.title === 'Garden plan').itemId])).text, 'Title: Garden plan\nFile: Notes/Garden plan.md\n\nPlant <b>beans</b> plevandor.');
  assert.equal((await h.json(['search', 'Garden plan.md'])).results.length, 1, 'found by its file name');
  assert.ok((await h.json(['timeline', '--undated'])).items.some(item => item.title === 'Empty'));
});
