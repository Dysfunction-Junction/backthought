// A-70 (D-28): plain search, item dates, the timeline and reading one item. All data is synthetic.
import assert from 'node:assert/strict';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  initializeSchema, MAX_QUERY_WORDS, openSqlDriver, readIndexItem, search, searchIndex, timeline, timelineIndex, updateIndex,
} from '../dist/index.js';
import { plainQuery } from '../dist/query.js';
import { ids, note, syntheticVault, systemEvent, tombstone } from './fixture.mjs';

function fixture(t) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'foundry-read-side-'));
  const vault = syntheticVault(join(temp.path, 'vault'));
  t.after(() => {
    vault.writable();
    temp.remove();
  });
  return { vault, options: { directory: join(temp.path, 'index'), vaultDirectory: vault.directory, credential: vault.credential } };
}

/** An index file with one plain item per text, without a vault. `dates[i]` is the item date. */
function indexOf(t, texts, dates = []) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'foundry-read-side-'));
  const db = openSqlDriver(join(temp.path, 'index.sqlite'), { key: Buffer.alloc(32, 234), create: true });
  t.after(() => {
    db.close();
    temp.remove();
  });
  initializeSchema(db);
  const origin = db.prepare("INSERT INTO event_origin VALUES (?, 'k', 'me', 'c')");
  const item = db.prepare(`INSERT INTO items (item_id, event_seq, source, profile, collection, tier, source_at, imported_at,
    blob_id, key_id) VALUES (?, ?, 's', 'me', 'c', 'public', ?, '2026-01-01T00:00:00.000Z', 'b', 'k')`);
  const chunk = db.prepare('INSERT INTO chunks VALUES (?, ?, 0, ?)');
  db.exec('BEGIN');
  texts.forEach((text, i) => {
    origin.run(i + 1);
    item.run(String(i + 1), i + 1, dates[i] ?? null);
    chunk.run(i + 1, String(i + 1), text);
  });
  db.exec('COMMIT');
  return db;
}

const found = (db, query, options) => search(db, query, { limit: 1000, ...options }).map(hit => hit.event_seq).sort((a, b) => a - b);

test('plain search: punctuation, part words and all words required', t => {
  const at = String.fromCharCode(64);
  const db = indexOf(t, [
    "I don't know", `write to someone${at}example.invalid today`, 'kayak trip', 'the bus is late', 'a button',
    'our house', 'café time', 'the university', 'AND OR NOT NEAR', 'running late',
  ]);
  for (const [query, expected] of [
    ["don't", [1]], [`someone${at}example.invalid`, [2]], [`someone${at}exam`, [2]],
    ['kay', [3]], ['ka', [3]], ['KAY', [3]], ['bus', [4]], ['hou', [6]], ['house', [6]], ['houses', [6]],
    ['cafe', [7]], ['caf', [7]], ['univers', [8]], ['universe', [8]], ['run', [10]], ['running', [10]],
    ['late bus', [4]], ['late trip', []], ['late kay', []], ['lat bus', []],
    ['bus !!', [4]], ['!! bus', [4]], ['bus "', [4]], ['"bus', [4]], ['bus\0', [4]], ['bus*', [4]],
    ['NEAR', [9]], ['AND OR', [9]], ['text:bus', []], ['bus bus', [4]],
    ['', []], ['   ', []], ['!!', []], ['"', []], ['""', []], ['*', []], ['\0', []], ['()', []], ['\ud800', []], ['🎉', []],
  ]) assert.deepEqual(found(db, query), expected, JSON.stringify(query));
  // The temporary tables that read the query are gone.
  assert.deepEqual(db.prepare('SELECT name FROM temp.sqlite_schema').all(), []);
});

