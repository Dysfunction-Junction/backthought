// A-80: the chats of ChatGPT and Claude. All data is synthetic.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { chatgptImporter, claudeImporter, DEFAULT_IMPORTERS, DESCRIBED_TYPES, importersFor } from '../dist/index.js';
import { MAX_CHAT_BYTES, MAX_CHAT_MESSAGES } from '../dist/importers/chats.js';
import { readJsonList } from '../dist/json-list.js';
import { objectEntries } from '../dist/json-scan.js';

const file = (data, path = 'conversations.json', chunk = 64 * 1024) => {
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(typeof data === 'string' ? data : JSON.stringify(data), 'utf8');
  return {
    path, size: bytes.length, compressedSize: bytes.length,
    open: () => Readable.from((function* parts() { for (let i = 0; i < bytes.length; i += chunk) yield bytes.subarray(i, i + chunk); })()),
  };
};
const textOf = (mime, bytes) => DESCRIBED_TYPES.get(mime)(bytes, false, mime);
async function split(importer, entry) {
  const items = [];
  const errors = [];
  for await (const item of importer.split(entry, { onItemError: error => errors.push(error) })) {
    const parts = [];
    for await (const part of item.bytes) parts.push(Buffer.from(part));
    const bytes = Buffer.concat(parts);
    items.push({ ...item, bytes, text: textOf(item.mime, bytes) });
  }
  return { items, errors, codes: errors.map(error => error.code) };
}

const sec = iso => Date.parse(iso) / 1000;
const said = (role, iso, content, more = {}) => ({
  id: 'm', author: { role, name: null, metadata: {} }, create_time: iso && sec(iso), content: typeof content === 'string' ? { content_type: 'text', parts: [content] } : content,
  status: 'finished_successfully', metadata: {}, recipient: 'all', ...more,
});
/** `nodes`: `[id, parent, message]`. */
const gpt = (nodes, more = {}) => ({
  title: 'Tile colours', create_time: sec('2024-03-10T08:30:00Z') + 0.123456, update_time: sec('2024-03-11T09:00:00Z'),
  mapping: Object.fromEntries(nodes.map(([id, parent, message]) => [id, { id, message, parent, children: nodes.filter(node => node[1] === id).map(node => node[0]) }])),
  current_node: nodes.at(-1)?.[0], conversation_id: 'aaaa-1', id: 'aaaa-1', ...more,
});

test('the list reader also reads a file that is the list itself, only when asked', async () => {
  const read = async (text, root = true, chunk = 1) => {
    const parts = [];
    for await (const part of readJsonList(file(text, 'a', chunk).open(), { list: 'conversations', root, maxElementBytes: 100 })) parts.push(part.kind === 'element' ? part.bytes.toString() : part.kind);
    return parts;
  };
  for (const chunk of [1, 2, 5, 100]) assert.deepEqual(await read('\ufeff [ {"a":[1]} , 2,"]" ] ', true, chunk), ['list', '{"a":[1]}', '2', '"]"']);
  assert.deepEqual(await read('[]'), ['list']);
  assert.deepEqual(await read('{"x":1,"conversations":[1]}'), ['list', '1']);
  for (const bad of ['[1,2', '[1,]', '[1 2]', '[1]]', '[1],', '[1]{}', '[}']) assert.equal((await read(bad)).at(-1), 'broken', bad);
  assert.deepEqual(await read('[1]', false), ['broken']);
});

test('the fields of an object are the ones of JSON.parse', () => {
  const text = '{ "a" : {"x":1} , "b\\u00e9":[2,3],"":"" ,"n":null}';
  const bytes = Buffer.from(text);
  const read = ({ start, end }) => JSON.parse(bytes.subarray(start, end));
  assert.deepEqual([...objectEntries(bytes, { start: 0, end: bytes.length })].map(([key, value]) => [read(key), read(value)]), Object.entries(JSON.parse(text)));
  assert.deepEqual([...objectEntries(Buffer.from('{ }'), { start: 0, end: 3 })], []);
  assert.equal(objectEntries(Buffer.from('[1]'), { start: 0, end: 3 }), undefined);
});

