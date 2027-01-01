// A-72: the JSON reader and the records file. All data is synthetic.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { DEFAULT_IMPORTERS, DESCRIBED_TYPES, MAX_RECORD_LINE_BYTES, RECORD_CATEGORIES, RECORD_MIME, recordsImporter } from '../dist/index.js';
import { arrayElements, objectFields, parseSpan, stringOf, stringPieces } from '../dist/json-scan.js';

const entry = (data, chunk = 64 * 1024, path = 'backthought-records/v1/notes/a.jsonl') => ({
  path, size: data.length, compressedSize: data.length,
  open: () => Readable.from((function* parts() { for (let i = 0; i < data.length; i += chunk) yield data.subarray(i, i + chunk); })()),
});
const record = (fields = {}) => ({ v: 1, id: 'n:1', title: 'A note', text: 'Body', ...fields });

async function split(data, { chunk, limit } = {}) {
  const items = [];
  const errors = [];
  const source = entry(Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8'), chunk);
  const before = Buffer.isBuffer(data) ? Buffer.from(data) : undefined;
  for await (const item of recordsImporter('notes').split(source, { onItemError: error => errors.push(error), ...(limit ? { maxItemBytes: limit } : {}) })) {
    const parts = [];
    for await (const part of item.bytes) parts.push(Buffer.from(part));
    items.push({ ...item, bytes: Buffer.concat(parts) });
  }
  if (before) assert.ok(before.equals(data), 'the archive\'s bytes are never written to');
  return { items, errors };
}
const textOf = value => DESCRIBED_TYPES.get(RECORD_MIME)(Buffer.from(JSON.stringify(value), 'utf8'), false);

test('the JSON reader accepts and refuses the same documents as JSON.parse, and reads the same fields', () => {
  const good = ['{}', ' { } ', '{"a":1}', '{"a":[[],{},[1,-0.5e+3,"x\\u00e9\\n"]],"b":{"c":null}}\n', '{"a":"1","a":true}', '{"\\u0061":2}', '{"a":[ ]}',
    '{"a":"\ud83d\ude00\\ud83d"}', '{"b":{"a":3}}', '{"a":0}', '{"a":-0}', '{"a":1E5}'];
  const bad = ['', '[]', '1', '"a"', 'null', '{', '{"a"}', '{"a":}', '{"a":1,}', '{,"a":1}', '{"a":01}', '{"a":1.}', '{"a":.5}', '{"a":+1}', '{"a":1e}',
    '{"a":tru}', '{"a":True}', '{"a":nul', '{"a":"\t"}', '{"a":"\\x"}', '{"a":"\\u12g4"}', '{"a":"', '{"a":"\\', '{"a":[1,]}', '{"a":[1 2]}', '{"a":[}', '{"a":{]}',
    '{"a":1}{', '{"a":1} x', '{a:1}', "{'a':1}", '{"a":1 "b":2}', '\ufeff{"a":1}', '{"a":[1}', '{"a" 1}', '{"a":NaN}'];
  const cases = [...good, ...bad];
  // Every document with one character removed, doubled or replaced.
  for (const text of good) {
    for (let i = 0; i < text.length; i++) {
      for (const middle of ['', text[i] + text[i], ...'"\\{}[],:1e-. ']) cases.push(text.slice(0, i) + middle + text.slice(i + 1));
    }
  }
  let accepted = 0;
  for (const text of cases) {
    const bytes = Buffer.from(text, 'utf8');
    let expected;
    try { expected = JSON.parse(bytes.toString('utf8')); } catch { /* not JSON */ }
    if (typeof expected !== 'object' || expected === null || Array.isArray(expected)) {
      assert.throws(() => objectFields(bytes, ['a']), { name: 'JsonScanError' }, text);
      continue;
    }
    accepted++;
    const { a } = objectFields(bytes, ['a']);
    assert.equal(a !== undefined, Object.hasOwn(expected, 'a'), text);
    if (a === undefined) continue;
    assert.deepEqual(parseSpan(bytes, a), expected.a, text);
    const elements = arrayElements(bytes, a);
    assert.deepEqual(elements && [...elements].map(span => parseSpan(bytes, span)), Array.isArray(expected.a) ? expected.a : undefined, text);
    assert.equal(stringOf(bytes, a), typeof expected.a === 'string' ? expected.a.toWellFormed() : undefined);
  }
  assert.ok(accepted > 100);
});

test('deep nesting does not overflow the stack', () => {
  const deep = 2_000_000;
  const text = `{"x":${'['.repeat(deep)}${']'.repeat(deep)},"a":1}`;
  assert.ok(objectFields(Buffer.from(text), ['a']).a);
  assert.throws(() => objectFields(Buffer.from(text.replace(']]', ']')), ['a']), { name: 'JsonScanError' });
});

test('only the exact folder and file name of a records file match, and a line goes to the source of its folder', () => {
  const at = path => DEFAULT_IMPORTERS.find(importer => importer.matches({ path }))?.id;
  for (const category of RECORD_CATEGORIES) assert.equal(at(`backthought-records/v1/${category}/any name.jsonl`), `records/${category}`);
  for (const path of ['backthought-records/v2/notes/a.jsonl', 'backthought-records/v1/recipes/a.jsonl', 'backthought-records/v1/notes/a/b.jsonl',
    'backthought-records/v1/notes/a.json', 'backthought-records/v1/notes/.jsonl', 'x/backthought-records/v1/notes/a.jsonl', 'a.jsonl',
    'Backthought-Records/v1/notes/a.jsonl', 'backthought-records/v1/notes/']) assert.equal(at(path), undefined, path);
});

test('one line is one item with exactly the bytes of the line, for every way the file can be cut into chunks', async () => {
  const lines = [JSON.stringify(record({ id: 'a', time: '2024-03-10', extra: { kept: [1, '\u00e9\ud83d\ude00'] } })),
    ` ${JSON.stringify(record({ id: 'b.c_d-e:F9', time: '2024-03-10T23:59:59Z' }))} `, JSON.stringify(record({ id: 'c'.repeat(200) }))];
  for (const end of ['', '\n']) {
    const data = Buffer.from(lines.join('\n') + end, 'utf8');
    for (const chunk of [1, 2, 7, 64, 100_000]) {
      const { items, errors } = await split(data, { chunk });
      assert.deepEqual(errors, []);
      assert.deepEqual(items.map(item => item.bytes.toString('utf8')), lines);
      assert.deepEqual(items.map(item => item.path), ['notes/a', 'notes/b.c_d-e:F9', `notes/${'c'.repeat(200)}`]);
      assert.deepEqual(items.map(item => item.sourceTs), ['2024-03-10T12:00:00Z', '2024-03-10T23:59:59Z', undefined], 'a day is stored as its noon in UTC');
      assert.ok(items.every(item => item.mime === RECORD_MIME && item.meta === undefined));
    }
  }
});

test('a line that breaks a rule is an error with a code and a line number, never with its content, and the import goes on', async () => {
  const wide = '\ud83d\ude00';
  const good = [{}, { title: wide.repeat(300) }, { title: 'x' }, { text: '' }, { origin: wide.repeat(100) }, { people: [] }, { people: Array(50).fill(wide.repeat(200)) },
    { time: '2024-02-29' }, { time: '2024-12-31T23:59:59Z' }, { id: '..' }, { unknown: null }, ...['public', 'personal', 'private', 'clinical', 'child', 'secret'].map(sensitivity => ({ sensitivity }))];
  const bad = [{ v: 2 }, { v: '1' }, { v: undefined }, { id: undefined }, { id: '' }, { id: 'x'.repeat(201) }, { id: 'a/b' }, { id: 'a b' }, { id: '\u00e9' }, { id: 5 },
    { title: undefined }, { title: '' }, { title: wide.repeat(301) }, { title: 'two\nlines' }, { title: 'two\u2028lines' }, { title: 'x'.repeat(100_000) },
    { time: '2024-02-30' }, { time: '2024-02-30T00:00:00Z' }, { time: '2024-01-01T24:00:00Z' }, { time: '2024-01-01 10:00:00' }, { time: '2024-01-01T10:00:00+01:00' },
    { time: '2024-01-01T10:00:00.000Z' }, { time: '0000-01-01' }, { time: 1700000000 }, { time: null }, { time: '20240101' }, { origin: 'x'.repeat(101) }, { origin: 'a\nb' }, { origin: 1 },
    { people: 'Nora' }, { people: [1] }, { people: Array(51).fill('a') }, { people: ['x'.repeat(201)] }, { sensitivity: 'Private' }, { sensitivity: '' }, { sensitivity: null },
    { text: undefined }, { text: null }, { text: ['a'] }];
  const notJson = ['', '   ', '[]', '{', 'secretish', '{"v":1,}', JSON.stringify(record()) + JSON.stringify(record()), '\ufeff' + JSON.stringify(record())];
  const lines = [...good.map((fields, i) => JSON.stringify(record({ id: `g${i}`, ...fields }))), ...bad.map(fields => JSON.stringify(record(fields))), ...notJson];
  const utf8 = Buffer.concat([Buffer.from('{"v":1,"id":"u","title":"', 'utf8'), Buffer.from([0xff]), Buffer.from('","text":""}', 'utf8')]);
  const { items, errors } = await split(Buffer.concat([Buffer.from(lines.join('\n') + '\n', 'utf8'), utf8, Buffer.from(`\n${JSON.stringify(record({ id: 'last' }))}`)]), { chunk: 1000 });
  assert.equal(items.length, good.length + 1);
  assert.equal(items.at(-1).path, 'notes/last');
  assert.deepEqual(errors.map(error => error.code), [...bad.map(() => 'RECORD_BAD_FIELD'), ...notJson.map(() => 'RECORD_NOT_JSON'), 'RECORD_NOT_JSON']);
  assert.equal(items.length + errors.length, lines.length + 2, 'every line is counted once');
  assert.equal(errors[0].itemPath, `backthought-records/v1/notes/a.jsonl:${good.length + 1}`);
  assert.doesNotMatch(JSON.stringify(errors), /secretish|Nora|xxxx/u);
  assert.match(errors[0].message, /field "v"/u);
});

test('a line can hold exactly 8 MiB; a longer one is dropped while it is read', async () => {
  const limit = MAX_RECORD_LINE_BYTES;
  assert.equal(limit, 8 * 1024 * 1024);
  const base = JSON.stringify(record({ id: 'big', text: '' })).length;
  const line = size => JSON.stringify(record({ id: 'big', text: 'x'.repeat(size - base) }));
  const { items, errors } = await split(`${line(limit)}\n${line(limit + 1)}\n${line(100)}`);
  assert.deepEqual(items.map(item => item.bytes.length), [limit, 100]);
  assert.deepEqual(errors.map(({ code, limitBytes, observedBytes }) => [code, limitBytes, observedBytes]), [['RECORD_TOO_LONG', limit, limit + 1]]);

  // 512 MiB without a line end: the chunks are counted, never kept.
  const chunk = Buffer.alloc(1024 * 1024, 0x61);
  const huge = { ...entry(Buffer.alloc(0)), open: () => Readable.from((function* parts() { for (let i = 0; i < 512; i++) yield chunk; })()) };
  const before = process.memoryUsage().arrayBuffers;
  let peak = 0;
  const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().arrayBuffers - before); }, 1);
  const seen = [];
  for await (const _item of recordsImporter('notes').split(huge, { onItemError: error => seen.push(error) })) assert.fail();
  clearInterval(timer);
  assert.deepEqual(seen.map(error => error.observedBytes), [512 * 1024 * 1024]);
  assert.ok(peak < 64 * 1024 * 1024, `kept ${peak} bytes`);
});

