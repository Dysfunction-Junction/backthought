// A-81: the drop folder in the server, with the real commands and real vaults in temporary folders. All data is made up.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { writeZipArchive } from 'importers/fixtures';
import { DropFolder, startWizard, writeHomePointer, writeWizardProgress } from '../dist/index.js';
import { DEMO_PASSPHRASE, makeDemoVault } from '../../cli/test/fixtures/demo-vault.mjs';
import { makeWritableTree } from '../../cli/test/helpers.mjs';

const CLI = fileURLToPath(new URL('./fixtures/held-import-cli.mjs', import.meta.url));
const SECRET = Buffer.from(DEMO_PASSPHRASE, 'utf8');
let dir;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'backthought-drop-server-'));
  const user = join(dir, 'user');
  mkdirSync(user);
  for (const name of ['HOME', 'USERPROFILE', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']) process.env[name] = user;
  await makeDemoVault(dir);
});
after(() => {
  makeWritableTree(dir);
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

function http(port, method, path, headers, body = '') {
  return new Promise((done, fail) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => done({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') , headers: res.headers }));
    });
    req.on('error', fail);
    req.end(body);
  });
}
const sleep = ms => new Promise(done => { setTimeout(done, ms); });
const until = async (test, what) => {
  for (const end = Date.now() + 60_000; ;) {
    const value = await test();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(25);
  }
};

const record = (id, title, time = '2026-12-30T10:00:00Z') => ({ v: 1, id, title, text: `About ${title}.`, time });
/** A records file, changed `age` minutes ago. It comes into the folder with its last name and time in one step. */
async function put(folder, name, records, age = 60) {
  const path = join(folder, name);
  await writeZipArchive(`${path}.part`, [{ path: 'backthought-records/v1/notes/made-up.jsonl', compression: 'deflate',
    data: Buffer.from(records.map(each => `${JSON.stringify(each)}\n`).join(''), 'utf8') }]);
  const time = Date.now() / 1000 - age * 60;
  utimesSync(`${path}.part`, time, time);
  cpSync(`${path}.part`, path, { preserveTimestamps: true });
  rmSync(`${path}.part`);
}

let count = 0;
/**
 * A server for a copy of the demo vault, with one page. Unlocked, unless `locked`. `held`: every import waits for `release()`.
 * `saved`: started without a folder, so the page can change the vault.
 */
async function open(t, { held = false, locked = false, on = true, saved = false, ...options } = {}) {
  const own = join(dir, `t${++count}`);
  const home = join(own, 'vault');
  cpSync(join(dir, 'vault'), home, { recursive: true });
  const hold = join(own, 'hold');
  if (held) writeFileSync(hold, '');
  const release = () => rmSync(hold, { force: true });
  const env = { ...process.env, TEST_IMPORT_HOLD: hold, BACKTHOUGHT_HOME: '' };
  if (saved) writeHomePointer(home, env);
  const server = await startWizard({ cliEntry: CLI, page: 'app', ...(saved ? {} : { vault: home }), dropTimes: { lookMs: 100, settleMs: 150, quietMs: 300 }, ...options, env });
  t.after(async () => { release(); await server.close(); });
  const { port } = server;
  const host = `127.0.0.1:${port}`;
  const first = await http(port, 'GET', `/?token=${new URL(server.url).searchParams.get('token')}`, { Host: host });
  const headers = { Host: host, Origin: `http://${host}`, Cookie: first.headers['set-cookie'][0].split(';')[0], 'Content-Type': 'application/json' };
  const page = randomBytes(16).toString('hex');
  const post = async (path, payload = {}, pageId = page) => {
    const answer = await http(port, 'POST', path, headers, JSON.stringify({ ...payload, pageId }));
    return { status: answer.status, json: JSON.parse(answer.body) };
  };
  const unlock = () => server.passphrase.set(Buffer.from(SECRET));
  const folder = `${home}-drop`;
  const h = { server, home, folder, port, headers, page, post, unlock, release, hold: () => writeFileSync(hold, ''),
    close: () => http(port, 'POST', '/api/close', { ...headers, 'Content-Type': 'text/plain' }, page),
    drop: async () => (await post('/api/drop')).json,
    job: async () => JSON.parse((await http(port, 'GET', '/api/import/status', headers)).body),
    files: (sub = '') => (existsSync(join(folder, sub)) ? readdirSync(join(folder, sub)).filter(name => name.endsWith('.zip')).sort() : []),
    importing: () => until(() => server.children.hasProtectedRunning, 'an import') };
  await post('/api/status');
  if (!locked) unlock();
  if (on) assert.equal((await post('/api/drop/set', { on: true })).json.ok, true);
  return h;
}
/** No import begins. */
async function none(h) {
  for (let i = 0; i < 25; i++) {
    assert.equal(h.server.children.hasProtectedRunning, false, 'no import');
    await sleep(25);
  }
}
const gone = (h, name, sub = 'Imported') => until(() => h.files(sub).includes(name), `${name} in ${sub}`);

it('is off at first, and then leaves a folder with that name alone; on imports, off stops', async t => {
  const h = await open(t, { on: false });
  const { ok, on, path, results } = await h.drop();
  assert.deepEqual([ok, on, path, results, existsSync(h.folder)], [true, false, h.folder, [], false]);
  mkdirSync(h.folder);
  await put(h.folder, 'a.zip', [record('a', 'Lantern')]);
  await none(h);
  assert.deepEqual([h.files(), (await h.job()).job], [['a.zip'], null]);
  assert.equal((await h.post('/api/drop/set', { on: 'yes' })).status, 400);
  assert.equal((await h.post('/api/drop/set', { on: true })).json.on, true);
  await gone(h, 'a.zip');
  const state = await until(async () => { const now = await h.drop(); return now.results.length > 0 && now; }, 'the result');
  assert.deepEqual([state.results[0].name, state.results[0].added, state.current, state.jobId], ['a.zip', 1, null, null]);
  assert.equal((await h.post('/api/drop/set', { on: false })).json.on, false);
  await put(h.folder, 'b.zip', [record('b', 'Lantern')]);
  await none(h);
  assert.deepEqual(h.files(), ['b.zip']);
});

it('two files with the same record id: the newer file is the one that shows, whatever the names are', async t => {
  const h = await open(t, { on: false });
  mkdirSync(h.folder);
  await put(h.folder, 'a.zip', [record('same', 'Lantern newer')], 10);
  await put(h.folder, 'b.zip', [record('same', 'Lantern older')], 20);
  await h.post('/api/drop/set', { on: true });
  await gone(h, 'a.zip');
  await until(async () => (await h.drop()).current === null, 'the end');
  const { json } = await h.post('/api/search', { query: 'lantern' });
  assert.deepEqual(json.items.map(item => item.title), ['Lantern newer']);
});

it('the three endpoints refuse a wrong origin, no cookie, and a locked vault', async t => {
  const h = await open(t, { on: false, locked: true });
  for (const path of ['/api/drop', '/api/drop/set', '/api/drop/look']) {
    const body = JSON.stringify({ on: true, pageId: h.page });
    const locked = await h.post(path, { on: true });
    assert.equal(locked.status, 401, path);
    assert.doesNotMatch(JSON.stringify(locked.json), /drop|vault-/u);
    h.unlock();
    const { Cookie, ...noCookie } = h.headers;
    assert.ok(Cookie);
    assert.equal((await http(h.port, 'POST', path, noCookie, body)).status, 403, path);
    assert.equal((await http(h.port, 'POST', path, { ...h.headers, Origin: 'http://example.invalid' }, body)).status, 403, path);
    assert.equal((await http(h.port, 'POST', path, h.headers, JSON.stringify({ on: true }))).status, 400, `${path} without a page`);
    assert.notEqual((await http(h.port, 'GET', path, h.headers)).status, 200);
    h.server.passphrase.wipe();
  }
  assert.equal(existsSync(h.folder), false);
});

it('files that keep arriving, a page that asks for the state, and a search that it repeats do not extend the idle limit', async t => {
  for (const what of ['files', 'searches']) {
    const h = await open(t, { idleWipeMs: 5000 });
    const start = Date.now();
    let imports = false;
    for (let i = 0; h.server.passphrase.has(); i++) {
      assert.ok(Date.now() - start < 12_000, `${what}: it locks`);
      if (what === 'files') await put(h.folder, `f${i}.zip`, [record(`f${i}`, 'Lantern')]);
      else await h.post('/api/search', { query: 'lantern', auto: true });
      await h.drop();
      await sleep(150);
      imports ||= h.server.children.hasProtectedRunning;
    }
    assert.ok(Date.now() - start >= 4500, what);
    if (what === 'files') assert.ok(imports, 'an import ran meanwhile');
  }
});

it('a lock counts also when the vault is unlocked again before the file ends: the next look decides, not the old run', async t => {
  const h = await open(t, { held: true, dropTimes: { lookMs: 60_000, settleMs: 150, quietMs: 0 } });
  await put(h.folder, 'a.zip', [record('a', 'Lantern')], 20);
  await put(h.folder, 'b.zip', [record('b', 'Lantern')], 10);
  await h.post('/api/drop/look');
  await h.importing();
  h.server.passphrase.wipe();
  h.unlock();
  h.release();
  await gone(h, 'a.zip');
  await none(h);
  assert.deepEqual(h.files(), ['b.zip']);
});

it('no import begins when no page has been heard of for a while', async t => {
  const h = await open(t, { heartbeatIntervalMs: 100 });
  await sleep(300);
  await put(h.folder, 'a.zip', [record('a', 'Lantern')]);
  await none(h);
  await until(async () => { await h.drop(); return h.server.children.hasProtectedRunning; }, 'the import, when the page is back');
});

it('a stop that comes when the file is already imported still pauses the queue', async t => {
  const h = await open(t, { held: true });
  await put(h.folder, 'a.zip', [record('a', 'Lantern')], 20);
  await put(h.folder, 'b.zip', [record('b', 'Lantern')], 10);
  await h.importing();
  h.release();
  const { job } = await until(async () => { const all = await h.job(); return all.job.state === 'finalizing' && all; }, 'the last step');
  await h.post('/api/import/cancel', { jobId: job.jobId });
  await gone(h, 'a.zip');
  await none(h);
  assert.deepEqual([h.files(), (await h.drop()).paused], [['b.zip'], 'You stopped the import.']);
});

it('a lock while a file is imported lets it end, and starts no second one before the next unlock', async t => {
  const h = await open(t, { held: true });
  await put(h.folder, 'a.zip', [record('a', 'Lantern')], 20);
  await put(h.folder, 'b.zip', [record('b', 'Lantern')], 10);
  await h.importing();
  assert.equal((await h.job()).job.dropFolder, true);
  assert.equal((await h.drop()).current, 'a.zip');
  await h.post('/api/lock');
  h.release();
  await gone(h, 'a.zip');
  await none(h);
  assert.deepEqual(h.files(), ['b.zip']);
  assert.deepEqual(Object.keys((await h.job()).job).sort(), ['dropFolder', 'elapsedMs', 'jobId', 'profile', 'state'], 'no file name while locked');
  assert.equal((await h.post('/api/unlock', { passphrase: DEMO_PASSPHRASE })).json.ok, true);
  await gone(h, 'b.zip');
});

it('the last page that closes lets the file end, moves it, and starts no second one', async t => {
  const h = await open(t, { held: true, closeGraceMs: 50 });
  await put(h.folder, 'a.zip', [record('a', 'Lantern')], 20);
  await put(h.folder, 'b.zip', [record('b', 'Lantern')], 10);
  await h.importing();
  await h.close();
  h.release();
  await h.server.closed;
  assert.deepEqual([h.files(), h.files('Imported')], [['b.zip'], ['a.zip']]);
});

it('a stopped import leaves the file and pauses; "Look now" goes on', async t => {
  for (const where of ['unlocked', 'locked']) {
    const h = await open(t, { held: true });
    await put(h.folder, 'a.zip', [record('a', 'Lantern')], 20);
    await put(h.folder, 'b.zip', [record('b', 'Lantern')], 10);
    await h.importing();
    const { job } = await h.job();
    if (where === 'locked') await h.post('/api/lock');
    assert.equal((await h.post('/api/import/cancel', { jobId: job.jobId })).json.ok, true);
    await until(() => !h.server.children.hasProtectedRunning, 'the end');
    h.release();
    if (where === 'locked') h.unlock();
    await none(h);
    assert.deepEqual([h.files(), (await h.drop()).paused], [['a.zip', 'b.zip'], 'You stopped the import.'], where);
    await h.post('/api/drop/look');
    await gone(h, 'b.zip');
    assert.deepEqual(h.files('Imported'), ['a.zip', 'b.zip']);
  }
});

it('a cut off old zip and an unknown one go to Not imported with their reason, and the next file follows', async t => {
  const h = await open(t, { on: false });
  mkdirSync(h.folder);
  writeFileSync(join(h.folder, 'cut.zip'), 'PK\u0003\u0004 made up, and cut off');
  await writeZipArchive(join(h.folder, 'photo.zip'), [{ path: 'pictures/readme.txt', data: Buffer.from('made up'), compression: 'deflate' }]);
  const old = Date.now() / 1000 - 7200;
  for (const name of ['cut.zip', 'photo.zip']) utimesSync(join(h.folder, name), old, old);
  await put(h.folder, 'z.zip', [record('z', 'Lantern')]);
  await h.post('/api/drop/set', { on: true });
  await gone(h, 'z.zip');
  const { results } = await until(async () => { const now = await h.drop(); return now.results.length === 3 && now; }, 'the results');
  assert.deepEqual(h.files('Not imported'), ['cut.zip', 'photo.zip']);
  const reason = name => results.find(each => each.name === name).reason;
  assert.match(reason('cut.zip'), /\[(?:TRUNCATED_CENTRAL_DIRECTORY|INVALID_FORMAT)\]$/u);
  assert.match(reason('photo.zip'), /^BackThought does not know this file\./u);
});

it('a passphrase that is not right locks the vault, and the file stays', async t => {
  const h = await open(t, { on: false });
  await h.post('/api/drop/set', { on: true });
  h.server.passphrase.set(Buffer.from('not the passphrase'));
  await put(h.folder, 'a.zip', [record('a', 'Lantern')]);
  await until(() => !h.server.passphrase.has(), 'the lock');
  await none(h);
  assert.deepEqual([h.files(), h.files('Not imported')], [['a.zip'], []]);
});

it('an import waits for a read and for the quiet time after it; "Look now" skips only the quiet time', async t => {
  const h = await open(t, { dropTimes: { lookMs: 50, settleMs: 100, quietMs: 60_000 } });
  await put(h.folder, 'a.zip', [record('a', 'Lantern')]);
  await gone(h, 'a.zip'); // no read before it
  const search = h.post('/api/search', { query: 'kitchen' });
  await until(() => h.server.children.running === 1, 'the read');
  await put(h.folder, 'b.zip', [record('b', 'Lantern')]);
  await h.post('/api/drop/look');
  let reading = true;
  void search.then(() => { reading = false; });
  for (; reading; await sleep(10)) assert.equal(h.server.children.hasProtectedRunning, false, 'no import beside a read');
  assert.equal((await search).json.ok, true, 'the read was not stopped');
  await h.post('/api/drop/look');
  await gone(h, 'b.zip');
  await until(async () => (await h.drop()).current === null, 'the end');
  assert.equal((await h.post('/api/search', { query: 'kitchen' })).json.ok, true);
  await put(h.folder, 'c.zip', [record('c', 'Lantern')]);
  await none(h);
  assert.deepEqual(h.files(), ['c.zip']);
  await h.post('/api/drop/look');
  await gone(h, 'c.zip');
});

it('a read that an automatic import refused gets its time before the next file', async t => {
  const h = await open(t, { held: true, dropTimes: { lookMs: 50, settleMs: 100, quietMs: 60_000 } });
  await put(h.folder, 'a.zip', [record('a', 'Lantern')], 20);
  await put(h.folder, 'b.zip', [record('b', 'Lantern')], 10);
  await h.importing();
  const { json } = await h.post('/api/search', { query: 'kitchen' });
  assert.deepEqual([json.code, json.dropFolder], ['importing', true]);
  h.release();
  await gone(h, 'a.zip');
  await none(h);
  assert.deepEqual(h.files(), ['b.zip']);
});

it('a manual import answers as before, and an automatic one does not hide its result', async t => {
  const h = await open(t);
  const start = await h.post('/api/import', { path: join(dir, 'later.zip'), profile: 'me' });
  assert.equal(start.status, 202);
  const ended = async () => { const all = await h.job(); return all.job.state === 'succeeded' && all; };
  const manual = await until(ended, 'the manual import');
  assert.deepEqual([Object.keys(manual), 'dropFolder' in manual.job, manual.job.jobId, manual.job.summary.itemsAdded], [['ok', 'job'], false, start.json.jobId, 2]);
  await put(h.folder, 'a.zip', [record('a', 'Lantern')]);
  await gone(h, 'a.zip');
  const later = await until(ended, 'the automatic import');
  assert.deepEqual([later.job.dropFolder, later.earlierJob], [true, manual.job]);
});

it('nothing is imported while the setup hands over to the app page, or while the setup is not finished', async t => {
  const leaving = await open(t);
  assert.equal((await leaving.post('/api/open-app')).json.ok, true);
  await put(leaving.folder, 'a.zip', [record('a', 'Lantern')]);
  await none(leaving);

  const halfway = await open(t);
  writeWizardProgress(halfway.home, 4, true);
  await put(halfway.folder, 'a.zip', [record('a', 'Lantern')]);
  await halfway.post('/api/drop/look');
  await none(halfway);
  assert.match((await halfway.drop()).problem, /when the setup is finished/u);
  writeWizardProgress(halfway.home, 6, true);
  await gone(halfway, 'a.zip');
});

it('the way from the setup to the app page: imports begin right after the app page is in, or when the handover ran out', async t => {
  for (const how of ['the setup page closes first', 'the setup page stays open', 'nobody comes']) {
    const h = await open(t, { handoverMs: how === 'nobody comes' ? 500 : 60_000 });
    assert.equal((await h.post('/api/open-app')).json.ok, true);
    await put(h.folder, 'a.zip', [record('a', 'Lantern')]);
    if (how === 'the setup page closes first') await h.close();
    const app = randomBytes(16).toString('hex');
    if (how !== 'nobody comes') assert.equal((await h.post('/api/arrive', {}, app)).json.ok, true, how);
    await gone(h, 'a.zip');
    if (how === 'the setup page stays open') await h.close(); // it goes now, and does not lock the app page
    assert.equal(h.server.passphrase.has(), true, how);
  }
});

it('an unlock takes the pause away and looks at once, without the timer', async t => {
  const h = await open(t, { held: true, dropTimes: { lookMs: 60_000, settleMs: 150, quietMs: 0 } });
  await put(h.folder, 'a.zip', [record('a', 'Lantern')]);
  await h.post('/api/drop/look');
  await h.importing();
  await h.post('/api/import/cancel', { jobId: (await h.job()).job.jobId });
  await until(async () => (await h.drop()).current === null, 'the stop');
  h.release();
  assert.equal((await h.drop()).paused, 'You stopped the import.');
  await h.post('/api/lock');
  assert.equal((await h.post('/api/unlock', { passphrase: DEMO_PASSPHRASE })).json.ok, true);
  await gone(h, 'a.zip');
});

it('the app page that arrives from the setup looks at once, without the timer', async t => {
  const h = await open(t, { handoverMs: 60_000, dropTimes: { lookMs: 60_000, settleMs: 150, quietMs: 0 } });
  assert.equal((await h.post('/api/open-app')).json.ok, true);
  await put(h.folder, 'a.zip', [record('a', 'Lantern')]);
  await h.post('/api/drop/look'); // the handover stops this look and its second one, so the file is known and settled
  await none(h);
  assert.equal((await h.post('/api/arrive', {}, randomBytes(16).toString('hex'))).json.ok, true);
  await gone(h, 'a.zip');
});

it('no import begins while the recovery key is checked', async t => {
  const h = await open(t, { dropTimes: { lookMs: 5, settleMs: 20, quietMs: 0 } });
  const check = h.post('/api/step/3/verify-recovery', { recoveryKey: 'made up, and wrong' });
  let checking = true;
  void check.then(() => { checking = false; });
  await until(() => h.server.children.running === 1, 'the check');
  await put(h.folder, 'a.zip', [record('a', 'Lantern')]);
  // Two at once, and not "an import runs": one may begin after the check ended, before its answer is here.
  for (; checking; await sleep(5)) assert.ok(h.server.children.running < 2, 'no import beside the check');
  await gone(h, 'a.zip');
});

it('a read that waits for its turn comes before the next import', async t => {
  const h = await open(t, { dropTimes: { lookMs: 1, settleMs: 50, quietMs: 0 } });
  for (let i = 0; i < 3; i++) {
    const first = h.post('/api/search', { query: 'kitchen' });
    await until(() => h.server.children.running === 1, 'the first read');
    const second = h.post('/api/timeline');
    await put(h.folder, `a${i}.zip`, [record(`a${i}`, 'Lantern')]);
    assert.equal((await first).json.ok, true);
    const { json } = await second;
    assert.equal(json.ok, true, json.code);
    await gone(h, `a${i}.zip`);
    await until(async () => (await h.drop()).current === null, 'the end');
  }
});

it('a step that an automatic import refuses says why', async t => {
  const h = await open(t, { held: true });
  await put(h.folder, 'a.zip', [record('a', 'Lantern')]);
  await h.importing();
  const start = await h.post('/api/import', { path: join(dir, 'later.zip'), profile: 'me' });
  assert.deepEqual([start.status, start.json.code, start.json.error],
    [409, 'busy', 'Files from the drop folder are being imported. Wait until that is finished, then try again.']);
  await h.post('/api/lock');
  assert.doesNotMatch(JSON.stringify((await h.post('/api/unlock', { passphrase: DEMO_PASSPHRASE })).json), /drop folder/u);
});

it('a drop folder that becomes a link after the last look: the import does not start', async t => {
  const h = await open(t);
  const away = `${h.folder}-away`;
  const { run } = DropFolder.prototype;
  t.mock.method(DropFolder.prototype, 'run', function (mayStart) {
    return run.call(this, () => {
      if (!mayStart()) return false;
      renameSync(h.folder, away);
      symlinkSync(away, h.folder, 'junction');
      return true;
    });
  });
  await put(h.folder, 'a.zip', [record('a', 'Lantern')]);
  await until(() => existsSync(away), 'the link');
  await none(h);
  assert.deepEqual([(await h.job()).job, (await h.drop()).paused, existsSync(join(away, 'a.zip'))], [null, 'The import could not start.', true]);
});

it('the result of a manual import does not go along to another vault', async t => {
  const h = await open(t, { saved: true, on: false });
  await h.post('/api/import', { path: join(dir, 'later.zip'), profile: 'me' });
  await until(async () => (await h.job()).job.state === 'succeeded', 'the manual import');
  const other = join(h.home, '..', 'other');
  cpSync(join(dir, 'vault'), other, { recursive: true });
  await h.post('/api/lock');
  const moved = await until(async () => { const { json } = await h.post('/api/vault/use', { mode: 'open', path: other, acknowledgeCloudSync: true }); return json.code !== 'busy' && json; }, 'the other vault');
  assert.equal(moved.ok, true, moved.error);
  h.unlock();
  assert.equal((await h.post('/api/drop/set', { on: true })).json.ok, true);
  await put(`${other}-drop`, 'a.zip', [record('a', 'Lantern')]);
  const { job, earlierJob } = await until(async () => { const all = await h.job(); return all.job?.state === 'succeeded' && all; }, 'the automatic import');
  assert.deepEqual([job.dropFolder, earlierJob], [true, undefined]);
});

it('another vault does not take the files, and knows nothing of them', async t => {
  const h = await open(t, { saved: true, held: true });
  await put(h.folder, 'a.zip', [record('a', 'Lantern')]);
  await h.importing();
  await h.post('/api/lock');
  const other = join(h.home, '..', 'other');
  cpSync(join(dir, 'vault'), other, { recursive: true });
  writeFileSync(join(other, 'drop-folder.json'), '{"version":1,"on":true}');
  mkdirSync(`${other}-drop`);
  assert.equal((await h.post('/api/vault/use', { mode: 'open', path: other, acknowledgeCloudSync: true })).json.code, 'busy');
  h.release();
  await gone(h, 'a.zip');
  await put(h.folder, 'b.zip', [record('b', 'Lantern')]);
  const moved = await until(async () => { const { json } = await h.post('/api/vault/use', { mode: 'open', path: other, acknowledgeCloudSync: true }); return json.code !== 'busy' && json; }, 'the other vault');
  assert.equal(moved.ok, true, moved.error);
  assert.equal((await h.job()).job, null);
  h.unlock();
  await put(`${other}-drop`, 'c.zip', [record('c', 'Lantern')]);
  await until(() => existsSync(join(`${other}-drop`, 'Imported', 'c.zip')), 'the file of the other vault');
  const { path, results } = await until(async () => { const now = await h.drop(); return now.results.length > 0 && now; }, 'the result');
  assert.deepEqual([path, results.map(({ name }) => name), h.files()], [`${other}-drop`, ['c.zip'], ['b.zip']]);
});