test('plain search never reaches the FTS5 parser with an invalid expression', t => {
  const db = indexOf(t, ['amber lamp']);
  const pieces = ['"', "'", '*', '(', ')', ':', '^', '+', '-', '{', '}', ',', '\\', '\0', '\n', ' ', 'AND', 'OR', 'NOT', 'NEAR(',
    'amber', 'text', 'é', '東京', '\ud800', '🎉', '\u200d', '\u0301', '1'];
  let state = 7;
  const next = bound => (state = (state * 48271) % 2147483647) % bound;
  for (let i = 0; i < 500; i++) {
    const query = Array.from({ length: 1 + next(7) }, () => pieces[next(pieces.length)]).join('');
    assert.doesNotThrow(() => search(db, query), JSON.stringify(query));
  }
  const words = Array.from({ length: MAX_QUERY_WORDS }, (_, i) => `w${i}`).join(' ');
  assert.deepEqual(found(db, words), []);
  assert.throws(() => search(db, `${words} more`), { code: 'QUERY_WORDS' });
  assert.throws(() => search(db, 'a,'.repeat(30_000)), { code: 'QUERY_WORDS' });
});

test('the last word matches exactly the stored stems that start with it', t => {
  // Every word is its own item. The oracle is the index vocabulary itself.
  const starts = ['bu', 'ka', 'se', 'happ', 'univer', 'agre', 'st'];
  const middles = ['s', 'y', 'e', 'ss', 't', 'll', 'ie', 'ing', 'at', ''];
  const ends = ['', 's', 'y', 'ed', 'ing', 'al', 'ness', 'ly', 'ion', 'ity', 'k', 'é'];
  const words = [...new Set(starts.flatMap(a => middles.flatMap(b => ends.map(c => a + b + c))))];
  const db = indexOf(t, words);
  db.exec("CREATE VIRTUAL TABLE temp.stems USING fts5vocab(main, chunks_fts, 'instance')");
  const stems = new Map(db.prepare('SELECT doc, term FROM temp.stems').all().map(row => [row.doc, row.term]));
  const probes = new Set(words.flatMap(word => [1, 2, 3, 4, 5, 6].map(n => word.slice(0, n))));
  let missed = 0;
  let total = 0;
  for (const probe of probes) {
    const folded = probe.replaceAll('é', 'e');
    const hits = new Set(found(db, probe));
    const own = new Set(found(db, `"${probe}"`, { fts: true }));
    for (const [doc, stem] of stems) {
      const expected = stem.startsWith(folded) || own.has(doc);
      if (hits.has(doc)) assert.ok(expected, `${probe} must not match ${words[doc - 1]} (${stem})`);
      else if (expected) missed++;
      if (expected) total++;
    }
  }
  assert.equal(missed, 0, `${missed} of ${total} expected matches are missing`);
});

test('the index vocabulary cannot make one prefix grow past 200 lookups', t => {
  // `kay` changes when it is stemmed, so every next character in the index is a candidate.
  const db = indexOf(t, Array.from({ length: 3000 }, (_, i) => `kay${String.fromCodePoint(0x4e00 + i)}`));
  let lookups = 0;
  const counted = Object.create(db, {
    exec: { value: sql => db.exec(sql) },
    prepare: { value: sql => {
      const statement = db.prepare(sql);
      if (!sql.includes('term >= ?')) return statement;
      return { get: (...values) => { lookups++; return statement.get(...values); } };
    } },
  });
  const expression = plainQuery(counted, 'kay');
  assert.ok(lookups > 100 && lookups <= 201, `${lookups} lookups`);
  assert.ok(expression.split(' OR ').length <= 201);
  assert.ok(found(db, 'kay').length >= 199);
});

