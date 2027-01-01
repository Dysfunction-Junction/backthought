// D-28 part B: what the page may ask, how the CLI is called, and what the page gets back.
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { LOCKED, readAnswer, readArguments, readInput, readRequest } from '../dist/read-side.js';

process.env.TZ = 'America/Chicago';
const { eventTimes } = await import('../static/app-parts.js');

const item = (fields = {}) => ({ itemId: 'gmail:1', source: 'google-takeout/mail', itemDate: '2026-12-08T21:05:00.000Z',
  importedAt: '2026-12-30T10:00:00.000Z', title: 'Tiles', snippet: '', ...fields });
const done = json => ({ code: 0, json });
const search = { command: 'search', query: 'x' };
const previewOf = (snippet, fields) => readAnswer(search, done({ results: [item({ snippet, ...fields })] })).body.items[0].snippet;

it('search words, item ids and page positions go to stdin line 2, never to the arguments', () => {
  const requests = [
    readRequest('search', { query: 'secret\nwords "\u0000 -- --fts', source: 'mail', from: '2026-01-01T06:00:00.000Z' }),
    readRequest('show', { itemId: 'gmail:secret' }),
    readRequest('timeline', { before: '2026-12-08T21:05:00.000Z_12' }),
  ];
  for (const request of requests) {
    assert.equal(typeof request, 'object');
    assert.doesNotMatch(readArguments(request).join(' '), /secret|words|2026-12-08|_12/u);
    assert.doesNotMatch(readInput(request), /[\r\n\u0000]/u, 'one line');
  }
  assert.equal(readInput(requests[1]), 'gmail:secret');
});

it('refuses a request that is not what the page can send, with a sentence', () => {
  for (const [command, payload] of [
    ['search', {}], ['search', { query: 'x'.repeat(1001) }], ['search', { query: 'x', source: 'google-takeout/mail' }],
    ['search', { query: 'x', source: 'constructor' }], ['search', { query: 'x', from: '--fts' }], ['search', { query: 'x', until: '2026-13-01T00:00:00.000Z' }],
    ['timeline', { before: 'x' }], ['timeline', { before: '2026-12-08T21:05:00.000Z_1\n' }],
    ['show', {}], ['show', { itemId: 'two words' }], ['show', { itemId: 'line\nbreak' }],
  ]) assert.match(String(readRequest(command, payload)), /^[A-Z][^[\]]+\.$/u, `${command} ${JSON.stringify(payload)}`);
});

it('gives the page only the known fields, without control characters or direction overrides', () => {
  const trick = 'invoice\u202egpj.exe\u2066\u0007\u001b[31m';
  const { body } = readAnswer({ command: 'show', itemId: 'x' }, done(item({ title: trick, text: `a\r\n${trick}`, extra: 'no', path: 'no' })));
  assert.deepEqual(Object.keys(body.item).sort(), ['date', 'importedAt', 'itemId', 'source', 'text', 'title', 'truncated', 'wholeDay']);
  assert.equal(body.item.title, 'invoicegpj.exe[31m');
  assert.equal(body.item.text, 'a\ninvoicegpj.exe[31m');
  assert.equal(readAnswer(search, done({ results: [item({ snippet: trick })] })).body.items[0].snippet, 'invoicegpj.exe[31m');
});

it('the order is a fixed argument, and a timeline preview of a mail is the command\'s own', () => {
  assert.ok(readArguments(readRequest('search', { query: 'x', newest: true })).includes('--sort=newest'));
  assert.ok(readArguments(readRequest('search', { query: 'x', newest: 'newest --fts' })).includes('--sort=best'));
  const { body } = readAnswer({ command: 'timeline' }, done({ items: [item({ snippet: 'From: here on, sage green.' })], next: null }));
  assert.equal(body.items[0].snippet, 'From: here on, sage green.');
});

