/**
 * The sign-in, in the person's own browser (RFC 8252): an authorization code with PKCE, a `state`, and a listener on
 * 127.0.0.1 that lives until one matching answer, or for five minutes. BackThought never sees the password.
 */
import { Buffer } from 'node:buffer';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { ConnectError } from './errors.ts';
import type { NetworkWall } from './network.ts';
import { askForTokens, revoke, SOURCE_SCOPES, SOURCES } from './session.ts';
import type { Client, Source } from './session.ts';

const SIGN_IN_ADDRESS = 'https://accounts.google.com/o/oauth2/v2/auth';
const TIME_LIMIT_MS = 5 * 60_000;
const MAX_ANSWER_CHARS = 8_192;

export interface SignInResult {
  readonly account: { readonly id: string; readonly email: string };
  readonly refreshToken: string;
  /** What the person did not allow. The rest works without it. */
  readonly missing: readonly Source[];
}

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();
/** Both sides are hashed first, so neither the time nor the length of a wrong value tells anything. */
const same = (a: string, b: string): boolean => timingSafeEqual(digest(a), digest(b));

function page(response: ServerResponse, status: number, text: string, done?: () => void): void {
  response.statusCode = status;
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Connection', 'close');
  response.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>BackThought</title><p>${text}</p></html>`, done);
}

interface Listener { readonly port: number; readonly code: Promise<string>; stop(): void }

/** A request without the right `state` is refused and changes nothing: any page on this computer can send one. */
function listen(state: string, timeMs: number): Promise<Listener> {
  return new Promise((ready, failed) => {
    let settle: { resolve(code: string): void; reject(error: ConnectError): void };
    const code = new Promise<string>((resolve, reject) => { settle = { resolve, reject }; });
    code.catch(() => {}); // the caller waits for it later
    let port = 0;
    let answered = false;
    const stop = (): void => {
      clearTimeout(timer);
      server.close();
      server.closeAllConnections();
    };
    const server = createServer((request, response) => {
      const target = request.url ?? '';
      if (answered || request.method !== 'GET' || request.headers.host !== `127.0.0.1:${port}` || target.length > MAX_ANSWER_CHARS || !target.startsWith('/?')) {
        return page(response, 404, 'There is nothing here.');
      }
      const query = new URLSearchParams(target.slice(2));
      const one = (name: string): string | undefined => (query.getAll(name).length === 1 ? query.get(name)! : undefined);
      const [given, error, found] = [one('state'), one('error'), one('code')];
      if (given === undefined || !same(given, state) || (error === undefined) === (found === undefined)) {
        return page(response, 400, 'This answer does not belong to the sign-in that is open.');
      }
      answered = true;
      const finish = (): void => {
        stop();
        if (found !== undefined) settle.resolve(found);
        else settle.reject(new ConnectError(error === 'access_denied' ? 'DENIED' : 'REFUSED'));
      };
      response.on('close', finish);
      page(response, 200, found !== undefined ? 'You can close this window and go back to BackThought.' : 'Nothing was connected. You can close this window.');
    });
    const timer = setTimeout(() => {
      stop();
      settle.reject(new ConnectError('TIMEOUT'));
    }, timeMs);
    server.headersTimeout = server.requestTimeout = 10_000;
    server.maxConnections = 20;
    server.on('error', () => {
      stop();
      failed(new ConnectError('INTERNAL'));
    });
    server.listen({ port: 0, host: '127.0.0.1', exclusive: true }, () => {
      port = (server.address() as { port: number }).port;
      ready({ port, code, stop });
    });
  });
}

export interface SignInOptions {
  /** Gets the address that the person's browser must open. */
  readonly open: (address: string) => void;
  /** Hands the result over. When that fails, nobody has the token, and it is cancelled. */
  readonly deliver: (result: SignInResult) => void;
  /** TEST ONLY. */
  readonly timeMs?: number;
  readonly signInAddress?: string;
}

export async function signIn(network: NetworkWall, client: Client, options: SignInOptions): Promise<void> {
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const listener = await listen(state, options.timeMs ?? TIME_LIMIT_MS);
  let code: string;
  const redirect = `http://127.0.0.1:${listener.port}`;
  try {
    options.open(`${options.signInAddress ?? SIGN_IN_ADDRESS}?${new URLSearchParams({
      client_id: client.id,
      redirect_uri: redirect,
      response_type: 'code',
      scope: ['openid', 'email', ...SOURCES.map(source => SOURCE_SCOPES[source])].join(' '),
      code_challenge: digest(verifier).toString('base64url'),
      code_challenge_method: 'S256',
      state,
      access_type: 'offline',
      prompt: 'consent',
    }).toString()}`);
    code = await listener.code;
  } finally {
    listener.stop();
  }
  let live: string | undefined;
  try {
    const tokens = await askForTokens(network, client, { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirect }, 1, token => { live = token; });
    if (tokens.refresh === undefined || tokens.account === undefined) throw new ConnectError('BAD_ANSWER');
    if (tokens.sources.length === 0) throw new ConnectError('DENIED');
    options.deliver({ account: tokens.account, refreshToken: tokens.refresh, missing: SOURCES.filter(source => !tokens.sources.includes(source)) });
  } catch (error) {
    // From here on Google has given a permission. Nobody keeps its token, so it must not stay open.
    if (live !== undefined) await revoke(network, live).catch(() => {});
    throw error;
  }
}
