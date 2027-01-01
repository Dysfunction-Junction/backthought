// A-82: the network wall. The real hosts are named here and never contacted: a request to them is stopped before it
// leaves the process.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { NetworkWall, StatusError } from '../dist/network.js';
import { command, fakeGoogle } from './helpers.mjs';

const BLOCK = pathToFileURL(fileURLToPath(new URL('./block-and-record.mjs', import.meta.url))).href;
const LIST = { service: 'calendar', path: '/calendar/v3/users/me/calendarList', bearer: 'plumword-access-1' };

async function wall(t, more = {}) {
  const google = await fakeGoogle(t);
  google.accessTokens.add('plumword-access-1');
  const waits = [];
  const network = new NetworkWall({ port: google.port, wait: async ms => { waits.push(ms); }, ...more });
  t.after(() => network.close());
  return { google, network, waits, code: async call => network.request({ ...LIST, ...call }).then(() => 'ok', error => (error instanceof StatusError ? error.status : error.code)) };
}

test('only the known hosts, paths and methods', async t => {
  const { google, code } = await wall(t);
  assert.equal(await code({}), 'ok');
  for (const call of [
    { path: '/calendar/v3/users/me/settings' }, { path: '/calendar/v3/calendars/../x/events' }, { path: '/calendar/v3/calendars/a%2Fb/events' }, { path: '//example.invalid/' },
    { form: { a: 'b' } }, { service: 'mail', path: '/gmail/v1/users/me/messages/send/x' }, { service: 'mail', path: '/gmail/v1/users/me/messages/x', form: {} }, { service: 'token', path: '/token' },
    { service: 'token', path: '/other', form: {} },
  ]) assert.equal(await code(call), 'INTERNAL', JSON.stringify(call));
  assert.equal(google.log.length, 1);
});

test('a redirect is not followed', async t => {
  const { google, code } = await wall(t);
  google.fault(/calendarList/u, { status: 302, headers: { Location: `http://127.0.0.1:${google.port}/www.googleapis.com/stolen` } });
  assert.equal(await code({}), 'BAD_ANSWER');
  assert.equal(google.log.length, 1);
});

test('busy and failing answers are tried again with growing waits, and Retry-After counts', async t => {
  const { google, code, waits } = await wall(t);
  google.fault(/calendarList/u, { status: 429, headers: { 'Retry-After': '7' } });
  google.fault(/calendarList/u, { status: 500 }, 2);
  google.fault(/calendarList/u, { status: 403, body: { error: { errors: [{ reason: 'userRateLimitExceeded' }] } } });
  assert.equal(await code({}), 'ok');
  assert.equal(waits.length, 4);
  assert.equal(waits[0], 7000);
  assert.ok(waits[1] >= 1000 && waits[1] < 2000 && waits[2] >= 2000 && waits[3] >= 4000, String(waits));

  google.fault(/calendarList/u, { status: 429, headers: { 'Retry-After': '3600' } });
  assert.equal(await code({}), 'LIMIT');
  assert.equal(waits.length, 4, 'an hour is not waited for here');
  google.fault(/calendarList/u, { status: 503 }, Infinity);
  const before = google.log.length;
  assert.equal(await code({}), 'UNAVAILABLE');
  assert.equal(google.log.length - before, 5);
});

test('a wait that is too long is passed on in seconds, also when it is a date', async t => {
  const { google, network } = await wall(t);
  for (const value of ['3600', new Date(Date.now() + 3_600_000).toUTCString()]) {
    google.fault(/calendarList/u, { status: 429, headers: { 'Retry-After': value } });
    await assert.rejects(network.request(LIST), error => error.code === 'LIMIT' && Math.abs(error.retryAfter - 3600) < 3);
  }
});

test('slow, cut, huge and packed answers end with a code', async t => {
  const { google, code } = await wall(t, { timeMs: 300 });
  for (const [answer, expected] of [['slow', 'OFFLINE'], ['cut', 'OFFLINE'], ['huge', 'TOO_LARGE'], [{ headers: { 'Content-Encoding': 'gzip' } }, 'BAD_ANSWER'], [{ headers: { 'Content-Length': '99999999' }, body: 'x' }, 'TOO_LARGE']]) {
    google.fault(/calendarList/u, answer);
    assert.equal(await code({ tries: 1, maxBytes: 3_000_000 }), expected, JSON.stringify(answer));
  }
  google.fault(/calendarList/u, 'cut');
  assert.equal(await code({}), 'ok', 'a cut answer is asked for again');
  for (const status of [400, 401, 403, 404, 410]) {
    google.fault(/calendarList/u, { status, body: 'plumword no JSON' });
    assert.equal(await code({}), status);
  }
});

test('no server at all is OFFLINE', async t => {
  const { google, code } = await wall(t);
  await google.stop();
  google.stop = async () => {};
  assert.equal(await code({}), 'OFFLINE');
});

test('the shipped program knows only https and the real hosts, whatever it is given', async () => {
  const client = { id: 'made-up-client.example', secret: 'plumwordclientvalue' };
  const input = { refreshToken: 'plumword-refresh-0' };
  const real = options => command(['disconnect'], input, { nodeArgs: ['--import', BLOCK], ...options });
  const attempts = result => result.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const expected = { module: 'https', host: 'oauth2.googleapis.com', port: 443, path: '/revoke', method: 'POST', verified: true };
  // Variables of the test script and of proxies change nothing.
  const result = await real({ env: { CONNECT_TEST_PORT: '9', HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9' } });
  assert.deepEqual([result.code, result.error.code], [2, 'OFFLINE']);
  assert.equal(attempts(result).length, 5);
  for (const attempt of attempts(result)) assert.deepEqual(attempt, expected);
  // Unknown input and arguments are refused before anything is sent.
  for (const [args, given] of [[['disconnect'], { ...input, testServer: { port: 9 } }], [['disconnect', '--port=9'], input], [['sign-in'], { client, signInAddress: 'x' }], [['sign-in'], { client: { ...client, host: 'x' } }], [[], input], [['other'], input]]) {
    const refused = await command(args, given, { nodeArgs: ['--import', BLOCK] });
    assert.deepEqual([refused.code, refused.stdout], [1, ''], JSON.stringify(args));
    assert.match(refused.stderr, /^connect: [^\n]+ \[USAGE\]\n$/u);
  }
  for (const name of ['NODE_DEBUG', 'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS', 'NODE_USE_ENV_PROXY', 'NODE_OPTIONS']) {
    const refused = await real({ env: { [name]: name === 'NODE_OPTIONS' ? '--no-warnings' : '0' } });
    assert.match(refused.stderr, /\[ENVIRONMENT\]/u, name);
    assert.equal(refused.stdout, '', name);
  }
});
