// A-77: the reader for long JSON lists, Chrome history, Facebook messages and Markdown notes. All data is synthetic.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import {
  archiveFor, chromeImporter, DEFAULT_IMPORTERS, DESCRIBED_TYPES, facebookImporter, facebookThreads, importersFor, markdownImporter,
} from '../dist/index.js';
import { ElementGroups, MAX_GROUP_BYTES, MAX_GROUP_ELEMENTS, readJsonList } from '../dist/json-list.js';

const HISTORY = 'Takeout/Chrome/History.json';
const file = (path, data, chunk = 64 * 1024) => {
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(typeof data === 'string' ? data : JSON.stringify(data), 'utf8');
  return {
    path, size: bytes.length, compressedSize: bytes.length,
    open: () => Readable.from((function* parts() { for (let i = 0; i < bytes.length; i += chunk) yield bytes.subarray(i, i + chunk); })()),
  };
};
async function split(importer, entry, limit) {
  const items = [];
  const errors = [];
  for await (const item of importer.split(entry, { onItemError: error => errors.push(error), ...(limit ? { maxItemBytes: limit } : {}) })) {
    const parts = [];
    for await (const part of item.bytes) parts.push(Buffer.from(part));
    const bytes = Buffer.concat(parts);
    items.push({ ...item, bytes, text: DESCRIBED_TYPES.get(item.mime.split(';', 1)[0])(bytes, false, item.mime) });
  }
  return { items, errors, codes: errors.map(error => error.code) };
}
const usec = iso => Date.parse(iso) * 1000;
const visit = (iso, title, url = 'https://example.org/') => ({ favicon_url: 'x', page_transition_qualifier: 'LINK', title, url, time_usec: usec(iso), client_id: 'c' });

test('the list reader finds the same elements as JSON.parse, at every chunk size, and stops at damage', async () => {
  const read = async (text, chunk = 1, options = {}) => {
    const parts = [];
    for await (const part of readJsonList(file('a', text, chunk).open(), { list: 'l', fields: ['t'], maxElementBytes: 1000, ...options })) {
      parts.push(part.kind === 'element' ? part.bytes.toString() : part.kind === 'field' ? `t=${part.bytes}` : part.kind === 'too-long' ? `long ${part.size}` : part.kind);
    }
    return parts;
  };
  const body = '{ "x" : {"l":[1]} , "l" : [ {"a":"]}\\"\\\\"} , 12,"s,]" ,[ [] ,{}],null ] , "t" : "T\\u00e9" , "z":3}';
  const expected = ['list', '{"a":"]}\\"\\\\"}', '12', '"s,]"', '[ [] ,{}]', 'null', 't="T\\u00e9"'];
  const before = Buffer.from(body);
  const kept = Buffer.from(body);
  for await (const part of readJsonList([kept.subarray(0, 40), kept.subarray(40)], { list: 'l', maxElementBytes: 1000 })) void part;
  assert.ok(before.equals(kept), 'the archive\'s bytes are never written to');
  for (const chunk of [1, 2, 3, 7, 1000]) assert.deepEqual(await read(body, chunk), expected);
  assert.deepEqual(await read(`\ufeff${body}`), expected, 'a byte order mark is skipped');
  assert.deepEqual(await read('{"l":[]}'), ['list']);
  assert.deepEqual(await read('{}'), []);
  assert.deepEqual(await read('{"l":[1,"12345678901",2]}', 3, { maxElementBytes: 10 }), ['list', '1', 'long 13', '2']);
  for (const bad of ['', '[]', '{"l":[1,2', '{"l":[1,]}', '{"l":[1 2]}', '{"l":[1]', '{"l":[1]}x', '{"l" [1]}', '{"l":}', '{,}', '{"l":[1],}', '{"\\x":1}']) {
    assert.equal((await read(bad)).at(-1), 'broken', bad);
  }
  assert.deepEqual(await read('{"l":[1,{"a":'), ['list', '1', 'broken']);
});

