// TEST ONLY: V-7 memory gate (OS exit-time peak RSS for every `foundry` command, passphrase & recovery key, 95% ceiling rule).
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { Buffer } from 'node:buffer';
import { syntheticEmail, writeMultiPartTakeoutFolder, writeZipArchive } from 'importers/fixtures';
import { cleanupDir, measureCliPeakRss } from './peak-rss.mjs';

assert.equal(process.versions.node, '24.22.3', `Expected pinned Node 24.22.3, got ${process.versions.node}`);

const HEADROOM_FACTOR = 0.95;
const negArg = process.argv.find(a => a.startsWith('--negative-control-ceiling-mib='));
const NEG_CEILING = negArg ? Number(negArg.split('=')[1]) : undefined;
if (negArg !== undefined) {
  assert.ok(Number.isFinite(NEG_CEILING) && NEG_CEILING > 0 && NEG_CEILING < 128,
    `--negative-control-ceiling-mib must be a finite number in (0, 128), got ${negArg}`);
}
const SMOKE = process.argv.includes('--smoke');

const PASSPHRASE = 'TEST ONLY memory gate passphrase';
const NEW_PASSPHRASE = 'TEST ONLY memory gate replacement passphrase';

// Architecture section 9 + A-39:
// init, reset-passphrase and every passphrase-KDF command (including passphrase search): 256 MiB;
// import / index rebuild: 256 MiB; search (recovery key): 192 MiB; vault verify: 128 MiB.
const CEILINGS_MIB = {
  'init:passphrase': 256,
  'import:passphrase': 256,
  'import:recovery': 256,
  'search:passphrase': 256,
  'search:recovery': 192,
  // A-70: timeline reads the index as search does. show parses an item (up to its first 8 MiB, or 4 of a calendar) as import and index
  // rebuild do, so it has their ceiling.
  'timeline:recovery': 192,
  'show:recovery': 256,
  'show:passphrase': 256,
  'index-rebuild:passphrase': 256,
  'index-rebuild:recovery': 256,
  'vault-verify:none': 128,
  'vault-reset-passphrase:recovery+passphrase': 256,
  // P-2a (A-48): an erasure ends with a full index rebuild, so it has the rebuild's ceiling.
  'profile-erase:recovery': 256,
  // P-2b (A-49): a redaction ends with a full index rebuild, so it has the rebuild's ceiling too.
  'redact:recovery': 256,
  // R31-7: a 256-target batch whose targets all have identical bytes (one tombstone, counted once).
  'redact-shared-256:recovery': 256,
};

function checkMeasurement(command, credential, measured) {
  const key = `${command}:${credential}`;
  const baseCeilingMiB = CEILINGS_MIB[key];
  assert.ok(Number.isFinite(baseCeilingMiB) && baseCeilingMiB > 0, `unknown ceiling for ${key}`);
  const ceilingMiB = NEG_CEILING !== undefined ? Math.min(baseCeilingMiB, NEG_CEILING) : baseCeilingMiB;
  const limit95KiB = Math.floor(ceilingMiB * 1024 * HEADROOM_FACTOR);
  const peakMiB = Number((measured.externalPeakKiB / 1024).toFixed(2));
  const headroom95MiB = Number((ceilingMiB * HEADROOM_FACTOR).toFixed(2));
  const overBudget = measured.externalPeakKiB > limit95KiB;
  const record = {
    gate: 'cli-memory',
    os: process.platform,
    command,
    credential,
    externalPeakKiB: measured.externalPeakKiB,
    peakMiB,
    ceilingMiB,
    headroom95MiB,
    wallMs: measured.wallMs,
    overBudget,
  };
  console.log(JSON.stringify(record));
  return record;
}