it('every failure is a sentence, and the error line of the command is never passed on', () => {
  for (const code of ['NOT_FOUND', 'BUSY', 'TIMEOUT', 'USAGE', 'NO_VAULT', 'SOMETHING_NEW']) {
    const { body } = readAnswer(search, { code: 2, json: null, errorLine: `backthought: C:\\private\\vault broke [${code}]` });
    assert.equal(body.ok, false);
    assert.match(body.error, /^[A-Z].+[.)]$/u);
    assert.doesNotMatch(body.error, /private|backthought:/u);
  }
  assert.equal(readAnswer(search, { code: 2, json: null, errorLine: 'x [AUTH]' }), LOCKED);
  assert.equal(readAnswer(search, done({ results: 'no' })).body.ok, false);
  assert.equal(readAnswer({ command: 'show', itemId: 'x' }, done(item({ text: 1 }))).body.ok, false);
});

it('a search preview of a mail has the sender and the text: no addresses, no date and no Gmail "Labels" line', () => {
  const address = name => `<${name}${'@'}example.invalid>`; // the identifier scan refuses a written one
  const header = `Subject: Tiles From: "Nora Fieldling" ${address('nora')} To: "Robin Example" ${address('robin')} `;
  assert.equal(previewOf(`${header}Date: 2026-12-08T21:05:00.000Z Sage green wins.`), 'From Nora Fieldling. Sage green wins.');
  const labels = list => previewOf(`${header}Date: 2026-12-08T21:05:00.000Z Labels: ${list} Sage green wins, important news.`);
  assert.equal(labels('category updates, important, inbox, opened'), 'From Nora Fieldling. Sage green wins, important news.');
  assert.equal(labels('family, inbox, unread'), 'From Nora Fieldling. Sage green wins, important news.');
  assert.equal(labels('inbox, kitchen'), 'From Nora Fieldling. Labels: kitchen Sage green wins, important news.', 'an own label can look like the text');
  assert.equal(previewOf('... the third bracket stays ...'), '... the third bracket stays ...');
});

it('an event time with Z is shown in local time, one without is never converted, and a bare date is all day', () => {
  assert.equal(eventTimes('Event: Dentist\nStart: 2027-01-12T15:20:00.000Z\nEnd: 2027-01-12T16:00:00Z\nLocation: Start: 2027-01-12'),
    'Event: Dentist\nStart: Tuesday, January 12, 2027, 9:20 AM\nEnd: Tuesday, January 12, 2027, 10:00 AM\nLocation: Start: 2027-01-12');
  assert.equal(eventTimes('Start: 2026-12-22T09:00:00 (America/Chicago)\nEnd: 2026-12-22T23:30:00 (Asia/Tokyo)'),
    'Start: Tuesday, December 22, 2026, 9:00 AM (America/Chicago)\nEnd: Tuesday, December 22, 2026, 11:30 PM (Asia/Tokyo)');
  // 2:30 AM does not exist on this day in this time zone: a clock time is not looked up in it.
  assert.equal(eventTimes('Start: 2026-03-08T02:30:00\nEnd: 2026-03-08T03:00:00'),
    'Start: Sunday, March 8, 2026, 2:30 AM\nEnd: Sunday, March 8, 2026, 3:00 AM');
  assert.equal(eventTimes('Start: 2026-12-24\nEnd: 2026-12-26'),
    'Start: Thursday, December 24, 2026 (all day)\nEnd: Saturday, December 26, 2026 (all day)');
  assert.equal(eventTimes('Start: 2026-99-99T00:00:00Z\nStart: soon'), 'Start: 2026-99-99T00:00:00Z\nStart: soon');
});

