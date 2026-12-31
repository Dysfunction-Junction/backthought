// A-74: "Use another vault" on the lock screen. All folders, and the file that saves the home, are temporary.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { pointerPath, readHomePointer, startWizard, writeHomePointer } from '../dist/index.js';
import { makeWritableTree } from '../../cli/test/helpers.mjs';

const CLI = fileURLToPath(new URL('../../cli/bin/backthought.mjs', import.meta.url));
const FAKE_CLI = fileURLToPath(new URL('./fixtures/fake-cli.mjs', import.meta.url));
const PASS = 'TEST ONLY the first vault';
const OTHER_PASS = 'TEST ONLY the other vault';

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

function folders(t) {
  const dir = mkdtempSync(join(tmpdir(), 'backthought-other-'));
  t.after(() => {
    makeWritableTree(dir);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const user = join(dir, 'user');
  mkdirSync(user);
  const env = { ...process.env, BACKTHOUGHT_HOME: '', HOME: user, USERPROFILE: user, LOCALAPPDATA: user, XDG_CONFIG_HOME: user, XDG_DATA_HOME: user };
  assert.ok(pointerPath(env).startsWith(user), 'the saved home is in the temporary folder');
  return { dir, env, first: join(dir, 'first') };
}

async function open(t, options) {
  const server = await startWizard({ cliEntry: CLI, page: 'app', unlockBackoffBaseMs: 0, ...options });
  t.after(() => server.close());
  const host = `127.0.0.1:${server.port}`;
  const start = await http(server.port, 'GET', `/?token=${new URL(server.url).searchParams.get('token')}`, { Host: host });
  const headers = { Host: host, Origin: `http://${host}`, Cookie: start.headers['set-cookie'][0].split(';')[0], 'Content-Type': 'application/json' };
  const pageId = randomBytes(16).toString('hex');
  const post = async (path, payload = {}) => JSON.parse((await http(server.port, 'POST', path, headers, JSON.stringify({ ...payload, pageId }))).body);
  return { server, post, use: (mode, path, more) => post('/api/vault/use', { mode, path, ...more }), page: async () => (await http(server.port, 'GET', '/', headers)).body };
}

async function setUp(post, passphrase, confirm = true) {
  const made = await post('/api/step/3/init', { passphrase, confirmPassphrase: passphrase });
  assert.equal(made.ok, true, made.error);
  const groups = made.recoveryKey.slice(2).split('-');
  const answers = made.challengeIndices.map(index => groups[index - 1]);
  if (confirm) assert.equal((await post('/api/step/3/confirm-groups', { answers })).ok, true);
  return { answers, recoveryKey: made.recoveryKey };
}

const everyFile = folder => Object.fromEntries(readdirSync(folder, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
  .map(entry => join(entry.parentPath, entry.name)).sort().map(path => [relative(folder, path), readFileSync(path).toString('hex')]));

it('a new vault, the way back, and an existing vault: the first one keeps every byte, and the saved home changes only when the other one is ready', async t => {
  const { dir, env, first } = folders(t);
  let app = await open(t, { env });
  assert.equal((await app.post('/api/step/2', { path: first, acknowledgeCloudSync: true })).ok, true);
  await setUp(app.post, PASS);
  assert.equal(readHomePointer(env), first);
  const before = everyFile(first);
  const other = join(dir, 'other');

  // New: the setup of the other vault begins, and nothing of the first one stays in memory.
  assert.equal(app.server.passphrase.has(), true);
  assert.deepEqual(await app.use('new', `"${other}"`, { acknowledgeCloudSync: true }), { ok: true, home: other, setup: true });
  assert.equal(app.server.passphrase.has(), false);
  let state = await app.post('/api/state');
  assert.deepEqual([state.home, state.earlierHome, state.vaultExists, state.completedStep], [other, first, false, 2]);
  assert.match(await app.page(), /BackThought setup/u);
  assert.equal(readHomePointer(env), first);

  // Stopped halfway: the next start opens the first vault.
  await setUp(app.post, OTHER_PASS, false);
  assert.equal(readHomePointer(env), first);
  await app.server.close();
  app = await open(t, { env });
  assert.equal((await app.post('/api/state')).home, first);
  assert.equal((await app.post('/api/unlock', { passphrase: PASS })).ok, true);

  // Its recovery key was never confirmed, so opening it leads to the setup. The way back works.
  assert.deepEqual(await app.use('open', other, { acknowledgeCloudSync: true }), { ok: true, home: other, setup: true });
  assert.equal(readHomePointer(env), first);
  assert.deepEqual(await app.use('back'), { ok: true, home: first, setup: false });
  assert.equal((await app.post('/api/state')).earlierHome, null);
  assert.match((await app.use('back')).error, /no other vault to go back to/u);

  // A third one to the end: now it is the saved one.
  const third = join(dir, 'third');
  assert.equal((await app.use('new', third, { acknowledgeCloudSync: true })).ok, true);
  await setUp(app.post, OTHER_PASS);
  assert.equal(readHomePointer(env), third);
  state = await app.post('/api/state');
  assert.deepEqual([state.home, state.earlierHome, state.stepsUnlocked], [third, null, true]);

  // Back by opening it: ready at once, with its own passphrase only.
  assert.deepEqual(await app.use('open', first, { acknowledgeCloudSync: true }), { ok: true, home: first, setup: false });
  assert.equal(readHomePointer(env), first);
  assert.equal((await app.post('/api/unlock', { passphrase: OTHER_PASS })).code, 'wrong_passphrase');
  assert.equal((await app.post('/api/unlock', { passphrase: PASS })).ok, true);
  assert.deepEqual(everyFile(first), before);
});

it('the full recovery key also makes the other vault the saved one', async t => {
  const { dir, env, first } = folders(t);
  const app = await open(t, { env });
  await app.post('/api/step/2', { path: first, acknowledgeCloudSync: true });
  await setUp(app.post, PASS);
  const other = join(dir, 'other');
  await app.use('new', other, { acknowledgeCloudSync: true });
  const { recoveryKey } = await setUp(app.post, OTHER_PASS, false);
  assert.equal(readHomePointer(env), first);
  assert.equal((await app.post('/api/step/3/verify-recovery', { recoveryKey })).ok, true);
  assert.equal(readHomePointer(env), other);
});

it('refuses folders that must stay as they are, and changes nothing then', async t => {
  const { dir, env, first } = folders(t);
  const app = await open(t, { env, cliEntry: FAKE_CLI });
  assert.match((await app.use('new', join(dir, 'x'))).error, /Finish the setup of your first vault/u);
  mkdirSync(join(first, 'vault'), { recursive: true });
  writeFileSync(join(first, 'vault', 'VAULT.json'), '{}');
  assert.equal((await app.post('/api/step/2', { path: first, acknowledgeCloudSync: true })).ok, true);
  const full = join(dir, 'full');
  mkdirSync(full);
  writeFileSync(join(full, 'letter.txt'), 'TEST ONLY');
  const link = join(dir, 'link');
  symlinkSync(full, link, 'junction');
  const before = everyFile(dir);
  const cases = [
    ['new', full, /not empty/u], ['new', first, /using now/u], ['new', join(first, 'inside'), /inside the vault/u], ['new', dir, /around it/u],
    ['new', link, /through a link/u], ['new', join(link, 'deeper'), /through a link/u], ['new', join(full, 'letter.txt'), /is a file/u],
    ['open', full, /no BackThought vault/u], ['open', join(dir, 'missing'), /no BackThought vault/u], ['open', first, /using now/u],
    ['open', 'relative', /full path/u], ['open', '', /full path/u], ['open', undefined, /full path/u], ['new', '//server/share/x', /full path/u],
    ['new', 'a\nb', /full path/u], ['delete', full, /Choose what to do/u],
  ];
  for (const [mode, path, error] of cases) {
    const answer = await app.use(mode, path, { acknowledgeCloudSync: true });
    assert.equal(answer.ok, false, `${mode} ${path}`);
    assert.match(answer.error, error, `${mode} ${path}`);
  }
  assert.deepEqual(everyFile(dir), before);
  assert.equal(existsSync(join(dir, 'missing')), false);
  assert.equal((await app.post('/api/state')).home, first);
  assert.equal(readHomePointer(env), first);
});

it('asks before a folder that a cloud program copies, and refuses while BackThought was started for one folder', async t => {
  const { dir, env, first } = folders(t);
  mkdirSync(join(first, 'vault'), { recursive: true });
  writeFileSync(join(first, 'vault', 'VAULT.json'), '{}');
  writeHomePointer(first, env);
  const app = await open(t, { env: { ...env, OneDrive: join(dir, 'OneDrive') }, cliEntry: FAKE_CLI });
  const cloud = join(dir, 'OneDrive', 'other');
  const asked = await app.use('new', cloud);
  assert.deepEqual([asked.ok, asked.needsCloudAck, existsSync(cloud)], [false, true, false]);
  assert.equal((await app.use('new', cloud, { acknowledgeCloudSync: true })).ok, true);

  const fixed = await open(t, { env, vault: first, cliEntry: FAKE_CLI });
  assert.match((await fixed.use('new', join(dir, 'y'), { acknowledgeCloudSync: true })).error, /started for one folder only/u);
  assert.equal(existsSync(join(dir, 'y')), false);
});
