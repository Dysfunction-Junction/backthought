// A-82: tokens over the life of an account, and that nothing private leaves by another way than the pipe.
import assert from 'node:assert/strict';
import { openSync, closeSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { account, command, fakeGoogle, scratch, unzip } from './helpers.mjs';

const filled = async t => {
  const google = await fakeGoogle(t);
  google.calendar('work');
  google.event('work', 'e1', { summary: 'plumword event' });
  google.person('c1', { names: [{ displayName: 'plumword person' }] });
  google.mail('m1', { text: 'plumword mail text', subject: 'plumword subject' });
  return { google, me: account(t, google) };
};

test('an access token that ends in the middle of a run is renewed once', async t => {
  const { google, me } = await filled(t);
  google.fault(/connections$/u, { status: 401 });
  const { done } = await me.fetchOnce();
  assert.equal(done.sources.contacts.status, 'ok');
  assert.equal(google.requests(/\/token$/u).length, 2);
  google.fault(/connections$/u, { status: 401 }, 2);
  const again = await me.fetchOnce();
  assert.deepEqual([again.done.sources.contacts.error.code, again.done.sources.mail.error.code], ['SIGN_IN_AGAIN', 'SIGN_IN_AGAIN']);
  assert.equal(again.done.sources.calendar.status, 'ok');
});

test('a new refresh token is given out at once, before anything can fail', async t => {
  const { google, me } = await filled(t);
  google.rotate = true;
  google.fault(/calendarList$/u, { status: 500 }, Infinity);
  const first = await me.fetchOnce();
  assert.equal(first.answers[0].type, 'token');
  assert.notEqual(me.kept.refreshToken, 'plumword-refresh-0');
  assert.equal(first.done.sources.calendar.error.code, 'UNAVAILABLE');
  assert.equal((await me.fetchOnce()).code, 0, 'the next run uses the new one');
});

test('a withdrawn permission asks for a new sign-in, and a token of another account is not used', async t => {
  const { google, me } = await filled(t);
  google.refreshTokens.clear();
  const result = await me.fetchOnce();
  assert.deepEqual([result.code, result.error.code, me.files()], [2, 'SIGN_IN_AGAIN', []]);
  google.refreshTokens.add('plumword-refresh-0');
  google.user = { ...google.user, sub: '7' };
  assert.equal((await me.fetchOnce()).error.code, 'SIGN_IN_AGAIN');
  assert.equal(google.log.filter(call => !call.path.endsWith('/token')).length, 0);
});

test('disconnect cancels the sign-in at Google, also when Google has forgotten it', async t => {
  const { google } = await filled(t);
  for (let i = 0; i < 2; i++) assert.equal((await command(['disconnect'], { refreshToken: 'plumword-refresh-0' }, { google })).code, 0);
  assert.equal(google.refreshTokens.size, 0);
  assert.ok(google.requests(/revoke/u).every(call => call.query.size === 0));
});

test('no token, client secret, address or text is in an output, an error, a file name or the position', async t => {
  const { google, me } = await filled(t);
  const secret = new RegExp(`plumword|${google.user.sub}|ada\\.`, 'u');
  const clean = (result, what) => {
    assert.equal(result.stdout, '', what);
    assert.doesNotMatch(result.stderr, secret, what);
    for (const answer of result.answers.filter(one => one.type === 'done' || one.type === 'error')) assert.doesNotMatch(JSON.stringify(answer), secret, what);
  };
  const good = await me.fetchOnce();
  clean(good, 'good');
  assert.equal(good.stderr, '');
  for (const name of me.files()) assert.doesNotMatch(name, secret);
  for (const name of Object.keys(await unzip(join(me.folder, good.done.file)))) assert.doesNotMatch(name, secret);
  const trouble = [{ status: 400, body: 'plumword' }, { status: 403, body: { error: { message: 'plumword', status: 'plumword' } } }, { status: 500, body: 'plumword' }, { body: 'plumword' }, { body: '{"items":"plumword"}' }, 'cut', { status: 302, headers: { Location: 'http://plumword.example/' } }];
  for (const answer of trouble) {
    for (const place of [/\/token$/u, /calendarList$/u, /connections$/u, /profile$/u, /messages\/m1$/u]) {
      google.fault(place, answer, 5);
      clean(await me.fetchOnce(), `${JSON.stringify(answer)} ${place}`);
      google.fault(place, answer, 0);
    }
  }
  clean(await command(['fetch'], '{"refreshToken":"plumword', { google }), 'broken input');
  clean(await command(['fetch', 'plumword'], {}, { google }), 'argument');
  clean(await command(['fetch'], { client: google.client, account: me.id, refreshToken: 'plumword-refresh-0', folder: join(me.folder, 'plumword-missing') }, { google }), 'folder');
});

test('the answers go to a pipe only: a file, or nothing, is refused before the input is read', async t => {
  const { google } = await filled(t);
  const path = join(scratch(t), 'out.txt');
  const fd = openSync(path, 'w');
  try {
    for (const pipe of [fd, 'ignore']) {
      const result = await command(['disconnect'], { refreshToken: 'plumword-refresh-0' }, { google, pipe });
      assert.match(result.stderr, /\[USAGE\]/u);
    }
  } finally {
    closeSync(fd);
  }
  assert.equal(readFileSync(path, 'utf8'), '');
  assert.equal(google.log.length, 0);
});

test('a folder that cannot be written ends the run without a position', async t => {
  const { google, me } = await filled(t);
  const result = await command(['fetch'], { client: google.client, account: me.id, refreshToken: 'plumword-refresh-0', folder: join(me.folder, 'not-there') }, { google });
  assert.deepEqual([result.code, result.error.code, result.done], [2, 'FILE', undefined]);
});

test('an error that nobody expects ends the program with a code, and its text is not shown', async t => {
  const { google } = await filled(t);
  const later = `data:text/javascript,${encodeURIComponent("setTimeout(() => { throw new Error('plumword text') }, 200)")}`;
  const result = await command(['sign-in'], { client: google.client }, { google, nodeArgs: ['--import', later] });
  assert.deepEqual([result.code, result.error.code, result.stderr], [2, 'INTERNAL', 'connect: An unexpected error stopped the program. [INTERNAL]\n']);
});

test('the list of known mails is checked', async t => {
  const { google, me } = await filled(t);
  for (const list of ['m1', [7], ['../x'], { 0: 'm1' }]) {
    me.kept.knownMail = list;
    const result = await me.fetchOnce();
    assert.deepEqual([result.code, result.error.code], [1, 'USAGE'], JSON.stringify(list));
  }
  assert.equal(google.log.length, 0);
  me.kept.knownMail = ['m1', ...Array.from({ length: 1_000_000 }, (_, i) => `19a${i.toString(16).padStart(13, '0')}`)];
  const { done } = await me.fetchOnce();
  assert.deepEqual([done.sources.mail.counts.known, done.sources.mail.counts.written], [1, 0]);
});