test('groups: the last eight stay open, a full group is split, and the older groups do not depend on newer elements', () => {
  const run = keys => {
    const groups = new ElementGroups();
    const out = [];
    for (const [key, text] of keys) out.push(...groups.add(key, Buffer.from(text)));
    return [...out, ...groups.finish()].map(group => `${group.key}/${group.part}:${String(group.elements).replaceAll(',\n', '|')}`).sort();
  };
  const big = 'x'.repeat(MAX_GROUP_BYTES / 2);
  assert.deepEqual(run([['a', big], ['a', big], ['a', '1']]).map(text => text.length), [big.length + 4, big.length + 6]);
  assert.deepEqual(run(Array(MAX_GROUP_ELEMENTS + 1).fill(['a', ''])).map(text => text.length), [4 + MAX_GROUP_ELEMENTS - 1, 4]);
  const huge = 'h'.repeat(3 * 1024 * 1024);
  assert.deepEqual(run([['a', huge], ['b', huge], ['a', '1']]).map(text => text.slice(0, 4)), ['a/1:', 'a/2:', 'b/1:'], 'huge entries are not held together');
  const old = Array.from({ length: 30 }, (_, i) => [`k${10 + (i >> 1)}`, String(i)]);
  const before = run(old);
  const after = run([['z', 'n1'], ['y', 'n2'], ...old]);
  assert.deepEqual(after.filter(text => text.startsWith('k')), before);
  assert.deepEqual(run([['a', '1'], ...Array.from({ length: 8 }, (_, i) => [`k${i}`, '']), ['a', '2']]).filter(text => text.startsWith('a')), ['a/1:1', 'a/2:2']);
});

test('Chrome history: one item for each UTC day with its original entries, and nothing without a date is lost', async () => {
  const entries = [visit('2024-03-05T23:59:59Z', 'Late <b>page</b>'), visit('2024-03-05T08:01:00Z', 'Early page', `https://example.org/${'q'.repeat(900)}`),
    visit('2024-03-04T10:00:00Z', 'Day before'), { title: 'No time', url: 'https://example.org/n' }, { title: 'Odd', time_usec: 'soon' }, 7,
    { title: 'As text', time_usec: String(usec('2024-03-04T11:00:00Z')) }, { title: 'Year 1601', time_usec: -11644473600000000 }];
  const raw = `{"Browser History": [${entries.map(entry => JSON.stringify(entry)).join(', ')}], "Session": []}`;
  for (const path of [HISTORY, 'Takeout/Chrome/BrowserHistory.json']) assert.ok(chromeImporter.matches({ path }));
  for (const path of ['Takeout/Chrome/Bookmarks.json', 'x/Takeout/Chrome/History.json', 'Takeout/Chrome/Extensions/History.json']) assert.ok(!chromeImporter.matches({ path }));
  const { items, errors } = await split(chromeImporter, file(HISTORY, raw, 11));
  assert.deepEqual(errors, []);
  assert.deepEqual(items.map(item => [item.path, item.sourceTs]).sort(), [['2024-03-04', '2024-03-04T12:00:00Z'], ['2024-03-05', '2024-03-05T12:00:00Z'], ['undated', undefined]]);
  const stored = items.flatMap(item => JSON.parse(item.bytes)['Browser History']);
  assert.deepEqual(stored.map(entry => JSON.stringify(entry)).sort(), entries.map(entry => JSON.stringify(entry)).sort());
  const text = items.find(item => item.path === '2024-03-05').text;
  assert.match(text, /^Title: Web history, 5 March 2024\nDate: 2024-03-05\nTimes: 08:01 to 23:59 \(UTC\)\n\n08:01 Early page https:\/\/example\.org\/q{480}\.\.\.\n23:59 Late <b>page<\/b> https:\/\/example\.org\/$/u);
  assert.match(items.find(item => item.path === 'undated').text, /^Title: Web history without a date\n\nNo time/u);
});

test('an item that nobody reads is wiped, and one that is read belongs to the reader', async () => {
  const raw = { 'Browser History': [visit('2024-03-05T10:00:00Z', 'One'), visit('2024-03-04T10:00:00Z', 'Two')] };
  const items = chromeImporter.split(file(HISTORY, raw))[Symbol.asyncIterator]();
  const { value: read } = await items.next();
  const parts = [];
  for await (const part of read.bytes) parts.push(part);
  assert.match(Buffer.concat(parts).toString(), /One/u, 'not wiped after it was read');
  const { value: left } = await items.next();
  const iterator = left.bytes[Symbol.asyncIterator]();
  await iterator.next();
  await items.return();
  assert.equal(left.bytes.destroyed, true);
});

