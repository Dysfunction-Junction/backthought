// A-73: the source table. Every row is complete, and only sources with exact paths are used without a choice.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACCOUNT_FILES, DEFAULT_IMPORTERS, IMPORT_SOURCES, importersFor } from '../dist/index.js';

test('every source has a name for the command line, a label, steps in words, its files and importers', () => {
  assert.equal(new Set(IMPORT_SOURCES.map(source => source.id)).size, IMPORT_SOURCES.length);
  for (const source of IMPORT_SOURCES) {
    assert.match(source.id, /^[a-z][a-z0-9-]{0,63}$/u);
    for (const text of [source.label, source.files, ...source.steps]) {
      assert.ok(text.length > 0 && text.length < 300);
      assert.doesNotMatch(text, /[\u0000-\u001f<>`]|https?:/u, 'plain words, which a page shows as they are');
    }
    assert.doesNotMatch(source.files, /\.$/u, 'the pages add the full stop');
    assert.ok(source.steps.length >= 2 && source.importers.length > 0);
    assert.equal(importersFor(source.id), source.importers);
  }
});

test('an unknown source has no importers, and the default is every automatic source and the files of an account', () => {
  for (const id of ['', 'nonsense', 'toString', '__proto__']) assert.equal(importersFor(id), undefined);
  assert.deepEqual(DEFAULT_IMPORTERS, [...IMPORT_SOURCES.filter(source => source.automatic).flatMap(source => source.importers), ...ACCOUNT_FILES.importers]);
  const ids = [...IMPORT_SOURCES, ACCOUNT_FILES].flatMap(source => source.importers.map(importer => importer.id));
  assert.equal(new Set(ids).size, ids.length, 'no importer stands in two sources');
});