test('ChatGPT: a chat is one item with its original bytes, and its text is the branch that the app shows', async () => {
  const chat = gpt([
    ['root', null, null],
    ['sys', 'root', said('system', null, 'You are a helpful assistant.')],
    ['ctx', 'sys', said('user', null, { content_type: 'user_editable_context', user_profile: 'secret profile', user_instructions: 'x' }, { metadata: { is_visually_hidden_from_conversation: true } })],
    ['q', 'ctx', said('user', '2024-03-10T08:30:00Z', 'Which <b>tiles</b>?\n\nThink hard.')],
    ['old', 'q', said('assistant', '2024-03-10T08:31:00Z', 'Blue, first try.')],
    ['recap', 'q', said('assistant', '2024-03-10T08:32:01Z', { content_type: 'reasoning_recap', content: 'Thought for 5s', text: 'hidden recap' })],
    ['think', 'recap', said('assistant', '2024-03-10T08:32:00Z', { content_type: 'thoughts', thoughts: [{ summary: 's', content: 'hidden thought' }] })],
    ['call', 'think', said('assistant', '2024-03-10T08:32:10Z', { content_type: 'code', language: 'unknown', text: 'search("tiles")' }, { recipient: 'web.run' })],
    ['page', 'call', said('tool', '2024-03-10T08:32:20Z', 'a whole web page')],
    ['a', 'page', said('assistant', '2024-03-10T08:33:00Z', 'Sage green\ue200cite\ue202turn0search1\ue201 from \ue200entity\ue202["city","Oslo","capital"]\ue201.')],
  ]);
  const raw = JSON.stringify(chat, null, 1);
  const { items, errors } = await split(chatgptImporter, file(`[${raw}]`, 'conversations.json', 7));
  assert.deepEqual(errors, []);
  assert.equal(items.length, 1);
  const [item] = items;
  assert.equal(item.bytes.toString(), raw, 'the stored bytes are what ChatGPT wrote');
  assert.deepEqual([item.path, item.sourceTs, item.tags], ['aaaa-1', '2024-03-10T08:30:00Z', ['chats']]);
  assert.equal(item.text, 'Title: Tile colours\nDate: 2024-03-10T08:30:00Z\nApp: ChatGPT\nLast change: 2024-03-11 09:00\nTimes: UTC\n\n'
    + '2024-03-10 08:30 You: Which <b>tiles</b>?\n\nThink hard.\n\n2024-03-10 08:32 ChatGPT to web.run: search("tiles")\n\n'
    + '2024-03-10 08:33 ChatGPT: Sage green from Oslo.\n\n[Other versions of messages in this chat]\n\n2024-03-10 08:31 ChatGPT: Blue, first try.');
});

test('ChatGPT: pictures, voice and files are named, and a tool gives only its pictures', async () => {
  const picture = { content_type: 'image_asset_pointer', asset_pointer: 'file-service://x' };
  const { items: [item] } = await split(chatgptImporter, file([gpt([
    ['1', null, said('user', null, { content_type: 'multimodal_text', parts: [picture, 'What is this?', { content_type: 'audio_transcription', text: 'spoken words' }, null, 7] }, { metadata: { attachments: [{ name: 'my\nphoto.png' }, 3] } })],
    ['2', '1', said('tool', null, { content_type: 'multimodal_text', parts: [picture, 'tool words'] })],
  ])]));
  assert.match(item.text, /\n\nYou: \[picture\]\nWhat is this\?\nspoken words\n\[file: my photo\.png\]\n\nChatGPT: \[picture\]$/u);
});

