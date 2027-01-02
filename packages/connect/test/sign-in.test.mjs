// A-82: the sign-in with the fake Google and a browser that is played by `approve`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { networkInterfaces } from 'node:os';
import { test } from 'node:test';
import { shortHash } from '../dist/values.js';
import { cleanEnv, command, fakeGoogle, UNDER_TEST } from './helpers.mjs';

/** Start a sign-in; `browser` gets the address that the program gives. */
async function signIn(google, browser, options = {}) {
  let pages;
  const result = await command(['sign-in'], { client: options.client ?? google.client }, { google, ...options, onAnswer: answer => { if (answer.type === 'open') pages = browser(answer.address); } });
  return { ...result, pages: await pages };
}

test('a sign-in with PKCE and state gives the account, the token and what is missing', async t => {
  const google = await fakeGoogle(t);
  google.allowed = ['calendar', 'mail'];
  const result = await signIn(google, async open => {
    const query = new URL(open).searchParams;
    assert.deepEqual([query.get('code_challenge_method'), query.get('access_type'), query.get('prompt'), query.get('response_type')], ['S256', 'offline', 'consent', 'code']);
    assert.deepEqual(query.get('scope').split(' ').map(scope => scope.split('/').at(-1)), ['openid', 'email', 'calendar.readonly', 'contacts.readonly', 'gmail.readonly']);
    assert.match(query.get('redirect_uri'), /^http:\/\/127\.0\.0\.1:\d+$/u);
    assert.ok(query.get('state').length >= 43 && !open.includes(google.client.secret));
    return google.approve(open);
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.pages, 200);
  const { type, account, refreshToken, missing } = result.done;
  assert.deepEqual([type, account, missing], ['done', { id: shortHash('account', google.user.sub), email: google.user.email }, ['contacts']]);
  assert.ok(google.refreshTokens.has(refreshToken));
  await assert.rejects(fetch(google.lastAnswer), 'the listener is gone');
  const exchange = google.requests(/\/token$/u);
  assert.equal(exchange.length, 1);
  assert.equal(exchange[0].query.size, 0, 'secrets stand in the body, never in an address');
});

test('wrong answers change nothing, and the right one still counts; a second one finds nobody', async t => {
  const google = await fakeGoogle(t);
  const result = await signIn(google, async open => {
    const back = new URL(new URL(open).searchParams.get('redirect_uri'));
    const state = new URL(open).searchParams.get('state');
    const get = async (query, options) => (await fetch(`${back.href}${query}`, options)).status;
    assert.equal(await google.approve(open, { state: 'wrong' }), 400);
    assert.equal(await get('?code=x'), 400);
    assert.equal(await get(`?state=${state}`), 400);
    assert.equal(await get(`?state=${state}&code=a&code=b`), 400);
    assert.equal(await get(`?state=${state}&code=a&error=b`), 400);
    assert.equal(await get(`?state=${state}&state=${state}&code=a`), 400);
    assert.equal(await get(`?state=${state}&code=a`, { method: 'POST' }), 404);
    assert.equal(await get(`other?state=${state}&code=a`), 404);
    assert.equal(await get('favicon.ico'), 404);
    const byName = await new Promise((resolve, reject) => {
      import('node:http').then(({ get: plain }) => plain({ host: '127.0.0.1', port: back.port, path: `/?state=${state}&code=a`, headers: { Host: `localhost:${back.port}` } }, answer => { answer.resume(); resolve(answer.statusCode); }).on('error', reject));
    });
    assert.equal(byName, 404, 'a name that leads to 127.0.0.1 is not this address');
    const right = await google.approve(open);
    const again = await fetch(google.lastAnswer).then(answer => answer.status, () => 'nobody');
    return [right, again];
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.pages[0], 200);
  assert.ok([404, 'nobody'].includes(result.pages[1]), String(result.pages[1]));
  assert.equal(google.requests(/\/token$/u).length, 1);
});

test('a refusal, no permission, a wrong client and no answer each have a code', async t => {
  const google = await fakeGoogle(t);
  assert.equal((await signIn(google, open => google.approve(open, { error: 'access_denied' }))).error.code, 'DENIED');
  assert.equal(google.requests(/\/token$/u).length, 0);
  const started = Date.now();
  assert.equal((await signIn(google, () => {}, { env: { CONNECT_TEST_SIGN_IN_MS: '300' } })).error.code, 'TIMEOUT');
  assert.ok(Date.now() - started < 10_000);
  assert.equal((await signIn(google, open => google.approve(open), { client: { ...google.client, secret: 'plumwordwrong' } })).error.code, 'CLIENT');
  const known = google.refreshTokens.size;
  google.allowed = [];
  assert.equal((await signIn(google, open => google.approve(open))).error.code, 'DENIED');
  assert.equal(google.refreshTokens.size, known, 'a token that opens nothing is cancelled');
});

test('an identity of another client, or an answer without a refresh token, is refused', async t => {
  const google = await fakeGoogle(t);
  const claims = more => `e30.${Buffer.from(JSON.stringify({ iss: 'https://accounts.google.com', aud: google.client.id, sub: '1', ...more })).toString('base64url')}.x`;
  const good = { access_token: 'plumword-a', refresh_token: 'plumword-r', token_type: 'Bearer', expires_in: 10, id_token: claims({}) };
  for (const body of [{ ...good, id_token: claims({ aud: 'another' }) }, { ...good, id_token: claims({ iss: 'https://example.invalid' }) }, { ...good, id_token: 'x' }, { ...good, id_token: undefined }, { ...good, refresh_token: undefined }, { ...good, refresh_token: 'a\nb' }, { ...good, access_token: 7 }, { ...good, token_type: 'mac' }]) {
    google.fault(/\/token$/u, { body });
    assert.equal((await signIn(google, open => google.approve(open))).error?.code, 'BAD_ANSWER', JSON.stringify(body));
  }
  google.fault(/\/token$/u, { body: good });
  assert.equal((await signIn(google, open => google.approve(open))).code, 0);
});

test('each sign-in has a new state and a new verifier, and a code is sent once only', async t => {
  const google = await fakeGoogle(t);
  const seen = [];
  for (let i = 0; i < 2; i++) {
    await signIn(google, open => {
      const query = new URL(open).searchParams;
      seen.push(query.get('state'), query.get('code_challenge'));
      return google.approve(open);
    });
  }
  const verifiers = google.requests(/\/token$/u).map(call => call.form.get('code_verifier'));
  assert.equal(new Set([...seen, ...verifiers]).size, 6);
  const before = google.requests(/\/token$/u).length;
  google.fault(/\/token$/u, { status: 500 }, 5);
  assert.equal((await signIn(google, open => google.approve(open))).error.code, 'UNAVAILABLE');
  assert.equal(google.requests(/\/token$/u).length - before, 1);
});

test('the listener is on 127.0.0.1 only', async t => {
  const google = await fakeGoogle(t);
  const reach = (host, port) => new Promise(resolve => {
    const socket = connect({ host, port, timeout: 2_000 });
    socket.on('connect', () => { socket.destroy(); resolve(true); });
    socket.on('error', () => resolve(false));
    socket.on('timeout', () => { socket.destroy(); resolve(false); });
  });
  const result = await signIn(google, async open => {
    const { port } = new URL(new URL(open).searchParams.get('redirect_uri'));
    const others = ['127.0.0.2', '::1', ...Object.values(networkInterfaces()).flat().filter(({ internal, family }) => !internal && family === 'IPv4').map(one => one.address)];
    const reached = [await reach('127.0.0.1', port)];
    for (const host of others) reached.push(await reach(host, port));
    await google.approve(open);
    return reached;
  });
  assert.equal(result.pages[0], true);
  assert.ok(result.pages.slice(1).every(one => one === false), 'another address of this computer answers');
});

test('a sign-in that fails after Google gave its token cancels the permission', async t => {
  const google = await fakeGoogle(t);
  const body = { access_token: 'plumword-a', refresh_token: 'plumword-r', token_type: 'Bearer', expires_in: 10 };
  for (const [answer, token] of [[body, 'plumword-r'], [{ ...body, id_token: 'x' }, 'plumword-r'], [{ ...body, refresh_token: undefined }, 'plumword-a']]) {
    google.fault(/\/token$/u, { body: answer });
    const before = google.requests(/revoke/u).length;
    assert.equal((await signIn(google, open => google.approve(open))).error.code, 'BAD_ANSWER');
    assert.deepEqual(google.requests(/revoke/u).slice(before).map(call => call.form.get('token')), [token]);
  }
});

test('when the program that started it is gone, the permission is cancelled too', async t => {
  const google = await fakeGoogle(t);
  const before = [...google.refreshTokens];
  const child = spawn(process.execPath, [UNDER_TEST, 'sign-in'], { stdio: ['pipe', 'ignore', 'ignore', 'pipe'], windowsHide: true, env: { ...cleanEnv(), CONNECT_TEST_PORT: String(google.port) } });
  const closed = new Promise(resolve => { child.on('close', resolve); });
  child.stdin.end(JSON.stringify({ client: google.client }));
  const { address } = JSON.parse(await new Promise(resolve => { child.stdio[3].once('data', data => resolve(String(data))); }));
  child.stdio[3].destroy();
  await google.approve(address);
  assert.equal(await closed, 2);
  assert.equal(google.requests(/revoke/u).length, 1);
  assert.deepEqual([...google.refreshTokens], before);
});
