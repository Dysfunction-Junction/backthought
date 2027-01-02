// D-28 part B: the app page in a real browser, against a synthetic vault. `npm run test:browser` after a build.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { IMPORT_SOURCES } from 'importers';
import { writeZipArchive } from 'importers/fixtures';
import { DEFAULT_CLOSE_GRACE_MS, readHomePointer, startWizard, writeHomePointer } from '../../dist/index.js';
import { DEMO_PASSPHRASE, makeDemoVault } from '../../../cli/test/fixtures/demo-vault.mjs';
import { makeWritableTree } from '../../../cli/test/helpers.mjs';
import { openBrowser, sleep, until } from './browser.mjs';

const CLI = fileURLToPath(new URL('../../../cli/bin/backthought.mjs', import.meta.url));
const HELD_CLI = fileURLToPath(new URL('../fixtures/held-import-cli.mjs', import.meta.url));

let dir;
let browser;
let copies = 0;
/** The user folders of every process that BackThought starts here: never the real ones. */
let env;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'backthought-app-'));
  const user = join(dir, 'user');
  mkdirSync(user);
  env = { ...process.env, HOME: user, USERPROFILE: user, LOCALAPPDATA: user, XDG_CONFIG_HOME: user, XDG_DATA_HOME: user };
  browser = await openBrowser(); // before the change of the user folders, which it needs
  Object.assign(process.env, env);
  await makeDemoVault(dir);
  writeFileSync(join(dir, 'broken.zip'), 'This is not a zip file.');
});
after(async () => {
  await browser?.close();
  makeWritableTree(dir);
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
});

const importSources = IMPORT_SOURCES.map(({ id, label, steps, files }) => ({ id, label, steps, files }));

/** A server on its own copy of the vault, and one page at its address (locked). */
async function start(t, options = {}) {
  const vault = join(dir, `copy-${++copies}`);
  cpSync(join(dir, 'vault'), vault, { recursive: true });
  const hold = join(dir, `hold-${copies}`);
  const server = await startWizard({ cliEntry: options.hold ? HELD_CLI : CLI, page: 'app', vault, closeGraceMs: 300, importSources, ...options,
    env: { ...env, ...(options.hold ? { TEST_IMPORT_HOLD: hold } : {}) } });
  if (options.hold) writeFileSync(hold, '');
  const page = await browser.page();
  t.after(async () => {
    rmSync(hold, { force: true });
    await page.close();
    await server.close();
  });
  await page.open(server.url);
  return { server, page, release: () => rmSync(hold, { force: true }) };
}
async function unlocked(t, options) {
  const started = await start(t, options);
  await started.page.unlock(DEMO_PASSPHRASE);
  return started;
}
const expected = problem => /401 \(Unauthorized\)|409 \(Conflict\)|400 \(Bad Request\)/u.test(problem);
const assertQuiet = page => assert.deepEqual(page.problems.filter(problem => !expected(problem)), []);
const lockedText = page => page.js(`document.body.innerText + JSON.stringify([document.querySelectorAll('.entry').length,
  document.getElementById('reader').childNodes.length, document.getElementById('query').value, document.getElementById('import-path').value])`);
const assertEmpty = text => {
  assert.match(text, /BackThought is locked[^]*\[0,0,"",""\]$/u);
  assert.doesNotMatch(text, /kitchen|tile|fieldling|\.zip/iu);
};