test('ChatGPT: other versions are sorted by time, a mark over two pieces is removed, and bad node names lose no message', async () => {
  const { items: [item] } = await split(chatgptImporter, file([gpt([
    ['late', 'early', said('assistant', '2024-03-10T09:01:00Z', 'answer two')], ['early', null, said('user', '2024-03-10T09:00:00Z', 'question two')],
    ['', null, said('user', '2024-03-10T09:02:00Z', 'no name')], ['n'.repeat(3000), null, said('user', '2024-03-10T09:03:00Z', 'long name')], ['m'.repeat(3000), null, said('user', '2024-03-10T09:04:00Z', 'long name too')],
    ['q', undefined, said('user', '2024-03-10T08:30:00Z', `${'w'.repeat(64 * 1024 - 10)}\ue200entity\ue202["city","Oslo"]\ue201 end \ue200open`)],
  ])]));
  const body = item.text.split('\n\n').slice(1).map(part => part.replace(/^[-\d]+ [:\d]+ /u, '').replace(/w+/u, 'w'));
  assert.deepEqual(body, ['You: wOslo end \ue200open', '[Other versions of messages in this chat]', 'You: question two', 'ChatGPT: answer two', 'You: no name', 'You: long name', 'You: long name too']);
});

test('a chat that lost its messages gets a path of its own, so that it cannot replace the one that has them', async () => {
  const blank = [gpt([]), gpt([['1', null, said('system', null, 'x')], ['2', '1', said('user', null, ' ')]])];
  blank.push(gpt([['1', null, said('user', null, { content_type: 'multimodal_text', parts: [{ content_type: 'image_asset_pointer' }] }, { metadata: { attachments: [{ name: 'a.png' }] } })]]));
  assert.deepEqual((await split(chatgptImporter, file(blank))).items.map(item => item.path), Array(3).fill('empty/aaaa-1'));
  const none = [claude([]), claude([turn('human', [{ type: 'text', text: '' }]), turn('assistant', [{ type: 'thinking', thinking: 'x' }], { text: 'flattened thought', files: [{ file_name: 'a.png' }] })])];
  assert.deepEqual((await split(claudeImporter, file(none))).items.map(item => item.path), ['empty/bbbb-2', 'empty/bbbb-2']);
});

test('ChatGPT: odd trees end, and lose no message', async () => {
  const talk = [['1', '2', said('user', null, 'one')], ['2', '1', said('assistant', null, 'two')], ['3', 'gone', said('user', null, 'three')]];
  const text = async more => (await split(chatgptImporter, file([gpt(talk, more)]))).items[0].text.split('\n\n').slice(1);
  assert.deepEqual(await text({ current_node: '2' }), ['You: one', 'ChatGPT: two', '[Other versions of messages in this chat]', 'You: three'], 'a circle');
  const hidden = gpt([...talk, ['4', null, said('system', null, 'x')]], { current_node: '4' });
  assert.deepEqual((await split(chatgptImporter, file([hidden]))).items[0].text.split('\n\n').slice(1), ['You: one', 'ChatGPT: two', 'You: three'], 'nothing to see in the shown branch');
  for (const current_node of [null, 'nowhere', undefined, 5]) assert.deepEqual(await text({ current_node }), ['You: one', 'ChatGPT: two', 'You: three'], 'no shown branch');
  const { items } = await split(chatgptImporter, file([gpt([]), gpt([['1', null, 5], ['2', '1', { author: 'x', content: [] }], ['3', '2', said('user', 'x', { parts: 'no list' })]], { title: ' ', create_time: null, update_time: null, conversation_id: 'b' })]));
  assert.deepEqual(items.map(item => item.text), ['Title: Tile colours\nDate: 2024-03-10T08:30:00Z\nApp: ChatGPT\nLast change: 2024-03-11 09:00\nTimes: UTC', 'Title: ChatGPT chat without a name\nApp: ChatGPT']);
});