test('Chrome history: damage, a long entry and a missing list are errors, and the rest arrives', async () => {
  const good = JSON.stringify(visit('2024-03-05T10:00:00Z', 'Good'));
  const cut = await split(chromeImporter, file(HISTORY, `{"Browser History":[${good},{"title":"\u0001"},${JSON.stringify({ title: 'x'.repeat(3000) })},${good.replace('Good', 'Also')},{"tit`), 2000);
  assert.deepEqual(cut.codes, ['ENTRY_NOT_JSON', 'ENTRY_TOO_LONG', 'LIST_BROKEN']);
  assert.deepEqual(cut.items.map(item => JSON.parse(item.bytes)['Browser History'].map(entry => entry.title)), [['Good', 'Also']]);
  assert.ok(cut.errors.every(error => !error.message.includes('xxx')));
  const invalid = await split(chromeImporter, file(HISTORY, Buffer.concat([Buffer.from('{"Browser History":["'), Buffer.from([0xff]), Buffer.from(`",${good}]}`)])));
  assert.deepEqual([invalid.codes, invalid.items.length], [['ENTRY_NOT_JSON'], 1]);
  assert.deepEqual((await split(chromeImporter, file(HISTORY, '{"Other":[]}'))).codes, ['LIST_MISSING']);
  assert.deepEqual((await split(chromeImporter, file(HISTORY, '{"Browser History":[]}'))).codes, []);
});

const latin = text => Buffer.from(text, 'utf8').toString('latin1');
const message = (iso, sender, fields) => ({ sender_name: latin(sender), timestamp_ms: Date.parse(iso), ...fields });
const thread = (messages, more = {}) => ({
  participants: [{ name: latin('Zoë Testperson') }, { name: 'Ola Example' }], messages, title: latin('Zoë Testperson'), is_still_participant: true, thread_path: 'inbox/zoe_1', ...more,
});
const FB = 'your_facebook_activity/messages/inbox/zoe_1';

test('Facebook: the files of a chat are one list, a month is one item, and broken letters are repaired only in the text', async () => {
  const newest = [message('2024-04-02T10:00:00Z', 'Zoë Testperson', { content: latin('Größe 🎉') }), message('2024-03-31T09:00:00Z', 'Ola Example', { photos: [{ uri: 'a' }, { uri: 'b' }] })];
  const older = [message('2024-03-01T08:00:00Z', 'Ola Example', { content: 'See this', share: { link: 'https://example.org/s' } }),
    message('2024-02-10T08:00:00Z', 'Zoë Testperson', { call_duration: 61, content: 'Call' }), { sender_name: 'Ola Example', content: 'no time' }];
  const archive = facebookThreads({
    parts: ['a.zip'], close: async () => {},
    entries: [file(`${FB}/message_10.json`, thread([message('2024-01-05T08:00:00Z', 'Ola Example', { is_unsent: true })])), file(`${FB}/message_2.json`, thread(older), 5),
      file(`${FB}/message_1.json`, thread(newest), 5), file(`${FB}/photos/1.jpg`, 'x'), file('your_facebook_activity/messages/archived_threads/b_2/message_1.json', thread([]))],
  });
  assert.equal(archive.entries.length, 3);
  const entry = archive.entries.find(found => found.path === `${FB}/message_1.json`);
  const { items, errors } = await split(facebookImporter, entry);
  assert.deepEqual(errors, []);
  assert.deepEqual(items.map(item => item.path).sort(), ['2024-01', '2024-02', '2024-03', '2024-04', 'undated'].map(month => `inbox/zoe_1/${month}`));
  const month = name => items.find(item => item.path.endsWith(name));
  assert.equal(month('2024-03').sourceTs, '2024-03-01T08:00:00Z');
  assert.equal(month('2024-03').text, 'Title: Zoë Testperson, March 2024\nDate: 2024-03-01T08:00:00Z\nPeople: Zoë Testperson, Ola Example\nTimes: UTC\n\n'
    + '2024-03-01 08:00 Ola Example: See this https://example.org/s\n2024-03-31 09:00 Ola Example: [2 photos]');
  assert.match(month('2024-04').text, /Zoë Testperson: Größe 🎉$/u);
  assert.match(month('2024-02').text, /Call \[call, 61 s\]$/u);
  assert.match(month('2024-01').text, /\[message was taken back\]$/u);
  assert.match(month('undated').text, /^Title: Zoë Testperson, no date\nPeople: [^\n]*\n\nOla Example: no time$/u);
  assert.equal(JSON.parse(month('2024-04').bytes).messages[0].content, latin('Größe 🎉'), 'the stored bytes are what Facebook wrote');
  assert.deepEqual(items.flatMap(item => JSON.parse(item.bytes).messages.map(entry => JSON.stringify(entry))).sort(),
    [...newest, ...older, message('2024-01-05T08:00:00Z', 'Ola Example', { is_unsent: true })].map(entry => JSON.stringify(entry)).sort());
  assert.deepEqual((await split(facebookImporter, archive.entries.find(found => found.path.includes('b_2')))).items, [], 'a chat without messages is no error');

  for (const path of [`${FB}/message_1.json`, 'your_facebook_activity/messages/filtered_threads/a/message_12.json']) assert.ok(facebookImporter.matches({ path }));
  for (const path of ['your_instagram_activity/messages/inbox/a/message_1.json', `x/${FB}/message_1.json`, `${FB}/message_1.html`, `${FB}/photos/message_1.json`]) assert.ok(!facebookImporter.matches({ path }));
});