test('`backthought open`: unlock, search, open an item, timeline, lock; it stops when the page closes', async t => {
  const child = spawn(process.execPath, [CLI, 'open', '--no-browser', '--vault', join(dir, 'vault')], { env, windowsHide: true });
  let out = '';
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => { out += chunk; });
  const ended = new Promise(done => { child.on('exit', done); });
  const page = await browser.page();
  t.after(async () => { await page.close(); if (child.exitCode === null) child.kill(); });
  await page.open(await until(() => /http:\/\/127\S+/u.exec(out)?.[0], 'the address', 30_000));
  assert.equal(await page.js('document.activeElement.id'), 'passphrase');
  await page.type('not the passphrase');
  await page.enter();
  assert.equal(await until(() => page.text('#gate-error'), 'the wrong passphrase'), 'That passphrase did not unlock this vault.');
  await page.unlock(DEMO_PASSPHRASE);
  assert.equal(await page.text('#reader'), 'Choose an item to read it here.');

  await page.search("don't");
  assert.deepEqual((await page.titles()).sort(), ['Choir: words for the last two songs', 'Photos of the kitchen shelf', 'That bread recipe']);
  assert.doesNotMatch(await page.text('#search-results'), /Labels:|@example|T\d\d:/u, 'a preview has no header lines');
  await page.openItem('That bread recipe');
  assert.match(await page.text('#reader'), /MAIL\s+Tuesday, December 8, 2026, 3:05 PM\s+That bread recipe[^]*Don't open the lid/u);
  assert.equal(await page.js("document.querySelectorAll('.entry[aria-current]').length"), 1);
  await page.search('minutes');
  await page.openItem('Minutes of all meetings');
  assert.match(await page.text('#reader .cut'), /Only the first part is shown/u);

  await page.go('timeline');
  assert.equal((await page.titles()).length, 50);
  await page.click('#timeline-more');
  await until(async () => (await page.titles()).length > 50, 'the next page');
  const days = await page.js("[...document.querySelectorAll('#timeline-days .day')].map(node => node.textContent)");
  assert.equal(new Set(days).size, days.length, 'a day that spans two pages is one group');
  await page.click('#undated-more');
  await page.until("document.querySelectorAll('#undated-items .entry').length === 5", 'the items without a date');

  await page.click('#lock');
  assertEmpty(await lockedText(page));
  assertQuiet(page);
  await page.close();
  assert.equal(await ended, 0, 'the command ended well');
  assert.doesNotMatch(out, /don't|bread|minutes|kitchen|passphrase|fieldling/iu, 'the command prints nothing from the vault');
});

test('the list stays in place, only the last picked item shows, and a new search or filter closes an item that it does not hold', async t => {
  const { page } = await unlocked(t);
  await page.search('kitchen');
  const before = await page.titles();
  await page.js("document.getElementById('search-view').scrollTop = 120");
  await page.openItem('Menu for the 24th');
  assert.equal(await page.js("document.getElementById('search-view').scrollTop"), 120);
  assert.deepEqual(await page.titles(), before);

  await page.js("[...document.querySelectorAll('#search-results .entry')].slice(0, 3).forEach(entry => entry.click())");
  await page.until("!!document.querySelector('#reader .reader-text')", 'the last item');
  await sleep(1500);
  assert.equal(await page.text('#reader h1'), before[2]);

  await page.openItem('Menu for the 24th');
  await page.search('soup');
  assert.equal(await page.text('#reader h1'), 'Menu for the 24th', 'the new results hold it: it stays');
  await page.search('zeppelin');
  assert.match(await page.text('#search-results'), /Nothing found/u);
  assert.equal(await page.text('#reader'), 'Choose an item to read it here.');
  assert.equal(await page.js("document.querySelectorAll('.entry[aria-current]').length"), 0);

  await page.search('your');
  await page.js("document.querySelectorAll('.segment')[1].click()");
  await sleep(30);
  await page.searched();
  assert.equal((await page.titles())[0], 'Your order is ready to collect', 'newest first, by the command');

  await page.go('timeline');
  await page.openItem('Menu for the 24th');
  await page.only('Calendar');
  assert.deepEqual(await page.titles(), ['Home', 'Choir']);
  assert.equal(await page.text('#reader'), 'Choose an item to read it here.');

  await page.only('Everything');
  await page.go('search');
  await page.search('kitchen');
  await page.days('2026-12-28', '2026-12-28');
  assert.deepEqual((await page.titles()).sort(), ['Photos of the kitchen shelf', 'Your order is ready to collect'], 'the whole local day');
  await page.days('2026-12-28', '2026-12-01');
  assert.match(await page.text('#search-results'), /The first day is after the last day\./u);
  assertQuiet(page);
});

test('hostile content stays text: nothing is made, run or loaded from it', async t => {
  const { page } = await unlocked(t);
  await page.search('prize');
  await page.openItem('You won');
  assert.match(await page.text('#reader'), /javascript:alert\(1\)/u);
  assert.equal(await page.js("document.querySelectorAll('#reader :is(a, img, script, iframe, b)').length"), 0);
  // The command line drops HTML from mail but keeps it in plain text, so the page must not depend on that.
  const made = await page.js(async () => {
    const parts = await import('/app-parts.js');
    const bad = '<img src=x onerror="window.ran=1"><script>window.ran=1</script><a href="https://tracker.invalid/">x</a><style>*{display:none}</style>';
    for (const source of ['mail', 'calendar', 'contacts', 'other']) {
      const item = { itemId: bad, title: bad, source, date: null, wholeDay: false, importedAt: null, snippet: bad, text: bad, truncated: true };
      const host = document.createElement('div');
      host.id = 'hostile';
      document.body.append(host);
      parts.createReader(host, { onBack() {} }).show(item);
      host.append(parts.createEntry(item, { onOpen() {}, query: 'img script', when: 'day' }));
      await new Promise(done => { setTimeout(done, 100); });
      if (host.querySelector('img, script, style, a') || window.ran || host.textContent.split('<img src=x').length !== 5) return source;
      host.remove();
    }
    return 'nothing';
  });
  assert.equal(made, 'nothing');
  assert.equal(await page.js('document.title'), 'BackThought');
  assert.deepEqual(page.requests.filter(url => !/^(?:http:\/\/127\.0\.0\.1:|about:|data:)/u.test(url)), []);
  assertQuiet(page);
});

test('no vault data in the address, the history, the title or the storage of the browser', async t => {
  const { page } = await unlocked(t);
  await page.size(360, 740);
  await page.search('kitchen');
  await page.openItem('Tile color');
  const seen = await page.js(async () => JSON.stringify([location.href, document.title, history.state, localStorage.length, sessionStorage.length,
    document.cookie, await caches.keys(), (await indexedDB.databases()).length]));
  assert.match(seen, /^\["http:\/\/127\.0\.0\.1:\d+\/","BackThought",\{"reading":true\},0,0,"",\[\],0\]$/u);
  const { entries } = await page.send('Page.getNavigationHistory');
  assert.doesNotMatch(JSON.stringify([entries, page.requests]), /kitchen|tile|fieldling/iu);
});

test('keyboard: Tab goes through the three columns in order, Enter opens, Escape returns, and the focus is visible', async t => {
  const { page } = await unlocked(t);
  await page.search('bread');
  await page.js("document.querySelector('[data-go=search]').focus()");
  const order = ['Search'];
  for (let i = 0; i < 25; i++) {
    await page.tab();
    order.push(await page.js(() => {
      const node = document.activeElement;
      if (getComputedStyle(node).outlineStyle === 'none' && !node.closest('.box')) return `no visible focus on ${node.outerHTML}`;
      return node.id === 'reader' ? 'reader' : node.classList.contains('entry') ? 'entry' : node.getAttribute('aria-label') ?? node.textContent;
    }));
  }
  assert.deepEqual(order, ['Search', 'Timeline', 'Import', 'Everything', 'Mail', 'Calendar', 'Contacts', 'Messages', 'AI chats',
    'Calls', 'Notes', 'Browsing', 'Documents', 'Other', 'Hide sensitive records', 'Lock now', 'Search what you imported', 'Search', 'Dates', 'Best match', 'Newest first', 'entry', 'entry', 'entry', 'reader', order.at(-1)]);
  await page.openItem('That bread recipe');
  assert.equal(await page.js('document.activeElement.textContent'), 'That bread recipe');
  await page.escape();
  assert.match(await page.js('document.activeElement.textContent'), /That bread recipe/u);
  const nameless = await page.js(`[...document.querySelectorAll('button, input, select')].filter(node => !node.textContent.trim()
    && !node.getAttribute('aria-label') && !node.labels?.length).length`);
  assert.equal(nameless, 0, 'every control has a name');
  assert.equal(await page.js("getComputedStyle(document.querySelector('.primary')).transitionDuration"), '0s', 'reduced motion');
});

test('360 px: one column, nothing sideways, and Back returns to the same place in the list', async t => {
  const { page } = await unlocked(t);
  await page.size(360, 740);
  await page.search('kitchen');
  await page.js('window.scrollTo(0, 300)');
  const place = await page.js('scrollY');
  await page.openItem('Tile color');
  assert.equal(await page.shows('#search-view'), false);
  await page.click('.back');
  await page.until("document.getElementById('search-view').checkVisibility()", 'the list');
  await sleep(200);
  assert.equal(await page.js('scrollY'), place);
  assert.match(await page.js('document.activeElement.textContent'), /Tile color/u);
  for (const view of ['search', 'timeline', 'import']) {
    await page.go(view);
    assert.ok(await page.sideways() <= 0, view);
  }
  assertQuiet(page);
  await page.open(await page.js("location.origin + '/setup'"));
  await page.js("for (const node of document.querySelectorAll('[hidden]')) node.hidden = false");
  assert.ok(await page.sideways() <= 0, 'setup, with every part of every step');
});

test('text contrast is at least WCAG AA in every view and in every part of the setup', async t => {
  const { page } = await start(t);
  assert.deepEqual(await page.lowContrast(), [], 'locked');
  await page.unlock(DEMO_PASSPHRASE);
  await page.search('minutes');
  await page.openItem('Minutes of all meetings');
  assert.deepEqual(await page.lowContrast(), [], 'search and reader');
  for (const view of ['timeline', 'import']) {
    await page.go(view);
    assert.deepEqual(await page.lowContrast(), [], view);
  }
  await page.open(await page.js("location.origin + '/setup'"));
  await page.js("for (const node of document.querySelectorAll('[hidden]')) node.hidden = false; for (const node of document.querySelectorAll('details')) node.open = true");
  assert.deepEqual(await page.lowContrast(), [], 'setup');
  // The check itself finds a bad pair.
  await page.js("document.querySelector('h1').style.setProperty('color', '#222')");
  assert.ok((await page.lowContrast()).length > 0);
});

test('a calendar is one item, and its event times are in words, in local time', async t => {
  const { page } = await unlocked(t);
  await page.search('dentist');
  assert.match(await page.text('#search-results'), /From Dec 10, 2026[^]*Whole calendar/u);
  const preview = await page.text('#search-results');
  assert.match(preview, /Event: Dentist/u);
  assert.doesNotMatch(preview, /Start|End:|\d\d:\d\d|2027/u, 'the index does not know the time zone, so a preview has no times');
  await page.openItem('Home');
  const text = await page.text('#reader');
  assert.match(text, /WHOLE CALENDAR\s+First event: Thursday, December 10, 2026/u);
  assert.match(text, /Event: Walk with Tobin\nStart: Sunday, December 27, 2026, 10:00 AM\n/u, 'an instant');
  assert.match(text, /Event: Dentist\nStart: Tuesday, January 12, 2027, 9:20 AM \(America\/Chicago\)\n/u, 'a clock time with its zone');
  assert.match(text, /Event: Kitchen worktop is fitted\nStart: Wednesday, January 13, 2027 \(all day\)/u);
  assert.doesNotMatch(text, /\d{4}-\d\d-\d\d/u);
});

test('the idle limit locks and clears the page; real input extends it at most once a minute, a script does not', async t => {
  const { page, server } = await unlocked(t, { idleWipeMs: 6000 });
  await page.search('kitchen');
  await page.openItem('Tile color');
  const active = () => page.requests.filter(url => url.endsWith('/api/active')).length;
  // Unlocking and searching were input too, so the minute's one sign of use is spent: start it again.
  await page.js('performance.now = () => 1e9');
  const from = active();
  await sleep(3000);
  await page.js("document.getElementById('reader').scrollTop = 5; window.dispatchEvent(new WheelEvent('wheel')); window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))");
  await sleep(200);
  assert.equal(active(), from, 'a script is not use');
  await page.wheel(900, 400, 50);
  await page.wheel(900, 400, 50);
  await until(() => active() > from, 'the sign of use', 3000);
  await sleep(4000);
  assert.equal(server.passphrase.has(), true, 'the wheel extended the limit');
  await page.wheel(900, 400, 50);
  await page.until("document.getElementById('shell').hidden", 'the idle lock', 20_000);
  assert.equal(active(), from + 1);
  const text = await lockedText(page);
  assertEmpty(text);
  assert.match(text, /was not used for a while/u);
});

test('locking while a search runs drops its answer and stops its process', async t => {
  const { page, server } = await unlocked(t);
  await page.js("document.getElementById('query').value = 'kitchen'; document.querySelector('.box').requestSubmit()");
  await until(() => server.children.running > 0, 'the search process', 5000);
  await page.click('#lock');
  await until(() => server.children.running === 0, 'the end of the process', 5000);
  await sleep(500);
  assertEmpty(await lockedText(page));
  assertQuiet(page);
});

async function startImport(page, name) {
  await page.go('import');
  await page.source('google-takeout');
  await page.js("document.getElementById('import-path').value = ''; document.getElementById('import-path').focus()");
  await page.type(join(dir, name));
  await page.click('#import-start');
}

test('import: add items, fail in plain words, and cancel', async t => {
  const { page, release } = await unlocked(t, { hold: true });
  await startImport(page, 'later.zip');
  await page.until("document.getElementById('import-state').textContent === 'Importing...'", 'the running import');
  await page.go('search');
  await page.search('kitchen');
  assert.match(await page.text('#search-results'), /An import is running\. You can search and read again when it is finished\./u);
  await page.go('import');
  await page.click('#import-cancel');
  await page.until("document.getElementById('import-state').textContent === 'Import cancelled'", 'the cancelled import');
  release();

  await startImport(page, 'broken.zip');
  await page.until("/did not/.test(document.getElementById('import-state').textContent)", 'the failed import');
  const failed = await page.text('#import-result');
  assert.doesNotMatch(failed, /\[[A-Z_]+\]|backthought:/u);
  assert.match(failed, /\.$/u);

  await startImport(page, 'later.zip');
  await page.until("document.getElementById('import-state').textContent === 'Import finished'", 'the import');
  assert.match(await page.text('#import-summary'), /Added\s+2\s/u);
  await page.click('#import-see');
  await page.until("!!document.querySelector('#timeline-days .entry')", 'the timeline');
  assert.deepEqual((await page.titles()).slice(0, 2), ['Grout', 'The worktop is oiled']);
  assertQuiet(page);
});

test('an import goes on after a lock; the lock screen says so without details, and can stop it without the passphrase', async t => {
  const { page, server, release } = await unlocked(t, { hold: true });
  await startImport(page, 'later.zip');
  await until(() => server.children.hasProtectedRunning, 'the import process');
  await page.click('#lock');
  await page.until("document.getElementById('gate-import').checkVisibility()", 'the note');
  assert.equal(server.passphrase.has(), false);
  assert.equal(server.children.hasProtectedRunning, true, 'the import goes on');
  const text = await lockedText(page);
  assertEmpty(text);
  assert.match(text, /An import is still running\. It stops by itself when it is done, and you can unlock then\.\s+Stop import/u);
  await page.click('#gate-import-stop');
  await page.until("/has ended/.test(document.getElementById('gate-import').innerText)", 'the stopped import', 20_000);
  assert.equal(server.children.running, 0);
  await page.unlock(DEMO_PASSPHRASE);
  await page.search('grout');
  assert.ok(!(await page.titles()).includes('Grout'), 'the stopped import added nothing');

  // Closing the last page: the import ends first, then the server.
  await startImport(page, 'later.zip');
  await until(() => server.children.hasProtectedRunning, 'the second import');
  let closed = false;
  void server.closed.then(() => { closed = true; });
  await page.send('Page.navigate', { url: 'about:blank' });
  await sleep(1500);
  assert.equal(closed, false, 'the server waits for the import');
  release();
  await until(() => closed, 'the end of the server', 30_000);
});

test('an import also goes on after the idle limit locks the page', async t => {
  const { page, server, release } = await unlocked(t, { hold: true, idleWipeMs: 4000 });
  await startImport(page, 'later.zip');
  await until(() => server.children.hasProtectedRunning, 'the import process');
  await page.until("document.getElementById('gate-import').checkVisibility()", 'the idle lock', 20_000);
  assert.equal(server.passphrase.has(), false);
  assert.equal(server.children.hasProtectedRunning, true);
  assertEmpty(await lockedText(page));
  release();
  await page.until("/has ended/.test(document.getElementById('gate-import').innerText)", 'the end of the import');
  await page.unlock(DEMO_PASSPHRASE);
  await page.search('grout');
  assert.ok((await page.titles()).includes('Grout'), 'the import finished');
});

test('two tabs: a lock or a close in one clears the other at once', async t => {
  const { page, server } = await unlocked(t);
  const second = await browser.page();
  t.after(() => second.close());
  await second.open(`http://127.0.0.1:${server.port}/`);
  await second.unlock(DEMO_PASSPHRASE);
  await page.search('kitchen');
  await second.search('bread');
  assert.ok((await page.titles()).length > 5, 'both tabs work');
  await second.click('#lock');
  await page.until("document.getElementById('shell').hidden", 'the lock in the first tab', 3000);
  const text = await lockedText(page);
  assertEmpty(text);
  assert.match(text, /in another tab/u);

  await page.unlock(DEMO_PASSPHRASE);
  await second.unlock(DEMO_PASSPHRASE);
  await page.search('kitchen');
  await second.close();
  await page.until("document.getElementById('shell').hidden", 'the lock after the other tab closed', 3000);
  await sleep(600);
  await page.unlock(DEMO_PASSPHRASE); // the server is still there
  assertQuiet(page);
});

// ----- Answers that come late (each is held in the page, so the order is certain) -----

test('late answers: a lock in another tab wins over an unlock', async t => {
  const { page, server } = await start(t);
  const second = await browser.page();
  t.after(() => second.close());
  await second.open(`http://127.0.0.1:${server.port}/`);
  await second.unlock(DEMO_PASSPHRASE);
  await page.hold('/api/unlock', 'unlock');
  await page.js("document.getElementById('passphrase').focus()");
  await page.type(DEMO_PASSPHRASE);
  await page.enter();
  await page.waits('unlock');
  await second.click('#lock');
  await sleep(200);
  await page.release('unlock');
  assert.equal(await page.shows('#shell'), false, 'the late answer does not open the page');
  assert.equal(await page.js("document.getElementById('unlock').disabled"), false);
  assertQuiet(page);
});

test('late answers: a status from before the unlock does not lock the page again', async t => {
  const { page } = await start(t);
  await page.hold('/api/status', 'status');
  await page.js("document.dispatchEvent(new Event('visibilitychange'))");
  await page.waits('status');
  await page.unlock(DEMO_PASSPHRASE);
  await page.release('status');
  assert.equal(await page.shows('#shell'), true, 'the old status does not lock the page');
  assertQuiet(page);
});

test('360 px: Back while an item loads drops it, without a focus jump', async t => {
  const { page } = await unlocked(t);
  await page.size(360, 740);
  await page.search('kitchen');
  await page.hold('/api/show', 'show');
  await page.js("[...document.querySelectorAll('.list:not([hidden]) .entry')].find(entry => entry.textContent.includes('Tile color')).click()");
  await page.waits('show');
  await page.js("document.querySelector('.back').click()");
  await page.until("document.getElementById('search-view').checkVisibility()", 'the list');
  await page.js("document.getElementById('query').focus()");
  await page.release('show');
  assert.equal(await page.js('document.activeElement.id'), 'query', 'no focus jump');
  assert.equal(await page.js("document.getElementById('reader').textContent"), 'Choose an item to read it here.');
  assertQuiet(page);
});

test('360 px: pressing Back twice stays in the app', async t => {
  const { page } = await unlocked(t);
  await page.size(360, 740);
  await page.search('kitchen');
  await page.openItem('Tile color');
  await page.js("{ const back = document.querySelector('.back'); back.click(); back.click(); }");
  await sleep(500);
  assert.equal(await page.js("document.getElementById('shell')?.checkVisibility() ?? false"), true, 'still in the app');
  assert.equal(await page.shows('#search-view'), true);
});

test('360 px: a filter that closes the open item shows the list', async t => {
  const { page } = await unlocked(t);
  await page.size(360, 740);
  await page.search('kitchen');
  await page.openItem('Tile color');
  assert.equal(await page.shows('#search-view'), false);
  await page.only('Calendar');
  await sleep(300);
  assert.equal(await page.shows('#search-view'), true, 'the list, not an empty reader');
  assertQuiet(page);
});

test('timeline: an open item without a date stays open when the filter includes it', async t => {
  const { page } = await unlocked(t);
  await page.go('timeline');
  await page.click('#undated-more');
  await page.until("document.querySelectorAll('#undated-items .entry').length === 5", 'the items without a date');
  const name = await page.js("[...document.querySelectorAll('#undated-items .entry')].find(entry => entry.querySelector('.source.contacts')).querySelector('.entry-title').textContent");
  await page.openItem(name);
  await page.only('Contacts');
  assert.equal(await page.text('#reader h1'), name);
  await page.only('Mail');
  assert.equal(await page.text('#reader'), 'Choose an item to read it here.');
});

test('timeline: when the first load is ignored, the next visit loads again', async t => {
  const { page } = await unlocked(t);
  await page.hold('/api/timeline', 'ignored', { ok: false, code: 'replaced' });
  await page.js("document.querySelector('[data-go=timeline]').click()");
  await page.waits('ignored');
  await page.release('ignored');
  await page.go('search');
  await page.go('timeline');
  assert.equal((await page.titles()).length, 50);
});

test('timeline: a late answer of another filter leaves the buttons alone, and no page comes twice', async t => {
  const { page } = await unlocked(t);
  const ids = () => page.js("[...document.querySelectorAll('#timeline-days .entry')].map(entry => entry.dataset.item)");
  await page.go('timeline');
  await page.hold('/api/timeline', 'old');
  await page.click('#timeline-more');
  await page.waits('old');
  await page.only('Mail');
  await page.hold('/api/timeline', 'more');
  await page.click('#timeline-more');
  await page.waits('more');
  await page.release('old');
  assert.deepEqual(await page.js("[document.getElementById('timeline-more').disabled, document.getElementById('timeline-more').textContent]"),
    [true, 'Loading...'], 'the button still belongs to the running request');
  await page.click('#timeline-more');
  await sleep(1500);
  await page.release('more');
  const shown = await ids();
  assert.ok(shown.length > 50);
  assert.equal(new Set(shown).size, shown.length, 'no item twice');
});

test('import status: one question at a time, and its answers stay in order', async t => {
  const { page } = await unlocked(t, { hold: true });
  await startImport(page, 'later.zip');
  await page.until("document.getElementById('import-state').textContent === 'Importing...'", 'the running import');
  await page.js(() => {
    window.states = [];
    new MutationObserver(() => window.states.push(document.getElementById('import-state').textContent))
      .observe(document.getElementById('import-state'), { childList: true });
  });
  await page.hold('/api/import/status', 'slow');
  await page.waits('slow');
  await sleep(2500);
  assert.equal(await page.asked('/api/import/status'), 1, 'no second question before the answer');
  await page.click('#import-cancel');
  await sleep(1500);
  await page.release('slow');
  await page.until("document.getElementById('import-state').textContent === 'Import cancelled'", 'the cancelled import');
  await sleep(1500);
  const states = await page.js('window.states');
  assert.equal(states.indexOf('Import cancelled'), states.length - 1, 'nothing older after it');
});

test('import status: a failed answer right after Start does not leave the page on "Starting..."', async t => {
  const { page, release } = await unlocked(t, { hold: true });
  await page.hold('/api/import/status', 'first', { ok: false, error: 'TEST ONLY' });
  await page.go('import'); // this asks too, and must not go on asking when there is no import
  await page.release('first');
  await sleep(2500);
  const asked = await page.asked('/api/import/status');
  await sleep(1500);
  assert.equal(await page.asked('/api/import/status'), asked, 'no import, no more questions');

  await page.hold('/api/import/status', 'one', { ok: false, error: 'TEST ONLY' });
  await page.hold('/api/import/status', 'two', { ok: false, error: 'TEST ONLY' });
  await page.source('google-takeout');
  await page.js("document.getElementById('import-path').focus()");
  await page.type(join(dir, 'later.zip'));
  await page.click('#import-start');
  for (const name of ['one', 'two']) {
    await page.waits(name);
    assert.equal(await page.text('#import-state'), 'Starting...');
    await page.release(name);
  }
  await page.until("document.getElementById('import-state').textContent === 'Importing...'", 'the running import');
  release();
  await page.until("document.getElementById('import-state').textContent === 'Import finished'", 'the import');
});

test('setup, step 6: the same sources, and a failed status answer does not stop the questions', async t => {
  // Between two pages none is open. On a slow computer 300 ms are too short for that, so: the time of the real app.
  const { page, release, server } = await unlocked(t, { hold: true, closeGraceMs: DEFAULT_CLOSE_GRACE_MS });
  await page.js("location.assign('/setup')");
  await page.until("document.querySelectorAll('#import-source option').length > 1", 'the sources');
  await page.js("document.getElementById('unlock-pass').focus()");
  await page.type(DEMO_PASSPHRASE);
  await page.enter();
  await page.until("document.getElementById('unlock-banner').hidden", 'unlocked');
  await page.click('[data-step="6"]');
  assert.deepEqual(await page.js("[...document.getElementById('import-source').options].slice(1).map(option => option.value)"), importSources.map(source => source.id));
  await page.js("document.getElementById('import-path').focus()");
  await page.type(join(dir, 'later.zip'));
  await page.click('#import-start');
  assert.equal(await page.text('#step6-status'), 'Choose where the file comes from.');
  await page.source('google-takeout');
  assert.match(await page.text('#import-how'), /Open takeout\.google\.com[^]*BackThought reads: Mail/u);
  await until(() => server.children.running === 0, 'the list of people');
  await page.hold('/api/import/status', 'one', { ok: false }, 500);
  await page.click('#import-start');
  await page.waits('one');
  await page.release('one');
  await page.until("/^Importing/.test(document.getElementById('step6-status').textContent)", 'the running import');
  release();
  await page.until("/^Import finished/.test(document.getElementById('step6-status').textContent)", 'the import');
  assert.match(await page.text('#import-summary'), /Items added\s+2\s/u);
});

test('A-79: "Open BackThought" in the setup opens the app without the passphrase again; a reload asks for it', async t => {
  const { page } = await unlocked(t, { closeGraceMs: DEFAULT_CLOSE_GRACE_MS });
  await page.js("location.assign('/setup')");
  await page.until("document.querySelector('#open-app:not([hidden])') !== null", 'the setup');
  await page.js("document.getElementById('unlock-pass').focus()");
  await page.type(DEMO_PASSPHRASE);
  await page.enter();
  await page.until("document.getElementById('unlock-banner').hidden", 'unlocked');
  await page.click('[data-step="6"]');
  await page.click('#open-app a');
  await page.until("location.pathname === '/app' && document.getElementById('shell')?.hidden === false", 'the app page, open');
  await page.search('minutes');
  assert.ok((await page.titles()).length > 0);
  // The page that leaves locks itself too: its mark tells it from the new one.
  await page.js("window.leaving = true; location.reload()");
  await page.until("!window.leaving && document.readyState === 'complete' && document.getElementById('shell')?.hidden === true && !document.getElementById('unlock').disabled", 'the lock screen');
  assertEmpty(await lockedText(page));
});

test('import: the source is chosen by hand, shows its steps, and goes to the command', async t => {
  const { page } = await unlocked(t);
  await page.go('import');
  assert.equal(await page.js("document.getElementById('import-source').value"), '', 'nothing is chosen for the person');
  assert.equal(await page.text('#import-steps'), '');
  await page.hold('/none', 'none');
  await page.js("document.getElementById('import-path').focus()");
  await page.type(join(dir, 'later.zip'));
  await page.click('#import-start');
  assert.equal(await page.asked('/api/import'), 0, 'no import without a source');
  for (const { id, steps, files } of importSources) {
    await page.source(id);
    assert.deepEqual(await page.js("[...document.querySelectorAll('#import-steps li')].map(step => step.textContent)"), steps);
    assert.ok((await page.text('#import-files')).includes(files));
  }
  // The wrong source for this file: nothing in it is read, and the page says so.
  await page.source('backthought-records');
  await page.click('#import-start');
  await page.until("document.getElementById('import-state').textContent === 'Import finished'", 'the import');
  assert.equal((await page.lastSent('/api/import')).source, 'backthought-records');
  assert.match(await page.text('#import-note'), /Nothing in this file could be imported/u);
  assert.equal(await page.shows('#import-see'), false);
  await page.click('#lock');
  assert.equal(await page.js("document.getElementById('import-source').value + document.getElementById('import-steps').textContent"), '');
  assertQuiet(page);
});

test('A-80: a chat is found under "AI chats", and the chats of the wrong app are refused with the reason', async t => {
  const { page } = await unlocked(t);
  const zip = join(dir, 'chats.zip');
  await writeZipArchive(zip, [{ path: 'conversations.json', data: Buffer.from(JSON.stringify([{ uuid: 'c-1', name: 'Fence repair', created_at: '2025-03-04T10:00:00Z',
    chat_messages: [{ sender: 'human', text: 'How do I fix a <b>thornwick</b> fence?' }, { sender: 'assistant', text: 'Replace the post.' }] }])) }]);
  const load = async source => {
    await page.go('import');
    await page.source(source);
    await page.js("document.getElementById('import-path').value = ''; document.getElementById('import-path').focus()");
    await page.type(zip);
    await page.click('#import-start');
    await page.until("document.getElementById('import-state').textContent === 'Import finished'", 'the import');
  };
  await load('chatgpt-chats');
  assert.match(await page.text('#import-note'), /comes from another app/u);
  await load('claude-chats');
  await page.until("!/another app/u.test(document.getElementById('import-note').textContent)", 'the second import');
  await page.go('timeline');
  await page.only('AI chats');
  assert.deepEqual(await page.titles(), ['Fence repair']);
  await page.openItem('Fence repair');
  assert.match(await page.text('#reader'), /You: How do I fix a <b>thornwick<\/b> fence\?[^]*Claude: Replace the post\./u);
});

test('sensitive records are hidden until the person shows them, and hidden again after a lock', async t => {
  const { page } = await unlocked(t);
  const zip = join(dir, 'levels.zip');
  await writeZipArchive(zip, [{ path: 'backthought-records/v1/notes/a.jsonl', data: Buffer.from(['personal', 'secret', 'child', 'clinical'].map(sensitivity =>
    JSON.stringify({ v: 1, id: sensitivity, title: `Note ${sensitivity}`, time: '2025-02-03', text: 'velmoridge', sensitivity }))
    .concat(JSON.stringify({ v: 1, id: 'undated', title: 'Note undated', text: 'quarnell', sensitivity: 'secret' })).join('\n')) }]);
  await page.go('import');
  await page.source('backthought-records');
  await page.js("document.getElementById('import-path').focus()");
  await page.type(zip);
  await page.click('#import-start');
  await page.until("document.getElementById('import-state').textContent === 'Import finished'", 'the import');
  const hidden = async () => [await page.js("document.getElementById('hide-sensitive').getAttribute('aria-checked')"), await page.titles()];
  const all = ['Note child', 'Note clinical', 'Note personal', 'Note secret'];
  await page.go('search');
  await page.search('velmoridge');
  assert.deepEqual(await hidden(), ['true', ['Note personal']]);
  assert.equal(await page.text('#search-hidden'), 'Some sensitive records are hidden.');
  await page.go('timeline');
  await page.only('Notes');
  assert.deepEqual(await hidden(), ['true', ['Note personal']]);
  assert.equal(await page.shows('#timeline-hidden'), true);
  await page.click('#hide-sensitive');
  await sleep(50);
  await page.until("!document.querySelector('.list:not([hidden]) .busy')", 'the timeline');
  assert.deepEqual((await page.titles()).sort(), all);
  assert.equal(await page.shows('#timeline-hidden'), false);
  await page.go('search');
  await page.searched();
  assert.deepEqual((await page.titles()).sort(), all);
  assert.equal(await page.shows('#search-hidden'), false);
  // An open item closes at once. This one has no date, so no list would show that it is gone.
  await page.search('quarnell');
  await page.openItem('Note undated');
  assert.match(await page.text('#reader'), /quarnell/u);
  await page.click('#hide-sensitive');
  assert.doesNotMatch(await page.text('#reader'), /quarnell|undated/u);
  await page.searched();
  assert.deepEqual(await hidden(), ['true', []]);
  await page.click('#hide-sensitive');
  await page.searched();
  await page.click('#lock');
  await page.unlock(DEMO_PASSPHRASE);
  await page.search('velmoridge');
  assert.deepEqual(await hidden(), ['true', ['Note personal']]);
  await page.search('kitchen');
  assert.equal(await page.shows('#search-hidden'), false, 'nothing hidden for these words');
  assertQuiet(page);
});

test('lock screen: a new vault beside the first one, and back again', async t => {
  const first = join(dir, 'pointer-first');
  cpSync(join(dir, 'vault'), first, { recursive: true });
  writeHomePointer(first, env); // the temporary user folder of this test
  const { page } = await start(t, { vault: undefined, closeGraceMs: DEFAULT_CLOSE_GRACE_MS }); // it goes to another page
  await page.click('#other-vault summary');
  await page.until("document.getElementById('other-current').textContent !== ''", 'the folder now');
  assert.ok((await page.text('#other-current')).includes(first));
  const type = async (id, text) => {
    await page.js(id => { document.getElementById(id).value = ''; document.getElementById(id).focus(); }, id);
    await page.type(text);
  };
  await type('other-path', first);
  await page.click('#other-new');
  await page.until("document.getElementById('other-error').textContent !== ''", 'the refusal');
  assert.match(await page.text('#other-error'), /using now/u);

  const second = join(dir, 'pointer-second');
  await type('other-path', second);
  await page.click('#other-new');
  await page.until("location.pathname === '/setup' && !document.getElementById('earlier-vault')?.hidden", 'the setup');
  assert.ok((await page.text('#earlier-text')).includes(first));
  await page.click('[data-step="3"]');
  await type('init-pass', 'TEST ONLY the second vault');
  await type('init-pass-confirm', 'TEST ONLY the second vault');
  await page.click('#init-submit');
  await page.until("!document.getElementById('recovery-display-box').hidden", 'the recovery key', 30_000);
  const groups = (await page.text('#recovery-key-value')).trim().slice(2).split('-');
  await page.click('#recovery-written-btn');
  assert.equal(readHomePointer(env), first);
  await page.js(groups => { for (const input of document.querySelectorAll('#groups-inputs input')) input.value = groups[input.dataset.groupIndex - 1]; }, groups);
  await page.click('#groups-submit');
  await page.until("!document.getElementById('lock-done-box').hidden", 'the confirmed key');
  assert.equal(await page.shows('#earlier-vault'), false);
  assert.equal(readHomePointer(env), second);

  await page.js("location.assign('/app')");
  // The last step of the script's start. A click before it goes to the browser's own form, which only loads the page again.
  await page.until("location.pathname === '/app' && document.activeElement?.id === 'passphrase'", 'the app');
  await page.click('#other-vault summary');
  await type('other-path', first);
  await page.click('#other-open');
  await page.until("/Enter the passphrase of the vault in/.test(document.getElementById('gate-text').textContent)", 'the first vault');
  assert.equal(readHomePointer(env), first);
  await page.unlock(DEMO_PASSPHRASE);
  await page.search('kitchen');
  assert.ok((await page.titles()).length > 0);
  page.problems.splice(0, Infinity, ...page.problems.filter(problem => !problem.startsWith('[DOM] Password forms'))); // a hint about the setup
  assertQuiet(page);
});

test('lock screen: a late answer about another vault changes nothing, and the buttons come back', async t => {
  const first = join(dir, 'late-first');
  const second = join(dir, 'late-second');
  for (const home of [first, second]) cpSync(join(dir, 'vault'), home, { recursive: true });
  writeHomePointer(first, env); // the temporary user folder of this test
  const { page } = await start(t, { vault: undefined });
  const disabled = () => page.js("['other-open', 'other-new', 'unlock'].map(id => document.getElementById(id).disabled)");
  await page.hold('/api/state', 'state');
  await page.click('#other-vault summary');
  await page.waits('state');
  await page.js("document.getElementById('other-path').focus()");
  await page.type(second);
  await page.hold('/api/vault/use', 'use');
  await page.click('#other-open');
  await page.waits('use');
  assert.deepEqual(await disabled(), [true, true, true]);
  // Another tab changes the vault before this answer arrives. The success is then about a vault that is not in use.
  await page.js("new BroadcastChannel('backthought').postMessage('locked')");
  await sleep(200);
  await page.release('use');
  assert.deepEqual(await disabled(), [false, false, false]);
  assert.doesNotMatch(await page.text('#gate-text'), /late-second/u);
  await page.release('state');
  assert.equal(await page.text('#other-current'), '');
  await page.click('#other-vault summary');
  await page.until("document.getElementById('other-current').textContent !== ''", 'the folder now');
  assert.ok((await page.text('#other-current')).includes(second), 'what the server uses now');
  assertQuiet(page);
});

test('import status: when there is no import any more, the questions stop', async t => {
  const { page } = await unlocked(t, { hold: true });
  await startImport(page, 'later.zip');
  await page.until("document.getElementById('import-state').textContent === 'Importing...'", 'the running import');
  await page.hold('/api/import/status', 'none', { ok: true, job: null });
  await page.waits('none');
  await page.release('none');
  const asked = await page.asked('/api/import/status');
  await sleep(2500);
  assert.equal(await page.asked('/api/import/status'), asked, 'the questions stopped');
  assert.equal(await page.shows('#import-result'), false);
});

test('import status: a lock while "Cancel" waits for its answer ends the questions', async t => {
  const { page } = await unlocked(t, { hold: true });
  await startImport(page, 'later.zip');
  await page.until("document.getElementById('import-state').textContent === 'Importing...'", 'the running import');
  await page.hold('/api/import/cancel', 'cancel');
  await page.click('#import-cancel');
  await page.waits('cancel');
  await page.click('#lock');
  await sleep(300);
  const asked = await page.asked('/api/import/status');
  await page.release('cancel');
  await sleep(1500);
  assert.equal(await page.asked('/api/import/status'), asked);
  assert.equal(await page.js("document.getElementById('import-state').textContent + document.getElementById('import-summary').textContent"), '');
});

/** Choose a preset at a given time; what the page asks the search for then. */
async function choosing(t) {
  const { page } = await unlocked(t);
  await page.search('kitchen');
  await page.hold('/none', 'none');
  const choose = async (preset, now) => {
    await page.js((preset, now) => {
      const Real = window.RealDate ??= window.Date;
      window.Date = now ? class extends Real {
        constructor(...parts) { super(...(parts.length ? parts : [now])); }
        static now() { return Real.parse(now); }
      } : Real;
      const select = document.querySelector('.tools select');
      select.value = preset;
      select.dispatchEvent(new Event('change'));
    }, preset, now);
    await sleep(100);
    await page.searched();
    const { from, until: end } = await page.lastSent('/api/search');
    return [from, end];
  };
  return { page, choose };
}

test('dates: the past days are calendar days that end today', async t => {
  const { choose } = await choosing(t);
  // Half an hour after midnight on March 20. The 30 days hold the change to daylight saving time on March 8.
  assert.deepEqual(await choose('30', '2026-03-20T05:30:00.000Z'), ['2026-02-19T06:00:00.000Z', '2026-03-21T05:00:00.000Z']);
  assert.deepEqual(await choose('365', '2026-11-11T05:30:00.000Z'), ['2025-11-11T06:00:00.000Z', '2026-11-11T06:00:00.000Z']);
});

test('dates: "Choose dates..." without days searches again without the old limit', async t => {
  const { page, choose } = await choosing(t);
  await choose('30');
  const searches = await page.asked('/api/search');
  assert.deepEqual(await choose('own'), [undefined, undefined], 'the old limit is gone');
  assert.equal(await page.asked('/api/search'), searches + 1);
});

test('dates: a year over 9999 gives a sentence', async t => {
  const { page } = await unlocked(t);
  await page.search('kitchen');
  await page.days('12026-01-01', '');
  assert.match(await page.text('#search-results'), /Use a year up to 9999\./u);
  await page.days('', '9999-12-31');
  assert.ok((await page.titles()).length > 5);
  assertQuiet(page);
});

/** A records file with one made-up note, changed an hour ago. */
async function note(folder, name, title) {
  const path = join(folder, name);
  await writeZipArchive(path, [{ path: 'backthought-records/v1/notes/made-up.jsonl', compression: 'deflate',
    data: Buffer.from(`${JSON.stringify({ v: 1, id: 'note-1', title, text: `About the ${title}.`, time: '2026-12-31T10:00:00Z' })}\n`, 'utf8') }]);
  utimesSync(path, Date.now() / 1000 - 3600, Date.now() / 1000 - 3600);
}
const dropTimes = { lookMs: 200, settleMs: 300, quietMs: 500 };

test('the drop folder: turn it on, save a file, and see it in the timeline without a reload', async t => {
  const { page, server } = await unlocked(t, { dropTimes });
  await page.go('timeline');
  await page.go('import');
  await page.until("!document.getElementById('drop-switch').disabled", 'the state');
  assert.deepEqual([await page.text('#drop-switch'), await page.shows('#drop-path'), await page.shows('#drop-look')], ['Turn on', false, false]);
  await page.click('#drop-switch');
  await page.until("document.getElementById('drop-switch').textContent === 'Turn off'", 'on');
  assert.equal(await page.js('document.activeElement.id'), 'drop-switch');
  const folder = await page.text('#drop-path');
  assert.ok(folder.startsWith(dir) && folder.endsWith('-drop'), folder);
  assert.match(await page.text('#drop'), /are not encrypted, also after the import/u);
  writeFileSync(join(folder, 'list.txt'), 'made up');
  await note(folder, 'lantern\u202egpj.zip', 'paper lantern');
  await page.until("document.querySelector('#drop-files li')", 'the result');
  assert.match(await page.text('#drop-files'), /^lanterngpj\.zip\n.*Imported: 1 added, 0 already there, 0 skipped\.$/u);
  await page.until("document.getElementById('drop-state').textContent === '1 other file is not a .zip file.'", 'the other file');
  assert.equal(await page.shows('#import-result'), false, 'it is not shown as an import of the form');
  for (const width of [1280, 360]) {
    await page.size(width, 740);
    assert.equal(await page.js('document.documentElement.scrollWidth <= innerWidth'), true, String(width));
  }
  await page.size(1280, 800);
  await page.go('timeline');
  await until(async () => (await page.titles())[0] === 'paper lantern', 'the note in the timeline');

  await page.click('#lock');
  await page.until("!document.getElementById('gate').hidden", 'the lock');
  assert.doesNotMatch(await page.js("document.getElementById('drop').textContent"), /-drop|lantern/u);
  await page.unlock(DEMO_PASSPHRASE);
  await page.go('import');
  await page.until("document.getElementById('drop-switch').textContent === 'Turn off' && !document.getElementById('drop-switch').disabled", 'still on');
  await page.click('#drop-switch');
  await page.until("document.getElementById('drop-switch').textContent === 'Turn on'", 'off');
  assert.deepEqual([await page.shows('#drop-path'), existsSync(join(folder, 'Imported')), server.passphrase.has()], [false, true, true]);
  assertQuiet(page);
});

test('a search and a timeline that an automatic import refused come by themselves, without the focus; Stop import pauses', async t => {
  const { page, release } = await unlocked(t, { hold: true, dropTimes });
  await page.go('import');
  await page.until("!document.getElementById('drop-switch').disabled", 'the state');
  await page.click('#drop-switch');
  await page.until("document.getElementById('drop-switch').textContent === 'Turn off'", 'on');
  const folder = await page.text('#drop-path');
  await note(folder, 'lantern.zip', 'paper lantern');
  await page.until("/^Importing lantern\\.zip/u.test(document.getElementById('drop-state').textContent)", 'the import');
  assert.equal(await page.js("document.getElementById('import-start').disabled"), true);
  await page.click('#drop-stop');
  await page.until("/^Paused\\. You stopped the import\\./u.test(document.getElementById('drop-state').textContent)", 'the pause');
  await page.until("document.getElementById('drop-stop').hidden", 'the end of the stop');
  assert.equal(await page.js('document.activeElement.id'), 'drop-look', 'the focus does not get lost with the button');
  assert.ok(existsSync(join(folder, 'lantern.zip')));
  await page.click('#drop-look');
  await page.until("/^Importing/u.test(document.getElementById('drop-state').textContent)", 'the import again');

  await page.go('timeline');
  await page.until("/Import running/u.test(document.getElementById('timeline-days').textContent)", 'the refused timeline');
  await page.go('search');
  await page.js("document.getElementById('query').focus()");
  await page.type('lantern');
  await page.enter();
  await page.until("/Import running/u.test(document.getElementById('search-results').textContent)", 'the refused search');
  await page.js("document.getElementById('lock').focus()");
  await page.hold('/api/search', 'again');
  release();
  await page.release('again');
  await until(async () => (await page.titles()).includes('paper lantern'), 'the search again');
  assert.equal(await page.js('document.activeElement.id'), 'lock');
  const asked = await page.js("window.sent.filter(([url]) => url === '/api/search').map(([, body]) => JSON.parse(body).auto)");
  assert.deepEqual(asked, [true], 'once, and not as a sign of use');
  await page.go('timeline');
  await until(async () => (await page.titles())[0] === 'paper lantern', 'the timeline again');
  assertQuiet(page);
});

test('a refused next page of the timeline comes by itself and leaves the focus and the place in the list', async t => {
  const { page, release } = await unlocked(t, { hold: true, dropTimes });
  await page.go('timeline');
  await page.go('import');
  await page.until("!document.getElementById('drop-switch').disabled", 'the state');
  await page.click('#drop-switch');
  await page.until("document.getElementById('drop-switch').textContent === 'Turn off'", 'on');
  await note(await page.text('#drop-path'), 'lantern.zip', 'paper lantern');
  await page.until("/^Importing/u.test(document.getElementById('drop-state').textContent)", 'the import');
  await page.go('timeline');
  await page.click('#timeline-more');
  await page.until("/An import is running/u.test(document.getElementById('timeline-status').textContent)", 'the refusal');
  const place = () => page.js('[document.activeElement.dataset.item, Math.round(document.activeElement.getBoundingClientRect().top)]');
  await page.js("document.querySelectorAll('#timeline-view .entry')[20].focus()");
  const before = await place();
  assert.ok(before[0]);
  release();
  await until(async () => (await page.titles()).length > 50, 'the next page');
  const now = await place();
  assert.equal(now[0], before[0]);
  assert.ok(Math.abs(now[1] - before[1]) <= 2, `${before} ${now}`);
  assertQuiet(page);
});

test('the drop folder cannot be turned on: the alert is not said again when its text is the same', async t => {
  const { page, server } = await unlocked(t, { dropTimes });
  await page.go('import');
  await page.until("!document.getElementById('drop-switch').disabled", 'the state');
  writeFileSync((await page.js("fetch('/api/drop', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pageId: '0'.repeat(32) }) }).then(answer => answer.json())")).path, 'made up');
  await page.click('#drop-switch');
  await page.until("/There is a file where the drop folder should be/u.test(document.getElementById('drop-error').textContent)", 'the alert');
  await page.js("window.said = 0; new MutationObserver(() => { window.said++; }).observe(document.getElementById('drop-error'), { childList: true, characterData: true, subtree: true })");
  await page.hold('/api/drop/set', 'again');
  await page.click('#drop-switch');
  await page.release('again');
  await sleep(300);
  assert.equal(await page.js('window.said'), 0);
  assert.equal(server.passphrase.has(), true);
});

test('setup, step 6: an import from the drop folder is not shown as its own, and a refused start says why', async t => {
  const { page, release, server } = await unlocked(t, { hold: true, dropTimes, closeGraceMs: DEFAULT_CLOSE_GRACE_MS });
  await page.go('import');
  await page.until("!document.getElementById('drop-switch').disabled", 'the state');
  await page.click('#drop-switch');
  await page.until("document.getElementById('drop-switch').textContent === 'Turn off'", 'on');
  const folder = await page.text('#drop-path');
  await page.js("location.assign('/setup')");
  await page.until("document.querySelectorAll('#import-source option').length > 1", 'the sources');
  await page.js("document.getElementById('unlock-pass').focus()");
  await page.type(DEMO_PASSPHRASE);
  await page.enter();
  await page.until("document.getElementById('unlock-banner').hidden", 'unlocked');
  await page.click('[data-step="6"]');
  await until(() => server.children.running === 0, 'the list of people');
  await note(folder, 'lantern.zip', 'paper lantern');
  await until(() => server.children.hasProtectedRunning, 'the import');
  await page.js('pollImportStatus()');
  assert.deepEqual([await page.text('#step6-status'), await page.shows('#import-cancel')], ['', false]);
  await page.js("document.getElementById('import-path').focus()");
  await page.type(join(dir, 'later.zip'));
  await page.source('google-takeout');
  await page.click('#import-start');
  await page.until("/^Files from the drop folder are being imported/u.test(document.getElementById('step6-status').textContent)", 'the reason');
  release();
  await until(() => existsSync(join(folder, 'Imported', 'lantern.zip')), 'the end');
  await page.click('#import-start');
  await page.until("/^Import finished/u.test(document.getElementById('step6-status').textContent)", 'its own import');
  const own = await page.text('#import-summary');
  assert.match(own, /Items added\s+2\s/u);
  await note(folder, 'later.zip', 'paper lantern again');
  await until(() => existsSync(join(folder, 'Imported', 'later.zip')), 'the next one');
  await page.js('pollImportStatus()');
  assert.equal(await page.text('#import-summary'), own);
});