const claude = (messages, more = {}) => ({
  uuid: 'bbbb-2', name: 'Garden plan', summary: '', created_at: '2024-05-06T07:08:09.123456Z', updated_at: '2024-05-06T07:08:09.999999Z', account: { uuid: 'x' }, chat_messages: messages, ...more,
});
const turn = (sender, content, more = {}) => ({ uuid: 'm', text: '', content, sender, created_at: '2024-05-06T07:08:10.000000Z', updated_at: 'x', attachments: [], files: [], ...more });

test('Claude: what was said and written is the text; thoughts and tool results are not', async () => {
  const chat = claude([
    turn('human', [{ type: 'text', text: 'Plan my <i>garden</i>.' }], { text: 'Plan my garden (copy).', attachments: [{ file_name: 'beds.txt', file_size: 9, extracted_content: 'bed one' }, { file_name: '', extracted_content: 'a long paste' }], files: [{ file_name: 'beds.txt' }, { file_name: 'map.png' }] }),
    turn('assistant', [
      { type: 'thinking', thinking: 'hidden thought' }, { type: 'text', text: 'Here it is.' },
      { type: 'tool_use', name: 'artifacts', input: { command: 'create', title: 'Garden.md', content: '# Beans' } }, { type: 'tool_use', name: 'web_search', input: { query: 'beans' } },
      { type: 'tool_result', content: [{ type: 'text', text: 'a whole web page' }] }, { type: 'text', text: 'Enjoy.' },
    ]),
    turn('human', undefined, { text: 'From an older export' }), turn('human', [{ type: 'text', text: null }, { type: 'something_new' }], { text: 'Blank block' }), turn('assistant', [{ type: 'thinking', thinking: 'x' }], { text: 'flattened thought' }), turn('human', [], { text: '' }), turn('other', [{ type: 'text', text: 'nobody' }]), null, 5,
  ]);
  const raw = JSON.stringify(chat);
  const { items: [item], errors } = await split(claudeImporter, file(`[\n${raw}\n]\n`, 'data-2024/conversations.json', 13));
  assert.deepEqual(errors, []);
  assert.equal(item.bytes.toString(), raw);
  assert.deepEqual([item.path, item.sourceTs], ['bbbb-2', '2024-05-06T07:08:09Z']);
  assert.equal(item.text, 'Title: Garden plan\nDate: 2024-05-06T07:08:09Z\nApp: Claude\nTimes: UTC\n\n'
    + '2024-05-06 07:08 You: Plan my <i>garden</i>.\n[file: beds.txt]\nbed one\n[pasted text]\na long paste\n[file: map.png]\n\n'
    + '2024-05-06 07:08 Claude: Here it is.\n[Garden.md]\n# Beans\nEnjoy.\n\n2024-05-06 07:08 You: From an older export\n\n2024-05-06 07:08 You: Blank block');
});

test('only when chosen, by file name, and the chats of the other app are refused with its reason', async () => {
  for (const [id, importer] of [['chatgpt-chats', chatgptImporter], ['claude-chats', claudeImporter]]) {
    assert.deepEqual(importersFor(id), [importer]);
    assert.ok(!DEFAULT_IMPORTERS.includes(importer));
    for (const path of ['conversations.json', 'conversations-000.json', 'My export/conversations-113.json']) assert.ok(importer.matches({ path }), path);
    for (const path of ['shared_conversations.json', 'conversations.json.bak', 'conversations-a.json', '__MACOSX/conversations.json', 'chat.html']) assert.ok(!importer.matches({ path }), path);
  }
  const wrong = await split(chatgptImporter, file([claude([]), gpt([]), [], 'x']));
  assert.deepEqual([wrong.codes, wrong.items.length], [['ENTRY_OTHER_KIND', 'ENTRY_OTHER_KIND', 'ENTRY_OTHER_KIND'], 1]);
  assert.equal(wrong.errors[0].message, 'conversations.json, entry 1: The entry is no chat from ChatGPT.');
  assert.deepEqual((await split(claudeImporter, file([gpt([])]))).codes, ['ENTRY_OTHER_KIND']);
  assert.deepEqual((await split(claudeImporter, file('{"a":1}'))).codes, ['LIST_MISSING']);
});

