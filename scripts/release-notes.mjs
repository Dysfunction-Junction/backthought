// The part of the release text that changes with each version: `docs/releases/<version>.md`. A release without this file,
// or with one of its two sections missing or empty, stops here, before anything is built. Before v0.3.0 the limits stood
// in the workflow, and the page of a new version listed the limits of an old one.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SECTIONS = ['## What is new', '## Known limits in this version'];

/** `text` in its two sections. Throws a sentence that says what is wrong. */
export function readNotes(text, name) {
  const notes = text.replaceAll('\r\n', '\n').trim();
  const headings = notes.split('\n').filter(line => /^##? /u.test(line));
  assert.deepEqual(headings, SECTIONS, `${name} must have the sections "${SECTIONS.join('" and "')}", in this order`);
  assert.ok(notes.startsWith(SECTIONS[0]), `${name} must start with "${SECTIONS[0]}"`);
  const [news, limits] = notes.slice(SECTIONS[0].length).split(SECTIONS[1]);
  assert.ok(news.trim() && limits.trim(), `a section of ${name} is empty`);
  return { news: `${SECTIONS[0]}\n\n${news.trim()}\n`, limits: `${SECTIONS[1]}\n\n${limits.trim()}\n` };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [section = 'check', version = JSON.parse(readFileSync(join(ROOT, 'packages', 'cli', 'package.json'), 'utf8')).version] = process.argv.slice(2);
  assert.match(version, /^[0-9A-Za-z.-]+$/u);
  const name = `docs/releases/${version}.md`;
  const notes = readNotes(readFileSync(join(ROOT, name), 'utf8'), name);
  assert.ok(section === 'check' || Object.hasOwn(notes, section), 'use: release-notes.mjs [check|news|limits] [version]');
  process.stdout.write(section === 'check' ? `${name} is complete.\n` : notes[section]);
}