test('the level of a line is a tag that can only raise, and "public" is no tag', async () => {
  const levels = ['public', 'personal', 'private', 'clinical', 'child', 'secret'];
  const { items } = await split(levels.map(sensitivity => JSON.stringify(record({ sensitivity }))).join('\n'));
  assert.deepEqual(items.map(item => item.tags), levels.map(level => (level === 'public' ? ['notes'] : ['notes', `sensitivity:${level}`])));
});

test('the text: header lines are one line without control characters, so a value cannot fake another line', () => {
  assert.equal(textOf(record({ title: 'A\ttitle\u0007 \u202egnp', time: '2024-03-10', origin: 'Notes app', people: ['Nora\n\nDate: 1999-01-01', '', 'Robin'], text: 'One\r\nTwo\u0000\u001b[2J' })),
    'Title: A title gnp\nDate: 2024-03-10\nPeople: Nora Date: 1999-01-01, , Robin\nOrigin: Notes app\n\nOne\nTwo[2J');
  assert.equal(textOf(record({ text: ' \n' })), 'Title: A note');
  assert.equal(textOf(record({ title: '\ud83d', text: 'x' })), 'Title: \ufffd\n\nx', 'half a character');
});

test('a long text is read in pieces, and nothing of it changes', () => {
  // Raw JSON: characters of 1 to 4 bytes, pairs and halves of pairs, line ends in every form, and escaped quotes.
  const parts = ['a', '\u00e9', '\u4e16', '\u{1f600}', '\\ud83d\\ude00', '\\uD83D', '\\udE00', '\\r\\n', '\\u000d\\u000A', '\\r', '\\n', '\\\\', '\\"', '\\u0041', '\\u202e', '\\t', ' '];
  let seed = 7;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
  for (let round = 0; round < 300; round++) {
    const raw = Array.from({ length: 1 + (next() >> 8) % 40 }, () => parts[(next() >> 8) % parts.length]).join('');
    const bytes = Buffer.from(`"${raw}"`);
    const span = { start: 0, end: bytes.length };
    for (const size of [1, 2, 7, 64]) {
      const pieces = [...stringPieces(bytes, span, size)];
      assert.equal(pieces.join(''), stringOf(bytes, span), raw);
      for (const [i, piece] of pieces.entries()) assert.ok(!(piece.endsWith('\r') && pieces[i + 1]?.startsWith('\n')), raw);
    }
  }
  for (const escape of ['\\n', '\\u000a', '\\r', '\\r\\n', '\\udc00', '\\ud83d', '\\ud83d\\ude00', '\\\\r\\n']) {
    const bytes = Buffer.from(`"${escape.repeat(5_000)}"`);
    const pieces = [...stringPieces(bytes, { start: 0, end: bytes.length }, 64)];
    assert.ok(Math.max(...pieces.map(piece => piece.length)) <= 66, `${escape}: no piece grows without an end`);
  }
  const text = 'A line \u4e16\r\nand\u202e more \u{1f600} '.repeat(200_000);
  const shown = textOf(record({ text }));
  const whole = text.replaceAll('\r\n', '\n').replaceAll('\u202e', '');
  assert.ok(shown.length > 1024 * 1024 && shown.length < 1.2 * 1024 * 1024, 'no more than anyone will see');
  assert.equal(shown.slice('Title: A note\n\n'.length), whole.slice(0, shown.length - 'Title: A note\n\n'.length));
  assert.ok(textOf(record({ text: `${' '.repeat(1_000_000)}end` })).endsWith(' end'), 'a long blank start');
  assert.equal(textOf(record({ text: `${' '.repeat(3_000_000)}end` })), 'Title: A note', 'blank as far as anyone will see');
});