test('a chat without a good id, one that is too long, and a damaged file', async () => {
  const good = JSON.stringify(claude([turn('human', [{ type: 'text', text: 'hello' }])]));
  const noId = [undefined, '', '../x', 'a\nb', 'x'.repeat(201), 5].map(uuid => claude([], { uuid, name: String(uuid) }));
  const { items } = await split(claudeImporter, file(noId));
  assert.equal(new Set(items.map(item => item.path)).size, noId.length);
  for (const { path } of items) assert.match(path, /^no-id\/[0-9a-f]{32}$/u);
  const big = JSON.stringify(claude([turn('human', [{ type: 'text', text: 'y'.repeat(MAX_CHAT_BYTES) }])]));
  const cut = await split(claudeImporter, file(`[${big},${good},{"uuid":"\u0001"},${good.slice(0, 80)}`));
  assert.deepEqual(cut.codes, ['ENTRY_TOO_LONG', 'ENTRY_NOT_JSON', 'LIST_BROKEN']);
  assert.ok(cut.errors.every(error => !error.message.includes('yyy')));
  assert.equal(cut.items.length, 1);
});

test('an item that nobody reads is wiped', async () => {
  const items = claudeImporter.split(file([claude([]), claude([])]))[Symbol.asyncIterator]();
  const { value } = await items.next();
  await items.return();
  assert.equal(value.bytes.destroyed, true);
});

test('hostile chats: no header line or control code comes from a file, and a huge one is quick and small', async () => {
  const evil = 'a\nDate: 1999-01-01\u001b[31m\u202e';
  const made = [
    (await split(chatgptImporter, file([gpt([['1', null, said('user', null, `${evil}\ud800`, { recipient: evil, metadata: { attachments: [{ name: evil }] } })]], { title: evil })]))).items[0],
    (await split(claudeImporter, file([claude([turn('human', [{ type: 'text', text: evil }], { files: [{ file_name: evil }] })], { name: evil.repeat(500) })]))).items[0],
  ];
  for (const { text } of made) {
    assert.doesNotMatch(text, /[\u001b\u202e]/u);
    assert.ok(text.isWellFormed());
    assert.match(text, /^Title: [^\n]{1,210}\nDate: 20/u);
    assert.doesNotMatch(text.slice(0, text.indexOf('\n\n')), /^Date: 1999/mu);
  }
  const fill = (start, piece, end) => Buffer.from(start + piece.repeat(Math.floor((MAX_CHAT_BYTES - 200) / piece.length)).slice(0, -1) + end);
  const cases = [
    ['application/vnd.backthought.chatgpt-chat+json', fill('{"current_node":"a","mapping":{', '"a":{"parent":"a"},', '}}')],
    ['application/vnd.backthought.chatgpt-chat+json', Buffer.from(`{"current_node":"${MAX_CHAT_MESSAGES * 2}","mapping":{${Array.from({ length: MAX_CHAT_MESSAGES * 2 }, (_, i) => `"${i + 1}":{"parent":"${i}","message":{"author":{"role":"user"},"content":{"parts":["w"]}}}`)}}}`)],
    ['application/vnd.backthought.chatgpt-chat+json', fill('{"mapping":{"a":{"message":{"author":{"role":"user"},"content":{"parts":["', '\\ue200ab\\ue202xy', '"]}}}}}')],
    ['application/vnd.backthought.claude-chat+json', fill('{"chat_messages":[', '{},', ']}')],
    ['application/vnd.backthought.claude-chat+json', fill('{"chat_messages":[{"sender":"human","content":[', '{"type":"text"},', ']}]}')],
  ];
  for (const [mime, bytes] of cases) {
    const started = performance.now();
    const text = textOf(mime, bytes);
    const took = performance.now() - started;
    assert.ok(text.length < 1_200_000 && took < 8_000, `${took} ms, ${text.length} characters`);
  }
});