test('sort newest takes the newest of all matches, not of the best ones; undated items come last', t => {
  // The oldest items score best (short text), so a sort of the best two would give the wrong ones.
  const texts = ['lamp', 'lamp', 'lamp', ...Array.from({ length: 6 }, (_, i) => `lamp ${'filler word '.repeat(10 + i)}`), 'lantern'];
  const dates = ['2001-01-01T00:00:00.000Z', null, null, '2020-01-01T00:00:00.000Z', '2024-05-01T00:00:00.000Z', '2024-05-01T00:00:00.000Z',
    '1950-01-01T00:00:00.000Z', '2023-01-01T00:00:00.000Z', '9999-01-01T00:00:00.000Z', '2030-01-01T00:00:00.000Z'];
  const db = indexOf(t, texts, dates);
  // A second chunk for one item: it appears once, with its better chunk.
  db.exec("INSERT INTO chunks VALUES (100, '5', 1, 'lamp lamp')");
  const order = options => search(db, 'lamp', options).map(hit => hit.event_seq);
  const all = [9, 6, 5, 8, 4, 1, 7, 3, 2];
  for (let limit = 1; limit <= 10; limit++) assert.deepEqual(order({ sort: 'newest', limit }), all.slice(0, limit), `limit ${limit}`);
  assert.equal(search(db, 'lamp', { sort: 'newest', limit: 3 })[2].snippet, 'lamp lamp');
  assert.deepEqual(order({ sort: 'newest', until: '2021-01-01' }), [4, 1, 7]);
  assert.deepEqual(order({ sort: 'best', limit: 3 }), order({ limit: 3 }));
  assert.ok(order({ limit: 4 }).includes(1), 'the default is still the best match');
  assert.deepEqual(Object.keys(search(db, 'lamp', { sort: 'newest' })[0]), Object.keys(search(db, 'lamp')[0]));
});

test('a raw expression works with fts, and a bad one is a QUERY error without the input', t => {
  const db = indexOf(t, ['amber lamp', 'cobalt lamp']);
  assert.deepEqual(found(db, 'amber OR cobalt', { fts: true }), [1, 2]);
  assert.deepEqual(found(db, 'amber OR cobalt'), []);
  for (const query of ["don't", 'secretword:x', '"open', '*', 'amber AND', '(', '!!', '"amber\0"']) {
    assert.throws(() => search(db, query, { fts: true }), error => {
      assert.equal(error.code, 'QUERY', `${query}: ${error.message}`);
      assert.equal(error.cause, undefined);
      assert.ok(!error.stack.includes('secretword') && !error.message.includes(query));
      return true;
    }, query);
  }
});

test('item dates: filters, the timeline order, equal dates, and paging that stays stable', t => {
  const { vault, options } = fixture(t);
  const dates = [
    ['old', '1901-05-01T00:00:00Z'], ['none', undefined], ['same-a', '2024-03-01T10:00:00Z'], ['far', '9999-12-31T23:59:59Z'],
    ['same-b', '2024-03-01T10:00:00Z'], ['broken', 'not a date'], ['day', '2024-03-02'], ['beyond', '+012345-01-01T00:00:00Z'],
    ['same-c', '2024-03-01T10:00:00Z'], ['number', 5],
  ];
  vault.write(writer => {
    for (const [id, source_ts] of dates) note(writer, id, `TEST ONLY lamp ${id}`, { body: source_ts === undefined ? {} : { source_ts } });
  });
  updateIndex(options);
  const dated = ['far', 'day', 'same-c', 'same-b', 'same-a', 'old'];
  const undated = ['number', 'beyond', 'broken', 'none'];
  const names = page => page.items.map(item => item.item_id);
  const first = timelineIndex(options);
  assert.deepEqual(names(first), dated);
  assert.equal(first.next, null);
  assert.equal(first.items[1].source_at, '2024-03-02T00:00:00.000Z');
  assert.equal(first.items[0].head, 'TEST ONLY lamp far');
  assert.deepEqual(names(timelineIndex(options, { undated: true })), [...dated, ...undated]);
  assert.deepEqual(names(timelineIndex(options, { undated: true, from: '1900-01-01' })), dated, 'a date bound leaves out undated items');
  assert.deepEqual(names(timelineIndex(options, { from: '2024-03-01T10:00:00Z', until: '2024-03-02' })), ['same-c', 'same-b', 'same-a']);
  assert.deepEqual(names(timelineIndex(options, { collection: 'other' })), []);

  // Every page size gives the same list, also when the cut falls between equal dates or among undated items.
  for (const limit of [1, 2, 3, 4, 7, 10]) {
    const seen = [];
    let before;
    do {
      const page = timelineIndex(options, { undated: true, limit, before });
      assert.ok(page.items.length > 0);
      seen.push(...names(page));
      before = page.next ?? undefined;
    } while (before);
    assert.deepEqual(seen, [...dated, ...undated], `limit ${limit}`);
  }
  // A newer item that arrives between two pages neither repeats nor drops an item.
  const page = timelineIndex(options, { limit: 3 });
  vault.write(writer => note(writer, 'late', 'TEST ONLY lamp late', { body: { source_ts: '2024-03-01T10:00:00Z' } }));
  updateIndex(options);
  assert.deepEqual(names(timelineIndex(options, { before: page.next })), ['same-b', 'same-a', 'old']);

  const hits = filters => searchIndex(options, 'lamp', filters).map(hit => hit.item_id).sort();
  assert.deepEqual(hits({ from: '2024-03-02' }), ['day', 'far']);
  assert.deepEqual(hits({ until: '1970-01-01' }), ['old']);
  assert.equal(hits({}).length, 11);
  assert.deepEqual(hits({ importedFrom: '2026-01-02' }), []);
  assert.equal(hits({ importedUntil: '2026-01-02' }).length, 11);
  assert.throws(() => timelineIndex(options, { limit: 0 }), /limit/);
});