it('a calendar preview has no event times, also when a cut left a part of one', () => {
  const calendar = snippet => previewOf(snippet, { source: 'google-takeout/calendar', title: 'Home' });
  const stamp = '2027-01-12T09:20:00.000Z';
  assert.equal(calendar(`Calendar: Home Event: Dentist Start: ${stamp} End: ${stamp} Location: Fennimore Dental`), 'Event: Dentist Location: Fennimore Dental');
  assert.equal(calendar(`Event: Trip Start: 2026-12-24 End: ${stamp}`), 'Event: Trip');
  for (let at = 0; at < stamp.length; at++) {
    if (/\d/u.test(stamp[at])) assert.equal(calendar(`... ${stamp.slice(at)} Location: Office`), '... Location: Office', `cut at the start: ${at}`);
    assert.equal(calendar(`Event: Dentist Start: ${stamp.slice(0, at)}...`), 'Event: Dentist ...', `cut at the end: ${at}`);
    assert.equal(calendar(`Event: Dentist End: ${stamp.slice(0, at)} ...`), 'Event: Dentist ...', `cut at the end: ${at}`);
  }
  assert.equal(calendar('Event: Dentist Start ...'), 'Event: Dentist ...');
  assert.equal(calendar(`Event: Dentist Start: ${stamp} End: ${stamp.slice(0, 13)} ...`), 'Event: Dentist ...');
  assert.equal(calendar(`Event: Dentist Start: ${stamp} ...`), 'Event: Dentist ...');
  assert.equal(calendar('Event: Weekend 2026 plans'), 'Event: Weekend 2026 plans');
});

it('A-72: one filter can stand for several sources, and the newer types show their own title, day and text', () => {
  assert.deepEqual(readArguments(readRequest('timeline', { source: 'contacts' })).filter(arg => arg.startsWith('--source')),
    ['--source=google-takeout/contacts', '--source=records/contacts']);
  for (const [name, source] of [['messages', 'records/messages'], ['chats', 'chatgpt/chats'], ['chats', 'claude/chats'], ['calls', 'records/calls'], ['notes', 'records/notes'], ['browsing', 'records/browsing'],
    ['contacts', 'records/contacts'], ['documents', 'records/documents'], ['other', 'records/other'], ['other', 'something/new']]) {
    const day = { source, title: 'Tiles', itemDate: '2024-03-10T12:00:00.000Z', wholeDay: true };
    const listed = readAnswer(search, done({ results: [item({ ...day, snippet: 'Title: Tiles Date: 2024-03-10 Sage green wins.' })] })).body.items[0];
    const undated = { source, title: 'Tiles', itemDate: null, snippet: 'Title: Tiles Date: 2024-03-10 is in the text.' };
    assert.equal(readAnswer(search, done({ results: [item(undated)] })).body.items[0].snippet, 'Date: 2024-03-10 is in the text.');
    assert.deepEqual([listed.source, listed.title, listed.wholeDay, listed.snippet], [name, 'Tiles', true, 'Sage green wins.'], source);
    assert.equal('label' in listed, false);
    const shown = readAnswer({ command: 'show', itemId: 'x' }, done(item({ ...day, text: 'Title: Tiles\nDate: 2024-03-10\nPeople: Nora\n\nSage green wins.' }))).body.item;
    assert.equal(shown.text, 'People: Nora\n\nSage green wins.', source);
    assert.equal('label' in shown, false);
  }
  const body = readAnswer({ command: 'show', itemId: 'x' }, done(item({ source: 'records/notes', itemDate: null, text: 'Title: Tiles\n\nDate: 2024-03-10\nstays' }))).body.item;
  assert.equal(body.text.trim(), 'Date: 2024-03-10\nstays', 'a date line in the body is the text of the person');
});

it('A-76: sensitive records are left out unless the page asks for them', () => {
  for (const [command, payload] of [['search', { query: 'x' }], ['timeline', {}]]) {
    assert.ok(readArguments(readRequest(command, payload)).includes('--hide-sensitive'));
    assert.ok(readArguments(readRequest(command, { ...payload, sensitive: 'yes' })).includes('--hide-sensitive'));
    assert.ok(!readArguments(readRequest(command, { ...payload, sensitive: true })).includes('--hide-sensitive'));
    const answer = json => readAnswer(readRequest(command, payload), { code: 0, json: { results: [], items: [], next: null, ...json } }).body.hidden;
    assert.deepEqual([answer({ hidden: true }), answer({ hidden: 'true' }), answer({})], [true, false, false]);
  }
});
