// Pictures of the app page and the setup, from the synthetic demo vault: `node test/browser/pictures.mjs <folder>`.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, parse, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { IMPORT_SOURCES } from 'importers';
import { writeZipArchive } from 'importers/fixtures';
import { startWizard, writeHomePointer } from '../../dist/index.js';
import { DEMO_PASSPHRASE, makeDemoVault } from '../../../cli/test/fixtures/demo-vault.mjs';
import { makeWritableTree } from '../../../cli/test/helpers.mjs';
import { openBrowser, sleep } from './browser.mjs';

const CLI = fileURLToPath(new URL('../fixtures/held-import-cli.mjs', import.meta.url));
if (!process.argv[2]) throw new Error('Name the folder for the pictures.');
const out = resolve(process.argv[2]);
mkdirSync(out, { recursive: true });
// The import page shows a path, so the vault is in a folder that does not name the user.
const base = process.platform === 'win32' ? join(parse(homedir()).root, 'Users', 'Public', 'Documents') : tmpdir();
const dir = mkdtempSync(join(base, 'demo-'));
const user = join(dir, 'user');
const hold = join(dir, 'hold');
mkdirSync(user);
const env = { ...process.env, HOME: user, USERPROFILE: user, LOCALAPPDATA: user, XDG_CONFIG_HOME: user, XDG_DATA_HOME: user, TEST_IMPORT_HOLD: hold };

const importSources = IMPORT_SOURCES.map(({ id, label, steps, files }) => ({ id, label, steps, files }));

/** Synthetic web history, chat and records, one of them sensitive. */
function otherSources(path) {
  const at = Date.parse;
  const visit = (time, title, url) => ({ title, url, time_usec: at(time) * 1000 });
  const said = (time, name, content) => ({ sender_name: name, timestamp_ms: at(time), content });
  const line = value => JSON.stringify({ v: 1, ...value });
  const files = {
    'Takeout/Chrome/History.json': JSON.stringify({ 'Browser History': [
      visit('2026-12-29T19:12:00Z', 'How to oil an oak worktop', 'https://example.org/oak'), visit('2026-12-29T18:55:00Z', 'Grout colors compared', 'https://example.org/grout')] }),
    'your_facebook_activity/messages/inbox/nora_1/message_1.json': JSON.stringify({ participants: [{ name: 'Nora Fieldling' }, { name: 'Robin Example' }], title: 'Nora Fieldling', thread_path: 'inbox/nora_1',
      messages: [said('2026-12-29T17:20:00Z', 'Nora Fieldling', 'The kitchen looks great. Soup at six?'), said('2026-12-29T17:25:00Z', 'Robin Example', 'Yes, I will bring bread.')] }),
    'backthought-records/v1/calls/a.jsonl': line({ id: 'c1', title: 'Call with Oskar Venn', time: '2026-12-29T15:00:00Z', people: ['Oskar Venn'], text: 'The worktop comes on the 13th.' }),
    'backthought-records/v1/notes/a.jsonl': line({ id: 'n1', title: 'Results from the clinic', time: '2026-12-29', sensitivity: 'clinical', text: 'Everything is in order.' }),
  };
  return writeZipArchive(path, Object.entries(files).map(([name, text]) => ({ path: name, data: Buffer.from(text, 'utf8') })));
}

let browser;
/** Serve the app page or the setup, and picture it. */
async function serve(options, pictures) {
  const server = await startWizard({ cliEntry: CLI, env, importSources, ...options });
  const page = await browser.page();
  try {
    await page.open(server.url);
    await pictures(page, name => page.picture(join(out, `${name}.png`)));
  } finally {
    rmSync(hold, { force: true });
    await page.close();
    await server.close();
  }
}

