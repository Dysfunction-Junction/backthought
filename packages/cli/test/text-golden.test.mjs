// The indexed text, the shown text, the title and the timeline snippet of every type that existed before the records
// file (A-72). The expected hash was made with the build of 614cd36. If it changes, the text of stored items changed:
// `DERIVER_VERSION` must go up, and every index is built again.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { generateSyntheticIcalendar, generateSyntheticMbox, generateSyntheticVcards } from 'importers/fixtures';
import { chunkPlainText, DERIVER_VERSION, displayText, itemText, itemTitle, loadParsers, timelineText } from '../dist/derive.js';

const EXPECTED = 'd81eb12b79833be23b838d6fd5e9a7148659d396218d45131c25ea0715546870';

/** Split synthetic exports the way the items are stored: one mail, one contact, one calendar file. */
function items() {
  const split = (text, marker) => text.split(marker).filter(Boolean).map(part => marker + part);
  const mbox = generateSyntheticMbox(24, 7, { includeMultipart: true, includeRfc2047: true, includeEscapedFrom: true }).toString('utf8');
  const markup = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDTSTART;VALUE=DATE:20240310\r\nDTEND;VALUE=DATE:20240312\r\nSUMMARY:<b>Trip</b>\r\n'
    + 'DESCRIPTION:<p>One<br>two</p>\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nDTSTART;TZID=Europe/Paris:20240310T090000\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
  return [
    ...split(mbox, 'From 1').map(text => ['message/rfc822', text]),
    ...split(generateSyntheticVcards(12).toString('utf8'), 'BEGIN:VCARD').map(text => ['text/vcard', text]),
    ['text/calendar', generateSyntheticIcalendar(9).toString('utf8')],
    ['text/calendar; charset=utf-8', markup],
    ['text/plain', 'A plain note with <b>markup</b>.\r\nSecond line.'],
    ['image/png', 'not text'], ['constructor', 'x'], [null, 'x'],
  ];
}

test('the text of the older item types has not changed', async () => {
  assert.equal(DERIVER_VERSION, 2);
  const parsers = await loadParsers();
  const seen = items().map(([mime, text]) => {
    const bytes = Buffer.from(text, 'utf8');
    const whole = itemText(parsers, mime, Buffer.from(bytes));
    const cut = itemText(parsers, mime, Buffer.from(bytes.subarray(0, bytes.length >> 1)), true);
    const head = whole === undefined ? null : chunkPlainText(whole)[0] ?? null;
    return [mime, whole ?? null, cut ?? null, displayText(parsers, mime, [Buffer.from(bytes)]), itemTitle(null, mime, head), timelineText(mime, head)];
  });
  assert.ok(seen.length > 40);
  assert.equal(createHash('sha256').update(JSON.stringify(seen)).digest('hex'), EXPECTED);
});