test('Facebook: attachments are counted only when there are some', async () => {
  const fields = [{ photos: null }, { photos: 7 }, { photos: 'x' }, { photos: [] }, { photos: { uri: 'a' } }, { sticker: { uri: 'a' } }, { videos: [{ uri: 'a' }, { uri: 'b' }] }];
  const { items } = await split(facebookImporter, file(`${FB}/message_1.json`, thread(fields.map((more, i) => message(`2024-04-02T10:0${i}:00Z`, 'A', more)))));
  assert.deepEqual(items[0].text.split('\n').filter(line => line.startsWith('2024-04-02 ')).map(line => line.slice('2024-04-02 10:00 A:'.length).trim()), ['', '', '', '', '[photo]', '[sticker]', '[2 videos]']);
});

test('the groups that wait behind an item are wiped when the reader stops', async t => {
  const made = [];
  const alloc = Buffer.alloc;
  t.after(() => { Buffer.alloc = alloc; });
  const history = file(HISTORY, { 'Browser History': [1, 2, 3].map(day => visit(`2024-03-0${day}T10:00:00Z`, `velmoquist ${day}`)) });
  Buffer.alloc = (...args) => { const bytes = alloc.apply(Buffer, args); made.push(bytes); return bytes; };
  const items = chromeImporter.split(history)[Symbol.asyncIterator]();
  assert.equal((await items.next()).done, false);
  Buffer.alloc = alloc;
  const waiting = made.filter(bytes => /velmoquist [123]/u.test(bytes.toString()));
  assert.ok(waiting.length >= 3);
  await items.return();
  for (const bytes of waiting) assert.doesNotMatch(bytes.toString(), /velmoquist/u);
});

test('Facebook: a damaged file does not hide the other files of its chat, and good text is not "repaired"', async () => {
  const one = file(`${FB}/message_1.json`, JSON.stringify(thread([message('2024-04-02T10:00:00Z', 'A', { content: 'caf\u00e9 and \u20ac' })])).slice(0, -60));
  const two = file(`${FB}/message_2.json`, thread([message('2024-03-02T10:00:00Z', 'A', { content: 'caf\u00e9' })]));
  const { entries: [entry] } = facebookThreads({ parts: [], close: async () => {}, entries: [two, one] });
  const { items, codes } = await split(facebookImporter, entry);
  assert.deepEqual(codes, ['LIST_BROKEN']);
  assert.equal(items.length, 2);
  assert.match(items.map(item => item.text).join('\n'), /café and €[^]*café$/u);
});