const root = mkdtempSync(join(tmpdir(), 'foundry-v7-memory-gate-'));
try {
  const archiveDir = join(root, 'takeout');
  await writeMultiPartTakeoutFolder(archiveDir, {
    contactsCount: SMOKE ? 5 : 40,
    calendarEvents: SMOKE ? 4 : 30,
    mailMessages: SMOKE ? 6 : 60,
  });

  const homePass = join(root, 'home-pass');
  const homeRec = join(root, 'home-rec');

  // 1. init (passphrase)
  const initRes = measureCliPeakRss(['init', '--vault', homePass, '--passphrase-stdin'], { stdin: PASSPHRASE + '\n' });
  assert.equal(initRes.status, 0, `init failed: ${initRes.stderr}`);
  const recoveryMatch = /^\s{4}(\S+)$/mu.exec(initRes.stdout);
  assert.ok(recoveryMatch, 'init did not print recovery key');
  const recoveryKey = recoveryMatch[1];

  // Clone the freshly initialized vault so both passphrase and recovery import paths start identically.
  cpSync(homePass, homeRec, { recursive: true });

  const results = [];
  results.push(checkMeasurement('init', 'passphrase', initRes));

  // 2. import (passphrase, then recovery)
  const impPass = measureCliPeakRss(['import', archiveDir, '--vault', homePass, '--passphrase-stdin', '--json'], {
    stdin: PASSPHRASE + '\n',
  });
  assert.equal(impPass.status, 0, `import (passphrase) failed: ${impPass.stderr}`);
  assert.ok(JSON.parse(impPass.stdout).itemsAdded > 0);
  results.push(checkMeasurement('import', 'passphrase', impPass));

  const impRec = measureCliPeakRss(['import', archiveDir, '--vault', homeRec, '--recovery-key-stdin', '--json'], {
    stdin: recoveryKey + '\n',
  });
  assert.equal(impRec.status, 0, `import (recovery) failed: ${impRec.stderr}`);
  assert.ok(JSON.parse(impRec.stdout).itemsAdded > 0);
  results.push(checkMeasurement('import', 'recovery', impRec));

  // 3. search (passphrase, then recovery)
  const searchPass = measureCliPeakRss(['search', 'Synthetic', '--vault', homePass, '--passphrase-stdin', '--json'], {
    stdin: PASSPHRASE + '\n',
  });
  assert.equal(searchPass.status, 0, `search (passphrase) failed: ${searchPass.stderr}`);
  assert.ok(JSON.parse(searchPass.stdout).results.length > 0);
  results.push(checkMeasurement('search', 'passphrase', searchPass));

  const searchRec = measureCliPeakRss(['search', 'Synthetic', '--vault', homeRec, '--recovery-key-stdin', '--json'], {
    stdin: recoveryKey + '\n',
  });
  assert.equal(searchRec.status, 0, `search (recovery) failed: ${searchRec.stderr}`);
  assert.ok(JSON.parse(searchRec.stdout).results.length > 0);
  results.push(checkMeasurement('search', 'recovery', searchRec));

  // 3b. timeline and show (A-70). The shown mail is larger than the 8 MiB that is
  // parsed, and its text is larger than the 1 MiB that is shown.
  // Its own home: the later steps measure the same vault as before.
  const homeLarge = join(root, 'home-large');
  cpSync(homeRec, homeLarge, { recursive: true });
  // A dense calendar with markup in every event is the most expensive type to parse and clean. It is just over the 4 MiB
  // that show parses. (Not larger: import parses a whole calendar and can run out of memory on a dense 8 MB one.)
  const event = 'BEGIN:VEVENT\r\nUID:1\r\nDTSTART:20240310T100000Z\r\nSUMMARY:<b>s</b>\r\nDESCRIPTION:<p>a<br>b</p>\r\nEND:VEVENT\r\n';
  const denseCalendar = `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nX-WR-CALNAME:TEST ONLY dense\r\n${event.repeat(Math.floor(4_500_000 / event.length))}END:VCALENDAR\r\n`;
  const largeArchive = join(root, 'large.zip');
  const largeMail = `From 7000@xxx Tue Apr 11 14:30:00 +0000 2023\r\nSubject: TEST ONLY drelvanor\r\n\r\n${'Synthetic text line.\r\n'.repeat(700_000)}`;
  await writeZipArchive(largeArchive, [{ path: 'Takeout/Mail/Large.mbox', data: Buffer.from(largeMail, 'utf8'), compression: 'store' },
    { path: 'Takeout/Calendar/dense.ics', data: Buffer.from(denseCalendar, 'utf8'), compression: 'store' }]);
  const largeImport = measureCliPeakRss(['import', largeArchive, '--vault', homeLarge, '--recovery-key-stdin', '--json'], { stdin: recoveryKey + '\n' });
  assert.equal(largeImport.status, 0, `large import failed: ${largeImport.stderr}`);
  const timelineRec = measureCliPeakRss(['timeline', '--undated', '--limit', '1000', '--vault', homeLarge, '--recovery-key-stdin', '--json'], {
    stdin: recoveryKey + '\n',
  });
  assert.equal(timelineRec.status, 0, `timeline failed: ${timelineRec.stderr}`);
  const largeItem = JSON.parse(timelineRec.stdout).items.find(item => item.title === 'TEST ONLY drelvanor');
  assert.ok(largeItem, 'the large mail is on the timeline');
  results.push(checkMeasurement('timeline', 'recovery', timelineRec));
  const showRec = measureCliPeakRss(['show', largeItem.itemId, '--vault', homeLarge, '--recovery-key-stdin', '--json'], { stdin: recoveryKey + '\n' });
  assert.equal(showRec.status, 0, `show failed: ${showRec.stderr}`);
  assert.equal(JSON.parse(showRec.stdout).truncated, true);
  results.push(checkMeasurement('show', 'recovery', showRec));
  const showPass = measureCliPeakRss(['show', largeItem.itemId, '--vault', homeLarge, '--passphrase-stdin', '--json'], { stdin: PASSPHRASE + '\n' });
  assert.equal(showPass.status, 0, `show (passphrase) failed: ${showPass.stderr}`);
  results.push(checkMeasurement('show', 'passphrase', showPass));

  const denseItem = JSON.parse(timelineRec.stdout).items.find(item => item.title === 'TEST ONLY dense');
  assert.ok(denseItem, 'the dense calendar is on the timeline');
  for (const [credential, flag, secret] of [['recovery', '--recovery-key-stdin', recoveryKey], ['passphrase', '--passphrase-stdin', PASSPHRASE]]) {
    const dense = measureCliPeakRss(['show', denseItem.itemId, '--vault', homeLarge, flag, '--json'], { stdin: secret + '\n' });
    assert.equal(dense.status, 0, `show (dense calendar, ${credential}) failed: ${dense.stderr}`);
    results.push(checkMeasurement('show', credential, dense));
  }

  // 3c. A records file of about 80 MB (A-72): lines up to the 8 MiB limit, in the forms that cost the most to check and
  // to read, short lines, bad lines and a line over the limit. Its own home, and both ways to unlock.
  const line = (id, fields, unknown = '') => `{${unknown}${JSON.stringify({ v: 1, id, title: `TEST ONLY ${id}`, time: '2024-03-10', ...fields }).slice(1)}`;
  const longLines = [
    line('ascii', { text: 'velmoquist '.repeat(760_000) }),
    line('wide', { text: '\u4e16\u754c '.repeat(1_190_000) }),
    line('escaped', { text: 'E' }).replace('"E"', `"${'\\u4e16'.repeat(1_390_000)}"`),
    line('nested', { text: 'velmoquist' }, `"x":[${'[],'.repeat(2_700_000)}[]],`),
    line('objects', { text: 'velmoquist' }, `"x":[${'{"a":""},'.repeat(900_000)}0],`),
  ];
  const recordLines = [...longLines, line('over', { text: 'x'.repeat(9 * 1024 * 1024) }), ...Array(100_000).fill('{}'),
    ...Array.from({ length: SMOKE ? 20 : 200 }, (_, i) => line(`short-${i}`, { text: `velmoquist ${i}` }))];
  for (let i = 0; i < 5; i++) recordLines.push(line(`more-${i}`, { text: `${i} \u00e9`.repeat(1_700_000) }));
  const recordsArchive = join(root, 'records.zip');
  await writeZipArchive(recordsArchive, [{ path: 'backthought-records/v1/messages/a.jsonl', data: Buffer.from(recordLines.join('\n'), 'utf8'), compression: 'store' }]);
  for (const [credential, flag, secret, base] of [['recovery', '--recovery-key-stdin', recoveryKey, homeRec], ['passphrase', '--passphrase-stdin', PASSPHRASE, homePass]]) {
    const home = join(root, `home-records-${credential}`);
    cpSync(base, home, { recursive: true });
    const cli = argv => {
      const result = measureCliPeakRss([...argv, '--vault', home, flag, '--json'], { stdin: secret + '\n' });
      assert.equal(result.status, 0, `${argv[0]} (records, ${credential}) failed: ${result.stderr}`);
      return result;
    };
    const imported = cli(['import', recordsArchive]);
    const { itemsAdded, itemsSkipped } = JSON.parse(imported.stdout);
    assert.equal(itemsAdded + itemsSkipped, recordLines.length);
    assert.equal(itemsSkipped, 100_001);
    results.push(checkMeasurement('import', credential, imported));
    const found = cli(['search', 'velmoquist']);
    assert.ok(JSON.parse(found.stdout).results.length > 0);
    results.push(checkMeasurement('search', credential, found));
    const listed = JSON.parse(cli(['timeline', '--limit', '1000']).stdout).items;
    for (const id of ['wide', 'nested', 'escaped']) {
      results.push(checkMeasurement('show', credential, cli(['show', listed.find(item => item.title === `TEST ONLY ${id}`).itemId])));
    }
    results.push(checkMeasurement('index-rebuild', credential, cli(['index', 'rebuild'])));
  }

  // 3d. A web history of about 70 MB and a chat of about 75 MB (A-77), with the entries that cost the most: single
  // entries near the 1 MiB limit on many days, one over the limit, and a million tiny ones. Both are in one zip: that costs
  // more memory than two imports.
  const at = i => Date.UTC(2024, 11, 30) - i * 400_000;
  const dated = Array.from({ length: SMOKE ? 3_000 : 100_000 }, (_, i) => JSON.stringify({
    favicon_url: 'https://example.org/favicon.ico', page_transition_qualifier: 'CLIENT_REDIRECT', title: `TEST ONLY velmoquist page ${i} \u00e9\u4e16`,
    url: `https://example.org/${i}?q=${'x'.repeat(i % 200)}`, time_usec: at(i) * 1000, client_id: 'c2ludGhldGlj' }));
  for (let day = 1; day <= 32; day++) {
    dated.push(JSON.stringify({ title: `TEST ONLY large ${day} ${'velmoquist '.repeat(94_000)}`, time_usec: Date.UTC(2010, 0, day) * 1000 }));
  }
  const visits = [...dated, JSON.stringify({ title: 'x'.repeat(2 * 1024 * 1024) }), ...Array(SMOKE ? 20_000 : 1_000_000).fill('1')];
  const chat = file => ({
    participants: [{ name: 'Nora Fieldling' }, { name: 'Ola Example' }], title: 'TEST ONLY chat', thread_path: 'inbox/test_1',
    messages: Array.from({ length: SMOKE ? 500 : 10_000 }, (_, i) => ({
      sender_name: 'Nora Fieldling', timestamp_ms: at((file * 10_000 + i) * 4), content: `velmoquist \u00c3\u00a9 ${'word '.repeat(i < 8 ? 205_000 : i % 60)}`, reactions: [{ reaction: '\u00f0', actor: 'Ola Example' }] })),
  });
  const listsArchive = join(root, 'lists.zip');
  await writeZipArchive(listsArchive, [
    { path: 'Takeout/Chrome/History.json', data: Buffer.from(`{"Browser History":[${visits.join(',\n')}]}`, 'utf8'), compression: 'store' },
    ...Array.from({ length: 7 }, (_, i) => ({ path: `your_facebook_activity/messages/inbox/test_1/message_${i + 1}.json`, data: Buffer.from(JSON.stringify(chat(i)), 'utf8'), compression: 'store' })),
  ]);
  for (const [credential, flag, secret, base] of [['recovery', '--recovery-key-stdin', recoveryKey, homeRec], ['passphrase', '--passphrase-stdin', PASSPHRASE, homePass]]) {
    const home = join(root, `home-lists-${credential}`);
    cpSync(base, home, { recursive: true });
    const cli = argv => {
      const result = measureCliPeakRss([...argv, '--vault', home, flag, '--json'], { stdin: secret + '\n' });
      assert.equal(result.status, 0, `${argv[0]} (lists, ${credential}) failed: ${result.stderr}`);
      return result;
    };
    const imported = cli(['import', listsArchive]);
    const summary = JSON.parse(imported.stdout);
    assert.deepEqual(summary.skippedByReason, { ENTRY_TOO_LONG: 1 });
    assert.ok(summary.itemsAdded > (SMOKE ? 20 : 500), `${summary.itemsAdded} items`);
    results.push(checkMeasurement('import', credential, imported));
    const hits = cli(['search', 'velmoquist', '--limit', '1000']);
    results.push(checkMeasurement('search', credential, hits));
    const large = JSON.parse(hits.stdout).results.find(item => item.itemDate?.startsWith('2010'));
    assert.ok(large, 'a day with one large entry is found');
    results.push(checkMeasurement('show', credential, cli(['show', large.itemId])));
    results.push(checkMeasurement('index-rebuild', credential, cli(['index', 'rebuild'])));
  }

  // 3e. Chats with AI apps (A-80) near the 8 MiB limit, in the forms that cost the most: one long answer, letters that
  // take two bytes each in memory, as many messages as are read, tiny nodes, and many parts in one message.
  const said = (role, text) => `"message":{"author":{"role":"${role}"},"create_time":1710059400.5,"content":{"content_type":"text","parts":[${text}]}}`;
  const gpt = (id, mapping, current = '1') => `{"title":"TEST ONLY ${id}","create_time":1710059400.5,"update_time":1710059500,"conversation_id":"${id}","current_node":"${current}","mapping":{${mapping}}}`;
  const chain = (count, text) => Array.from({ length: count }, (_, i) => `"${i + 1}":{"parent":"${i}",${said(i % 2 ? 'assistant' : 'user', JSON.stringify(text))}}`).join(',');
  const chats = [
    gpt('long', `"1":{${said('user', JSON.stringify('velmoquist '.repeat(750_000)))}}`),
    gpt('wide', `"1":{${said('user', JSON.stringify(`velmoquist ${'\u4e16\u754c '.repeat(1_150_000)}`))}}`),
    gpt('many', chain(49_000, 'velmoquist'), '49000'),
    gpt('nodes', `"1":{${said('user', '"velmoquist"')}},${Array.from({ length: 600_000 }, (_, i) => `"n${i}":{}`).join(',')}`),
    gpt('parts', `"1":{${said('user', `"velmoquist"${',""'.repeat(2_600_000)}`)}}`),
    ...Array.from({ length: SMOKE ? 20 : 2_000 }, (_, i) => gpt(`short-${i}`, chain(8, `velmoquist ${i} ${'word '.repeat(i % 400)}`), '8')),
    ...Array.from({ length: 5 }, (_, i) => gpt(`more-${i}`, chain(30, `velmoquist ${i} ${'caf\u00e9 '.repeat(38_000)}`), '30')),
  ];
  const claude = (id, rest) => `{"uuid":"${id}","name":"TEST ONLY ${id}","created_at":"2024-03-10T08:30:00Z","chat_messages":[{"sender":"human","text":"velmoquist"${rest}}]}`;
  const claudeChats = [
    claude('names', `,"files":[${Array.from({ length: 300_000 }, (_, i) => `{"file_name":"f${i}"}`).join(',')}]`),
    claude('blocks', `,"content":[${'{"type":"text"},'.repeat(480_000)}{"type":"text","text":"velmoquist"}]`),
    claude('senders', `}${',{"sender":"human","text":""}'.repeat(270_000)},{"sender":"human"`),
    claude('pasted', `,"attachments":[{"extracted_content":"${'caf\u00e9 '.repeat(1_300_000)}"}]`),
  ];
  const chatsArchive = join(root, 'chats.zip');
  const claudeArchive = join(root, 'claude.zip');
  await writeZipArchive(chatsArchive, [{ path: 'conversations.json', data: Buffer.from(`[${chats.join(',')}]`, 'utf8'), compression: 'store' }]);
  await writeZipArchive(claudeArchive, [{ path: 'conversations.json', data: Buffer.from(`[${claudeChats.join(',')}]`, 'utf8'), compression: 'store' }]);
  for (const [credential, flag, secret, base] of [['recovery', '--recovery-key-stdin', recoveryKey, homeRec], ['passphrase', '--passphrase-stdin', PASSPHRASE, homePass]]) {
    const home = join(root, `home-chats-${credential}`);
    cpSync(base, home, { recursive: true });
    const cli = argv => {
      const result = measureCliPeakRss([...argv, '--vault', home, flag, '--json'], { stdin: secret + '\n' });
      assert.equal(result.status, 0, `${argv[0]} (chats, ${credential}) failed: ${result.stderr}`);
      return result;
    };
    for (const [archive, source, count] of [[chatsArchive, 'chatgpt-chats', chats.length], [claudeArchive, 'claude-chats', claudeChats.length]]) {
      const imported = cli(['import', archive, '--as', source]);
      const { itemsAdded, itemsSkipped } = JSON.parse(imported.stdout);
      assert.deepEqual([itemsAdded, itemsSkipped], [count, 0]);
      results.push(checkMeasurement('import', credential, imported));
    }
    for (const id of ['long', 'wide', 'many', 'nodes', 'parts', 'names', 'blocks', 'senders', 'pasted']) {
      const hits = JSON.parse(cli(['search', `"TEST ONLY ${id}"`, '--fts', '--limit', '5']).stdout).results;
      const found = hits.find(item => item.title === `TEST ONLY ${id}`);
      assert.ok(found, `the chat ${id} is found`);
      const shown = cli(['show', found.itemId]);
      assert.match(JSON.parse(shown.stdout).text, /You: velmoquist/u, id);
      results.push(checkMeasurement('show', credential, shown));
    }
    results.push(checkMeasurement('index-rebuild', credential, cli(['index', 'rebuild'])));
  }

  // 4. index rebuild (passphrase, then recovery)
  const rebuildPass = measureCliPeakRss(['index', 'rebuild', '--vault', homePass, '--passphrase-stdin'], {
    stdin: PASSPHRASE + '\n',
  });
  assert.equal(rebuildPass.status, 0, `index rebuild (passphrase) failed: ${rebuildPass.stderr}`);
  results.push(checkMeasurement('index-rebuild', 'passphrase', rebuildPass));

  const rebuildRec = measureCliPeakRss(['index', 'rebuild', '--vault', homeRec, '--recovery-key-stdin'], {
    stdin: recoveryKey + '\n',
  });
  assert.equal(rebuildRec.status, 0, `index rebuild (recovery) failed: ${rebuildRec.stderr}`);
  results.push(checkMeasurement('index-rebuild', 'recovery', rebuildRec));

  // 4b. profile erase (recovery key): a partner profile with its own import, then erased (P-2a, A-48).
  const partnerDir = join(root, 'takeout-partner');
  await writeMultiPartTakeoutFolder(partnerDir, {
    contactsCount: SMOKE ? 3 : 20,
    calendarEvents: SMOKE ? 2 : 15,
    mailMessages: SMOKE ? 4 : 30,
  });
  for (const argv of [
    ['profile', 'add', 'partner'],
    ['consent', 'record', 'partner', '--basis', 'exported-by-them'],
    ['import', partnerDir, '--profile', 'partner'],
  ]) {
    const setup = measureCliPeakRss([...argv, '--vault', homeRec, '--recovery-key-stdin'], { stdin: recoveryKey + '\n' });
    assert.equal(setup.status, 0, `${argv.slice(0, 2).join(' ')} failed: ${setup.stderr}`);
  }
  const eraseRes = measureCliPeakRss(
    ['profile', 'erase', 'partner', '--confirm', 'partner', '--vault', homeRec, '--recovery-key-stdin', '--json'],
    { stdin: recoveryKey + '\n' },
  );
  assert.equal(eraseRes.status, 0, `profile erase failed: ${eraseRes.stderr}`);
  assert.equal(JSON.parse(eraseRes.stdout).removedFromIndex, true);
  results.push(checkMeasurement('profile-erase', 'recovery', eraseRes));

  // 4c. redact (recovery key): one item of the owner's import, picked by its event sequence number (P-2b, A-49).
  const pick = measureCliPeakRss(['search', 'Synthetic', '--limit', '1', '--vault', homeRec, '--recovery-key-stdin', '--json'], {
    stdin: recoveryKey + '\n',
  });
  assert.equal(pick.status, 0, `search for a redaction target failed: ${pick.stderr}`);
  const target = String(JSON.parse(pick.stdout).results[0].eventSeq);
  const redactRes = measureCliPeakRss(
    ['redact', target, '--confirm', target, '--vault', homeRec, '--recovery-key-stdin', '--json'],
    { stdin: recoveryKey + '\n' },
  );
  assert.equal(redactRes.status, 0, `redact failed: ${redactRes.stderr}`);
  assert.equal(JSON.parse(redactRes.stdout).redactions[0].removedFromIndex, true);
  results.push(checkMeasurement('redact', 'recovery', redactRes));

  // 4d. redact (recovery key), R31-7: the largest batch (256 targets) of items that all have identical bytes.
  const sharedMessage = [
    'From 7001@xxx Tue Apr 11 14:30:00 +0000 2023',
    `From: <${syntheticEmail('sender-memory-shared')}>`,
    `To: <${syntheticEmail('recipient-memory-shared')}>`,
    'Date: Tue, 11 Apr 2023 14:30:00 +0000',
    'Subject: TEST ONLY shared',
    'Content-Type: text/plain; charset="utf-8"',
    '',
    'TEST ONLY shared text quellivarn.',
    '',
  ].join('\r\n');
  const sharedArchive = join(root, 'shared.zip');
  await writeZipArchive(sharedArchive, [{
    path: 'Takeout/Mail/Shared.mbox', data: Buffer.from(sharedMessage.repeat(256), 'utf8'), compression: 'deflate',
  }]);
  const sharedImport = measureCliPeakRss(
    ['import', sharedArchive, '--collection', 'me/test-only-shared', '--vault', homeRec, '--recovery-key-stdin', '--json'],
    { stdin: recoveryKey + '\n' },
  );
  assert.equal(sharedImport.status, 0, `shared import failed: ${sharedImport.stderr}`);
  const sharedHits = measureCliPeakRss(
    ['search', 'quellivarn', '--limit', '500', '--vault', homeRec, '--recovery-key-stdin', '--json'],
    { stdin: recoveryKey + '\n' },
  );
  assert.equal(sharedHits.status, 0, `shared search failed: ${sharedHits.stderr}`);
  const sharedSeqs = JSON.parse(sharedHits.stdout).results.map(hit => hit.eventSeq).sort((a, b) => a - b);
  assert.equal(sharedSeqs.length, 256);
  const sharedRes = measureCliPeakRss(
    ['redact', ...sharedSeqs.map(String), '--confirm', sharedSeqs.join(','), '--vault', homeRec, '--recovery-key-stdin', '--json'],
    { stdin: recoveryKey + '\n' },
  );
  assert.equal(sharedRes.status, 0, `shared redact failed: ${sharedRes.stderr}`);
  assert.equal(JSON.parse(sharedRes.stdout).itemsHiddenTotal, 256);
  results.push(checkMeasurement('redact-shared-256', 'recovery', sharedRes));

  // 5. vault verify (no key)
  const verifyRes = measureCliPeakRss(['vault', 'verify', '--vault', homePass, '--json']);
  assert.equal(verifyRes.status, 0, `vault verify failed: ${verifyRes.stderr}`);
  assert.equal(JSON.parse(verifyRes.stdout).ok, true);
  results.push(checkMeasurement('vault-verify', 'none', verifyRes));

  // 6. vault reset-passphrase (recovery + new passphrase)
  const resetRes = measureCliPeakRss(
    ['vault', 'reset-passphrase', '--vault', homePass, '--recovery-key-stdin', '--passphrase-stdin'],
    { stdin: `${recoveryKey}\n${NEW_PASSPHRASE}\n` },
  );
  assert.equal(resetRes.status, 0, `vault reset-passphrase failed: ${resetRes.stderr}`);
  results.push(checkMeasurement('vault-reset-passphrase', 'recovery+passphrase', resetRes));

  const failed = results.filter(r => r.overBudget);
  assert.equal(
    failed.length,
    0,
    `CLI memory gate failed (95% headroom rule): ${failed.map(r => `${r.command}:${r.credential} ${r.peakMiB} MiB > ${r.headroom95MiB} MiB`).join(', ')}`,
  );
} finally {
  cleanupDir(root);
}
