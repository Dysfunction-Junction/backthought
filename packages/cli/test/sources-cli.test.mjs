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

test('chats of ChatGPT and Claude: a longer chat replaces the earlier one, a redaction covers both, and code stays', async t => {
  const h = await home(t);
  const at = Date.parse('2024-03-10T08:30:00Z') / 1000;
  const gpt = (id, ...texts) => ({
    title: `Chat ${id}`, create_time: at, update_time: at + texts.length, conversation_id: id, current_node: String(texts.length),
    mapping: Object.fromEntries(texts.map((text, i) => [String(i + 1), { parent: String(i), message: { author: { role: i % 2 ? 'assistant' : 'user' }, create_time: at + i * 60, content: { content_type: 'text', parts: [text] } } }])),
  });
  const claude = (uuid, ...texts) => ({ uuid, name: `Chat ${uuid}`, created_at: '2023-05-06T07:08:09.123456Z', updated_at: '2023-05-06T07:08:09.123456Z',
    chat_messages: texts.map((text, i) => ({ sender: i % 2 ? 'assistant' : 'human', created_at: '2023-05-06T07:08:09.123456Z', text, content: [{ type: 'text', text }] })) });
  const as = ['--as', 'chatgpt-chats'];
  assert.deepEqual(await h.load({ 'conversations.json': [gpt('a', 'first brindlewick')] }), [0, 0, 0, 1], 'only when chosen');
  assert.deepEqual(await h.load({ 'conversations.json': [gpt('a', 'first brindlewick'), gpt('b', 'other brindlewick')], 'chat.html': 'x' }, ...as), [2, 0, 0, 1]);
  const longer = { 'conversations-000.json': [gpt('b', 'other brindlewick')], 'conversations-001.json': [gpt('a', 'first brindlewick', 'Use <div class="x"> here.')] };
  assert.deepEqual(await h.load(longer, ...as), [1, 1, 0, 0]);
  assert.deepEqual(await h.load(longer, ...as), [0, 2, 0, 0]);
  assert.deepEqual(await h.load({ 'conversations.json': [claude('a', 'claude brindlewick')] }, '--as', 'claude-chats'), [1, 0, 0, 0]);
  assert.deepEqual(await h.load({ 'conversations.json': [claude('a', 'claude brindlewick')] }, ...as), [0, 0, 1, 0], 'the wrong app');

  const list = async () => (await h.json(['timeline'])).items.map(item => [item.source, item.title, item.itemDate]);
  const both = [['chatgpt/chats', 'Chat a', '2024-03-10T08:30:00.000Z'], ['chatgpt/chats', 'Chat b', '2024-03-10T08:30:00.000Z'], ['claude/chats', 'Chat a', '2023-05-06T07:08:09.000Z']];
  assert.deepEqual((await list()).sort(), both);
  await h.json(['index', 'rebuild']);
  assert.deepEqual((await list()).sort(), both);
  const { results } = await h.json(['search', 'brindlewick', '--source', 'chatgpt/chats']);
  assert.equal(results.length, 2);
  const chat = results.find(item => item.title === 'Chat a');
  assert.match((await h.json(['show', chat.itemId])).text, /\n\n2024-03-10 08:30 You: first brindlewick\n\n2024-03-10 08:31 ChatGPT: Use <div class="x"> here\.$/u);

  const seq = String(chat.eventSeq);
  const { redactions } = await h.json(['redact', seq, '--confirm', seq]);
  assert.equal(redactions.length, 2, 'the shorter version too');
  await h.json(['index', 'rebuild']);
  assert.deepEqual((await list()).sort(), both.slice(1));
});