test('Facebook: a damaged title or list of people is left out, and the chat stays readable', async () => {
  const good = JSON.stringify(thread([message('2024-04-02T10:00:00Z', 'Ola Example', { content: 'still here' })]));
  for (const bad of ['"\\x"', '{"a" 1}', '"\u0001"', 'tru']) {
    const { items, codes } = await split(facebookImporter, file(`${FB}/message_1.json`, good.replace(/"title":"[^"]*"/u, `"title":${bad}`)));
    assert.deepEqual(codes, []);
    assert.match(items[0].text, /^Title: Zoë Testperson, Ola Example, April 2024\n[^]*still here$/u, bad);
    JSON.parse(items[0].bytes);
  }
});

const note = async (text, path = 'My notes/Garden plan.md') => (await split(markdownImporter, file(path, text))).items[0];

test('Markdown: the file is stored as it is; the title, the day and the properties come from it', async () => {
  const text = '---\ndate: 2024-05-06\ntags: [garden]\n---\n\n# Spring *beds* #\n\nPlant <b>beans</b>.\r\n```\n# no heading\n```\n';
  const item = await note(text);
  assert.equal(item.bytes.toString(), text);
  assert.equal(item.path, 'My notes/Garden plan.md');
  assert.equal(item.sourceTs, '2024-05-06T12:00:00Z');
  assert.equal(item.text, 'Title: Spring *beds*\nDate: 2024-05-06\nFile: My notes/Garden plan.md\nProperties: date: 2024-05-06; tags: [garden]\n\n\n\nPlant <b>beans</b>.\n```\n# no heading\n```\n');
  assert.match((await note('```\n# code\n```\nplain')).text, /^Title: Garden plan\nFile: /u);
  assert.match((await note('\ufeff## Second level\nx')).text, /^Title: Second level\n/u);
  assert.match((await note('', 'Zo\u00eb "q".md')).text, /^Title: Zo\u00eb "q"\nFile: Zo\u00eb "q"\.md$/u);
  const long = await note(`---\nabout: ${'y'.repeat(500)}\n---\n# T\nbody`);
  assert.match(long.text, /^Title: T\nFile: [^\n]*\n\n---\nabout: y+\n---\n\nbody$/u);
  assert.match((await note(`# ${'w'.repeat(5000)}`)).text, /^Title: w{200}\n[^]*w{5000}$/u, 'a cut title stays whole in the text');
});

test('Markdown: a date counts only when it is clearly one', async () => {
  const cases = { '2024-05-06T10:00:00Z': '2024-05-06T10:00:00Z', '"2024-05-06"': '2024-05-06T12:00:00Z', '2024-05-06T23:30:00-05:00': '2024-05-07T04:30:00Z', '2024-05-06 23:30:15 +0200': '2024-05-06T21:30:15Z',
    '2024-05-06 23:30': '2024-05-06T12:00:00Z', '2024-02-30': undefined, '05/06/2024': undefined, 'May 6': undefined, '2024': undefined, '': undefined };
  for (const [value, expected] of Object.entries(cases)) assert.equal((await note(`---\ncreated: ${value}\n---\nx`)).sourceTs, expected, value);
  assert.equal((await note('date: 2024-05-06\n\nx')).sourceTs, undefined, 'not in the front matter');
  assert.equal((await note('---\ndate: 2024-05-06\nno end')).sourceTs, undefined);
  assert.equal((await note('---\ndate: soon\ncreated: 2024-05-06\n---\n')).sourceTs, '2024-05-06T12:00:00Z');
});

test('Markdown: only when chosen, and not the folders of settings, deleted notes and macOS', () => {
  assert.ok(!DEFAULT_IMPORTERS.includes(markdownImporter));
  assert.deepEqual(importersFor('markdown-notes'), [markdownImporter]);
  for (const path of ['a.md', 'x/y/B.MD']) assert.ok(markdownImporter.matches({ path }));
  for (const path of ['.obsidian/a.md', 'v/.obsidian/plugins/a.md', 'v/.trash/a.md', '__MACOSX/._a.md', 'a.txt', 'a.md/x.png', 'md']) assert.ok(!markdownImporter.matches({ path }), path);
  const archive = { entries: [], parts: [], close: async () => {} };
  assert.equal(archiveFor(archive, 'markdown-notes'), archive);
  assert.notEqual(archiveFor(archive), archive, 'the automatic sources include Facebook');
});

test('hostile values: no header line, control code or slow case comes from a file', async () => {
  const evil = 'a\nDate: 1999-01-01\u001b[31m\u202e';
  const [day] = (await split(chromeImporter, file(HISTORY, { 'Browser History': [visit('2024-03-05T10:00:00Z', evil, `${evil}${'\ud800'}`)] }))).items;
  const [chat] = (await split(facebookImporter, file(`${FB}/message_1.json`, thread([message('2024-03-05T10:00:00Z', evil, { content: evil })], { title: evil, participants: [{ name: evil }, 5, null] })))).items;
  const page = await note(`---\nx: ${evil}\n---\n# ${evil}`, `n/${evil}".md`);
  for (const { text } of [day, chat, page]) {
    const head = text.slice(0, text.indexOf('\n\n'));
    assert.doesNotMatch(text, /[\u001b\u202e]/u);
    assert.ok((head.match(/^Date: /gmu) ?? []).every(() => !/^Date: 1999/mu.test(head)), head);
  }
  const started = performance.now();
  for (const text of [`# ${'# '.repeat(2_000_000)}`, `---\n${'- '.repeat(2_000_000)}`, `${' '.repeat(4_000_000)}#`, '\n'.repeat(4_000_000), `# ${' '.repeat(4_000_000)}x`]) await note(text);
  assert.ok(performance.now() - started < 15_000, `${performance.now() - started} ms`);
});