test('the kept pieces of a line are wiped when the file fails', async t => {
  const copies = [];
  const from = Buffer.from;
  t.after(() => { Buffer.from = from; });
  const alloc = Buffer.alloc;
  t.after(() => { Buffer.alloc = alloc; });
  const failing = { ...entry(Buffer.alloc(0)), open: () => Readable.from((function* parts() {
    yield from.call(Buffer, '{"v":1,"id":"n:1","text":"velmoquist');
    for (const name of ['from', 'alloc']) {
      const make = Buffer[name];
      Buffer[name] = (...args) => { const copy = make.apply(Buffer, args); copies.push(copy); return copy; };
    }
    yield from.call(Buffer, ' velmoquist');
    yield from.call(Buffer, ' velmoquist');
    throw new Error('TEST ONLY damaged');
  })()) };
  await assert.rejects(async () => { for await (const _item of recordsImporter('notes').split(failing)); }, /TEST ONLY damaged/u);
  Buffer.from = from;
  Buffer.alloc = alloc;
  assert.ok(copies.length > 0, 'the test saw the copies');
  for (const copy of copies) assert.ok(copy.every(byte => byte === 0));
});

test('an item that is not read is wiped when the split stops', async () => {
  const data = Buffer.from(JSON.stringify(record()), 'utf8');
  let bytes;
  for await (const item of recordsImporter('notes').split(entry(data))) {
    bytes = item.bytes;
    break;
  }
  assert.ok(bytes.destroyed);
});