/** Frames are borrowed: copy each one before the next is read. */
function text(frames) {
  const parts = [];
  for (const frame of frames) parts.push(Buffer.from(frame));
  return Buffer.concat(parts).toString();
}

test('one item is read from the vault; a hidden, redacted or erased item is as unknown as one that never existed', t => {
  const { vault, options } = fixture(t);
  const long = 'TEST ONLY lamp long. '.repeat(20_000);
  const gone = 'TEST ONLY lamp gone';
  vault.write(writer => {
    note(writer, 'long', long, { body: { title: 'A title' } });
    note(writer, 'redacted', gone);
    note(writer, 'hidden', 'TEST ONLY lamp hidden', { collection: 'test-withdrawn' });
    note(writer, 'erased', 'TEST ONLY lamp erased', { collection: 'test-erased', keyId: ids.erase });
  });
  updateIndex(options);
  const read = id => readIndexItem(options, id, (item, frames) => ({ ...item, text: text(frames) }));
  assert.equal(read('long').text, long);
  assert.equal(read('long').title, 'A title');
  for (const id of ['redacted', 'hidden', 'erased']) assert.ok(read(id).text.startsWith('TEST ONLY lamp'), id);
  assert.equal(read('unknown'), undefined);
  // A reader that takes nothing, and frames kept after the read: they are zeroed.
  let kept;
  assert.equal(readIndexItem(options, 'long', (_item, frames) => {
    kept = frames[Symbol.iterator]().next().value;
    assert.notEqual(kept[0], 0);
    return 'partial';
  }), 'partial');
  assert.ok(kept.every(byte => byte === 0));

  vault.write(writer => writer.appendBatch([
    systemEvent('redaction.applied', { target_ref: 'redacted', tombstone: tombstone(vault, gone) }),
    systemEvent('consent.withdrawn', { collection: 'test-withdrawn' }),
    systemEvent('key.destroyed', { collection: 'test-erased', key_id: ids.erase }),
  ]));
  // The index is behind the withdrawal: no reader answers from it.
  for (const call of [() => read('redacted'), () => timelineIndex(options), () => searchIndex(options, 'lamp')]) {
    assert.throws(call, { code: 'PROJECTION' });
  }
  updateIndex(options);
  const check = () => {
    for (const id of ['redacted', 'hidden', 'erased', 'unknown']) assert.equal(read(id), undefined, id);
    assert.deepEqual(timelineIndex(options, { undated: true }).items.map(item => item.item_id), ['long']);
    assert.deepEqual(searchIndex(options, 'lamp').map(hit => hit.item_id), ['long']);
  };
  check();
  vault.destroyCollection();
  updateIndex(options);
  check();
});

test('the timeline reads 20,000 items in one page query without a schema change', t => {
  const count = 20_000;
  const db = indexOf(t, Array.from({ length: count }, () => 'x'),
    Array.from({ length: count }, (_, i) => new Date(((i * 7919) % count) * 6e7).toISOString()));
  const page = timeline(db, { limit: 1000 });
  assert.equal(page.items.length, 1000);
  assert.ok(page.items.every((item, i) => i === 0 || item.source_at <= page.items[i - 1].source_at));
});
