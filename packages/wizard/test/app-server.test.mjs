// D-28 part B: the server side of the app page. The page itself is tested in a browser (`test/browser`).
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { cpSync, readFileSync, readdirSync, rmSync, mkdirSync, mkdtempSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startWizard } from '../dist/index.js';
import { DEMO_PASSPHRASE, makeDemoVault } from '../../cli/test/fixtures/demo-vault.mjs';
import { makeWritableTree } from '../../cli/test/helpers.mjs';

const FAKE_CLI = fileURLToPath(new URL('./fixtures/fake-cli.mjs', import.meta.url));
const STATIC = fileURLToPath(new URL('../static/', import.meta.url));
const SECRET = Buffer.from(DEMO_PASSPHRASE, 'utf8');
let dir;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'backthought-app-server-'));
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
      res.on('end', () => done({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', fail);
    req.end(body);
  });
}

/** A signed-in page of a server whose commands are the stand-in CLI in `mode`. */
async function open(t, { mode = 'ok', ms = 20_000, ...options } = {}) {
  const server = await startWizard({ cliEntry: FAKE_CLI, page: 'app', vault: join(dir, 'vault'), ...options,
    env: { ...process.env, FAKE_CLI_MODE: mode, FAKE_CLI_MS: String(ms) } });
  t.after(() => server.close());
  const { port } = server;
  const host = `127.0.0.1:${port}`;
  const first = await http(port, 'GET', `/?token=${new URL(server.url).searchParams.get('token')}`, { Host: host });
  const headers = { Host: host, Origin: `http://${host}`, Cookie: first.headers['set-cookie'][0].split(';')[0], 'Content-Type': 'application/json' };
  const page = randomBytes(16).toString('hex');
  const post = async (path, payload = {}, pageId = page) => {
    const answer = await http(port, 'POST', path, headers, JSON.stringify({ ...payload, pageId }));
    return { ...answer, json: JSON.parse(answer.body) };
  };
  const close = (pageId = page) => http(port, 'POST', '/api/close', { ...headers, 'Content-Type': 'text/plain' }, pageId);
  /** A request whose page goes away before the answer, and without a close beacon. */
  const abandon = (path, payload, pageId = page) => {
    const req = request({ host: '127.0.0.1', port, method: 'POST', path, headers });
    req.on('error', () => {});
    req.end(JSON.stringify({ ...payload, pageId }));
    return () => req.destroy();
  };
  return { server, post, close, abandon, get: path => http(port, 'GET', path, headers), port, host };
}
const until = async (test, what) => {
  for (const end = Date.now() + 10_000; !test();) {
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await new Promise(done => { setTimeout(done, 20); });
  }
};

it('serves every file of the page with a strict policy and no caching, and only to its own browser session', async t => {
  const { get, post, port, host } = await open(t);
  assert.match((await get('/')).body, /<title>BackThought<\/title>/u);
  for (const path of ['/', '/app', '/setup', ...readdirSync(STATIC).filter(name => !name.endsWith('.html')).map(name => `/${name}`)]) {
    const { status, headers } = await get(path);
    assert.equal(status, 200, path);
    assert.equal(headers['cache-control'], 'no-store', path);
    assert.match(headers['content-security-policy'], /^default-src 'none'; script-src 'self'; style-src 'self';/u);
    assert.doesNotMatch(headers['content-security-policy'], /unsafe|https?:|\*/u);
    assert.equal((await http(port, 'GET', path, { Host: host })).status, 403, `${path} without the session`);
  }
  for (const path of ['/api/search', '/api/status', '/api/active']) assert.equal((await post(path)).headers['cache-control'], 'no-store');
});