try {
  browser = await openBrowser(); // before the change of the user folders, which it needs
  Object.assign(process.env, env);
  await makeDemoVault(dir);
  await serve({ page: 'app', vault: join(dir, 'vault') }, async (page, picture) => {
    await picture('01-unlock');
    await page.unlock(DEMO_PASSPHRASE);
    await page.search('kitchen');
    await page.openItem('Tile color');
    await picture('02-search-results');
    await page.search('zeppelin');
    await picture('03-search-no-results');
    await page.go('timeline');
    await page.openItem('Menu for the 24th');
    await picture('04-timeline');
    await page.go('search');
    await page.search('bread');
    await page.openItem('That bread recipe');
    await picture('05-reader');
    await page.search('dentist');
    await page.openItem('Home');
    await picture('05-reader-calendar');
    await page.search('minutes');
    await page.openItem('Minutes of all meetings');
    await picture('extra-cut-item');
    await page.size(900, 700);
    await picture('extra-search-900');
    await page.size(360, 740);
    await page.search('kitchen');
    await picture('07-search-360');
    await page.openItem('Tile color');
    await picture('08-open-item-360');
    await page.go('timeline');
    await page.js('scrollTo(0, 0)');
    await picture('extra-timeline-360');
    await page.go('import');
    await page.source('google-takeout');
    await picture('extra-import-360');

    await page.size(1280, 800);
    await page.source('');
    await picture('11-import-no-source');
    for (const { id } of importSources) {
      await page.source(id);
      await picture(`12-import-${id}`);
    }
    const add = async (name, source = 'google-takeout') => {
      await page.source(source);
      await page.js("document.getElementById('import-path').value = ''; document.getElementById('import-path').focus()");
      await page.type(join(dir, name));
      await page.click('#import-start');
    };
    writeFileSync(hold, '');
    await add('later.zip');
    await page.until("document.getElementById('import-state').textContent === 'Importing...'", 'the import');
    await page.click('#lock');
    await page.until("document.getElementById('gate-import').checkVisibility()", 'the note');
    await page.js('document.activeElement.blur()');
    await picture('09-locked-while-importing');
    await page.click('#gate-import-stop');
    await page.until("/has ended/.test(document.getElementById('gate-import').innerText)", 'the import');
    rmSync(hold);
    await page.unlock(DEMO_PASSPHRASE);
    await page.go('import');
    await add('later.zip');
    await page.until("document.getElementById('import-state').textContent === 'Import finished'", 'the import');
    await picture('06-import');
    await otherSources(join(dir, 'other.zip'));
    for (const source of ['google-takeout', 'facebook-messages', 'backthought-records']) {
      await page.js("document.getElementById('import-state').textContent = ''");
      await add('other.zip', source);
      await page.until("document.getElementById('import-state').textContent === 'Import finished'", 'the import');
    }
    await page.go('timeline');
    await page.openItem('Nora Fieldling, December 2026');
    await picture('15-timeline-new-sources');
    await page.click('#hide-sensitive');
    await page.until("/Results from the clinic/.test(document.getElementById('timeline-days').innerText)", 'the sensitive item');
    await picture('16-sensitive-shown');
  });
  writeHomePointer(join(dir, 'vault'), env); // in the temporary user folder
  await serve({ page: 'app' }, async (page, picture) => {
    await page.click('#other-vault summary');
    await sleep(400);
    await page.js("document.getElementById('other-path').focus()");
    await page.type(join(dir, 'second-vault'));
    await picture('13-another-vault');
    await page.click('#other-new');
    await page.until("location.pathname === '/setup' && !document.getElementById('earlier-vault')?.hidden", 'the setup');
    await picture('14-another-vault-setup');
  });
  await serve({ vault: join(dir, 'new-vault') }, async (page, picture) => {
    await sleep(500);
    await page.click('#run-check');
    await page.until("!document.getElementById('run-check').disabled", 'the machine check');
    await picture('10-setup-step-1');
    await page.size(360, 740);
    await picture('extra-setup-360');
  });
  await serve({ vault: join(dir, 'vault') }, async (page, picture) => {
    await sleep(500);
    for (const step of [4, 5, 6]) {
      await page.click(`[data-step="${step}"]`);
      await sleep(1500);
      await picture(`extra-setup-step-${step}`);
    }
  });
} finally {
  await browser?.close();
  makeWritableTree(dir);
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