it('the page puts text in with textContent only, and keeps nothing in the browser', () => {
  for (const name of ['app.js', 'app-parts.js', 'app-session.js']) {
    const code = readFileSync(join(STATIC, name), 'utf8');
    assert.doesNotMatch(code, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|DOMParser|srcdoc|createContextualFragment|eval\(|localStorage|sessionStorage|indexedDB|document\.cookie|console\.|window\.open/u, name);
  }
});

it('a locked server answers no read, and says nothing but that it is locked', async t => {
  const { post } = await open(t);
  for (const [path, payload] of [['/api/search', { query: 'kitchen' }], ['/api/timeline', {}], ['/api/show', { itemId: 'gmail:1' }]]) {
    const { status, json } = await post(path, payload);
    assert.equal(status, 401);
    assert.deepEqual(json, { ok: false, code: 'locked', error: 'BackThought is locked. Enter your passphrase to go on.' });
  }
  assert.deepEqual((await post('/api/status')).json, { ok: true, unlocked: false, importing: false, idleMs: 15 * 60_000, importJob: null });
  assert.deepEqual((await post('/api/active')).json, { ok: true, unlocked: false }, 'a sign of use does not unlock');
});

it('a lock stops a running read at once and answers it as locked', async t => {
  const { server, post } = await open(t, { mode: 'sleep' });
  server.passphrase.set(Buffer.from(SECRET));
  const read = post('/api/search', { query: 'kitchen' });
  await until(() => server.children.running === 1, 'the read');
  assert.equal((await post('/api/lock')).status, 200);
  assert.equal((await read).json.code, 'locked');
  assert.equal(server.children.running, 0);
});

it('a closed page stops its running read at once', async t => {
  const { server, post, close } = await open(t, { mode: 'sleep' });
  server.passphrase.set(Buffer.from(SECRET));
  const read = post('/api/search', { query: 'kitchen' }).catch(() => undefined);
  await until(() => server.children.running === 1, 'the read');
  assert.equal((await close()).status, 204);
  assert.equal(server.passphrase.has(), false);
  await until(() => server.children.running === 0, 'the end of the read');
  assert.notEqual((await read)?.json.ok, true);
});

it('one read runs at a time, and a newer search of the same page replaces the one that waits', async t => {
  const { server, post } = await open(t, { mode: 'sleep', ms: 700 });
  server.passphrase.set(Buffer.from(SECRET));
  const first = post('/api/search', { query: 'one' });
  await until(() => server.children.running === 1, 'the first search');
  const second = post('/api/search', { query: 'two' });
  await new Promise(done => { setTimeout(done, 100); });
  const third = post('/api/search', { query: 'three' });
  assert.equal((await second).json.code, 'replaced');
  assert.equal(server.children.running, 1);
  assert.notEqual((await first).json.code, 'replaced');
  assert.notEqual((await third).json.code, 'replaced');
});

it('a sign of use restarts the idle limit; without one the passphrase is wiped', async t => {
  const { server, post } = await open(t, { idleWipeMs: 1500 });
  server.passphrase.set(Buffer.from(SECRET));
  await new Promise(done => { setTimeout(done, 1000); });
  assert.equal((await post('/api/active')).json.unlocked, true);
  await new Promise(done => { setTimeout(done, 1000); });
  assert.equal((await post('/api/status')).json.unlocked, true, 'extended; and asking for the status does not extend it');
  await new Promise(done => { setTimeout(done, 900); });
  assert.equal((await post('/api/status')).json.unlocked, false);
});

const pause = ms => new Promise(done => { setTimeout(done, ms); });

for (const [name, how] of [['lock', ({ post }) => post('/api/lock')], ['close', ({ close }) => close()]]) {
  it(`a ${name} while a passphrase is checked wins: the vault stays locked`, async t => {
    const page = await open(t, { mode: 'sleep', ms: 800 });
    const unlock = page.post('/api/unlock', { passphrase: DEMO_PASSPHRASE });
    await until(() => page.server.children.running === 1, 'the check');
    await how(page); // nothing is held yet
    const { status, json } = await unlock;
    assert.deepEqual([status, json.code], [401, 'passphrase_required']);
    assert.equal(page.server.passphrase.has(), false);
  });
}

it('a lock while an unlock waits for a read wins too', async t => {
  const { server, post } = await open(t, { mode: 'sleep', ms: 800 });
  server.passphrase.set(Buffer.from(SECRET));
  const read = post('/api/search', { query: 'kitchen' });
  await until(() => server.children.running === 1, 'the read');
  const unlock = post('/api/unlock', { passphrase: DEMO_PASSPHRASE });
  await pause(100);
  await post('/api/lock');
  assert.equal((await unlock).json.code, 'passphrase_required');
  assert.equal((await read).json.code, 'locked');
  assert.equal(server.passphrase.has(), false);
});

for (const [path, payload] of [['init', { passphrase: 'one two', confirmPassphrase: 'one two' }],
  ['rekey', { currentPassphrase: 'one two', newPassphrase: 'three four', confirmNewPassphrase: 'three four' }]]) {
  it(`a lock while step 3 runs ${path}: the page still gets the only copy of the recovery key, but the vault stays locked`, async t => {
    const vault = join(dir, `vault-${path}`);
    cpSync(join(dir, 'vault'), vault, { recursive: true });
    const { server, post } = await open(t, { mode: 'sleep', ms: 800, vault });
    const step = post(`/api/step/3/${path}`, payload);
    await until(() => server.children.running === 1, path);
    await post('/api/lock');
    const { json } = await step;
    assert.equal(json.recoveryKey, 'TEST-ONLY');
    assert.equal(json.challengeIndices.length, 4);
    assert.equal(server.passphrase.has(), false);
  });
}

it('an import that waits for a read does not start after a lock, also when the vault is unlocked again meanwhile', async t => {
  const { server, post } = await open(t, { mode: 'sleep', ms: 3000 });
  server.passphrase.set(Buffer.from(SECRET));
  const read = post('/api/search', { query: 'kitchen' });
  await until(() => server.children.running === 1, 'the read');
  const start = post('/api/import', { path: join(dir, 'later.zip'), profile: 'me' });
  await pause(100);
  server.passphrase.wipe(); // the lock, and at once the next unlock
  server.passphrase.set(Buffer.from(SECRET));
  assert.equal((await start).json.code, 'passphrase_required');
  assert.equal((await read).json.code, 'locked');
  assert.equal(server.children.hasProtectedRunning, false);
});

it('an import that waits for a read does not start after its page went away', async t => {
  const { server, post, abandon } = await open(t, { mode: 'sleep', ms: 1000 });
  server.passphrase.set(Buffer.from(SECRET));
  const read = post('/api/search', { query: 'kitchen' });
  await until(() => server.children.running === 1, 'the read');
  const leave = abandon('/api/import', { path: join(dir, 'later.zip'), profile: 'me' });
  await pause(200);
  leave();
  await read;
  await pause(400);
  assert.equal(server.children.running, 0);
});

/** The setup page (the page of `open`), unlocked, that has just asked to go to the app page. */
async function leaving(t, options) {
  const h = await open(t, { mode: 'sleep', ms: 10, ...options });
  h.server.passphrase.set(Buffer.from(SECRET));
  assert.deepEqual((await h.post('/api/open-app')).json, { ok: true });
  const unlocked = async () => (await h.post('/api/status', {}, other())).json.unlocked;
  return { ...h, unlocked };
}
const other = () => randomBytes(16).toString('hex');
const NO_HANDOVER = { ok: false, code: 'no_handover' };

it('A-79: from the setup to the app page without the passphrase, once, in either order of leaving and arriving', async t => {
  for (const order of ['leave first', 'arrive first']) {
    const { post, close, unlocked } = await leaving(t);
    if (order === 'leave first') await close();
    const app = other();
    const { ok, profiles, state } = (await post('/api/arrive', {}, app)).json;
    assert.deepEqual([ok, profiles, state.stepsUnlocked], [true, [], true], order);
    if (order === 'arrive first') await close();
    assert.equal(await unlocked(), true, order);
    assert.deepEqual((await post('/api/arrive', {}, other())).json, NO_HANDOVER, `${order}: a second page does not get in`);
    assert.equal(await unlocked(), true, order);
    await close(app);
    assert.equal(await unlocked(), false, `${order}: the close of the app page locks`);
  }
});

it('A-79: a lock, the close of another page, or no app page in time ends the handover', async t => {
  const ends = {
    lock: ({ post }) => post('/api/lock', {}, other()),
    'another page closes': async ({ post, close }) => { const id = other(); await post('/api/status', {}, id); await close(id); },
    'nobody came': async ({ close, server }) => { await close(); await until(() => !server.passphrase.has(), 'the wipe'); },
  };
  for (const [name, end] of Object.entries(ends)) {
    const h = await leaving(t, { handoverMs: name === 'nobody came' ? 200 : 10_000 });
    await end(h);
    assert.deepEqual((await h.post('/api/arrive', {}, other())).json, NO_HANDOVER, name);
    assert.equal(await h.unlocked(), false, name);
  }
});

it('A-79: a handover that ran out leaves the setup page as it was, and its close locks again', async t => {
  const { post, close, unlocked } = await leaving(t, { handoverMs: 50 });
  await new Promise(done => { setTimeout(done, 200); });
  assert.equal(await unlocked(), true);
  assert.deepEqual((await post('/api/arrive', {}, other())).json, NO_HANDOVER);
  await close();
  assert.equal(await unlocked(), false);
});

it('A-79: the app page waits for what the setup still reads', async t => {
  const { post, close, server, unlocked } = await leaving(t, { ms: 400 });
  const list = post('/api/step/5/list');
  await until(() => server.children.running === 1, 'the list of people');
  assert.deepEqual((await post('/api/open-app')).json, { ok: true });
  const arrival = post('/api/arrive', {}, other());
  await close();
  assert.equal((await arrival).json.ok, true);
  await list;
  assert.equal(await unlocked(), true);
});

it('A-79: nothing stays unlocked when the setup is busy for too long, or the app page goes away', async t => {
  const busy = await leaving(t, { ms: 3000, handoverMs: 200 });
  void busy.post('/api/step/5/list').catch(() => {});
  await until(() => busy.server.children.running === 1, 'the list of people');
  assert.deepEqual((await busy.post('/api/arrive', {}, other())).json, NO_HANDOVER);
  assert.equal(busy.server.passphrase.has(), false);

  const gone = await leaving(t, { ms: 600 });
  const leave = gone.abandon('/api/arrive', {}, other());
  await until(() => gone.server.children.running === 1, 'the arrival');
  await gone.close();
  assert.equal(gone.server.passphrase.has(), true);
  leave();
  await until(() => !gone.server.passphrase.has(), 'the wipe');
});

it('A-79: no handover from a locked setup, and none for a page that only asks', async t => {
  const { post, server } = await open(t, { mode: 'sleep', ms: 10 });
  assert.deepEqual((await post('/api/open-app')).json, { ok: false });
  assert.deepEqual((await post('/api/arrive', {}, other())).json, NO_HANDOVER);
  server.passphrase.set(Buffer.from(SECRET));
  assert.deepEqual((await post('/api/arrive', {}, other())).json, NO_HANDOVER);
  assert.equal(server.passphrase.has(), true, 'the question alone does not lock the other pages');
});
