/** The tokens of one account, and the requests that need them. */
import { Buffer } from 'node:buffer';
import { ConnectError } from './errors.ts';
import { StatusError } from './network.ts';
import type { Call, NetworkWall } from './network.ts';
import { at, parseObject, shortHash, textOf } from './values.ts';
import type { Json } from './values.ts';

export interface Client { readonly id: string; readonly secret: string }

export const SOURCES = ['calendar', 'contacts', 'mail'] as const;
export type Source = (typeof SOURCES)[number];

const SCOPE = 'https://www.googleapis.com/auth/';
export const SOURCE_SCOPES: Readonly<Record<Source, string>> = { calendar: `${SCOPE}calendar.readonly`, contacts: `${SCOPE}contacts.readonly`, mail: `${SCOPE}gmail.readonly` };

const MAX_TOKEN_CHARS = 8_192;

/** What a token can hold. It goes into a header, so a line break or a space is refused. */
export const tokenOf = (value: unknown): string | undefined => {
  const token = textOf(value, MAX_TOKEN_CHARS);
  return token !== undefined && /^[\x21-\x7e]+$/u.test(token) ? token : undefined;
};

export interface Tokens {
  readonly access: string;
  readonly refresh?: string;
  /** Monotonic time in milliseconds. */
  readonly until: number;
  readonly sources: readonly Source[];
  readonly account?: { readonly id: string; readonly email: string };
}

/**
 * The account in the identity token. It came straight from Google over https, so its signature needs no second check
 * (OpenID Connect Core 3.1.3.7).
 */
function accountOf(answer: Json, client: Client): Tokens['account'] {
  const token = textOf(at(answer, 'id_token'), 64 * 1024);
  if (token === undefined) return undefined;
  const claims = parseObject(Buffer.from(token.split('.')[1] ?? '', 'base64url'));
  const subject = textOf(at(claims, 'sub'), 255);
  const issuer = at(claims, 'iss');
  if (subject === undefined || at(claims, 'aud') !== client.id || (issuer !== 'https://accounts.google.com' && issuer !== 'accounts.google.com')) throw new ConnectError('BAD_ANSWER');
  return { id: shortHash('account', subject), email: (textOf(at(claims, 'email'), 320) ?? '').replace(/[\u0000-\u0020\u007f-\u009f\u2028-\u202e\u2066-\u2069]/gu, '') };
}

/**
 * Ask the token address. `tries`: a code from a sign-in works once, so that request is not repeated. `arrived` gets a
 * token that cancels the permission, before the rest of the answer is checked.
 */
export async function askForTokens(
  network: NetworkWall, client: Client, form: Readonly<Record<string, string>>, tries?: number, arrived?: (token: string) => void,
): Promise<Tokens> {
  let body: Buffer;
  try {
    body = await network.request({
      service: 'token', path: '/token', maxBytes: 256 * 1024, form: { client_id: client.id, client_secret: client.secret, ...form }, ...(tries !== undefined ? { tries } : {}),
    });
  } catch (error) {
    if (!(error instanceof StatusError)) throw error;
    if (error.reasons.has('invalid_grant')) throw new ConnectError('SIGN_IN_AGAIN');
    if (error.reasons.has('invalid_client') || error.reasons.has('unauthorized_client')) throw new ConnectError('CLIENT');
    throw new ConnectError('REFUSED');
  }
  const answer = parseObject(body);
  const live = textOf(at(answer, 'refresh_token'), MAX_TOKEN_CHARS) ?? textOf(at(answer, 'access_token'), MAX_TOKEN_CHARS);
  if (live !== undefined) arrived?.(live);
  const access = tokenOf(at(answer, 'access_token'));
  const seconds = at(answer, 'expires_in');
  const scope = at(answer, 'scope');
  // Without this field everything that was asked for is granted (RFC 6749, 5.1).
  const granted = scope === undefined ? undefined : new Set((textOf(scope, 8_192) ?? '').split(' '));
  const refreshValue = at(answer, 'refresh_token');
  const refresh = tokenOf(refreshValue);
  const type = at(answer, 'token_type');
  if (access === undefined || typeof type !== 'string' || type.toLowerCase() !== 'bearer' || (refreshValue !== undefined && refresh === undefined)) throw new ConnectError('BAD_ANSWER');
  const account = accountOf(answer, client);
  return {
    access,
    until: performance.now() + (typeof seconds === 'number' && seconds > 0 ? Math.min(seconds, 86_400) : 300) * 1000,
    sources: SOURCES.filter(source => granted === undefined || granted.has(SOURCE_SCOPES[source])),
    ...(refresh !== undefined ? { refresh } : {}),
    ...(account !== undefined ? { account } : {}),
  };
}

export class Session {
  readonly #network: NetworkWall;
  readonly #client: Client;
  readonly #account: string;
  readonly #onNewRefreshToken: (token: string) => void;
  #refresh: string;
  #tokens: Tokens | undefined;

  /** `onNewRefreshToken` is called at once: a token that is only reported at the end is lost when the run fails. */
  constructor(network: NetworkWall, client: Client, account: string, refreshToken: string, onNewRefreshToken: (token: string) => void) {
    this.#network = network;
    this.#client = client;
    this.#account = account;
    this.#refresh = refreshToken;
    this.#onNewRefreshToken = onNewRefreshToken;
  }

  /** What the person allowed. */
  async sources(): Promise<readonly Source[]> {
    return (await this.#current()).sources;
  }

  /** Ask once for a new access token, only to see whether Google can be reached. */
  async reach(): Promise<void> {
    await this.#renew(1);
  }

  async #renew(tries?: number): Promise<Tokens> {
    const tokens = await askForTokens(this.#network, this.#client, { grant_type: 'refresh_token', refresh_token: this.#refresh }, tries);
    // The data of another account must not arrive under this one.
    if (tokens.account !== undefined && tokens.account.id !== this.#account) throw new ConnectError('SIGN_IN_AGAIN');
    if (tokens.refresh !== undefined && tokens.refresh !== this.#refresh) {
      this.#refresh = tokens.refresh;
      this.#onNewRefreshToken(tokens.refresh);
    }
    return this.#tokens = tokens;
  }

  async #current(): Promise<Tokens> {
    return this.#tokens !== undefined && performance.now() < this.#tokens.until - 60_000 ? this.#tokens : this.#renew();
  }

  /** A GET with the access token. A 401 in the middle of a run gets one new token. */
  async get(call: Omit<Call, 'bearer' | 'form'>): Promise<Buffer> {
    try {
      return await this.#network.request({ ...call, bearer: (await this.#current()).access });
    } catch (error) {
      if (!(error instanceof StatusError) || error.status !== 401) throw error;
    }
    try {
      return await this.#network.request({ ...call, bearer: (await this.#renew()).access });
    } catch (error) {
      if (error instanceof StatusError && error.status === 401) throw new ConnectError('SIGN_IN_AGAIN');
      throw error;
    }
  }

  async getObject(call: Omit<Call, 'bearer' | 'form'>): Promise<Json> {
    return parseObject(await this.get(call));
  }
}

const OFF_REASONS = ['accessNotConfigured', 'SERVICE_DISABLED'];

/** A status that a source did not expect, as an error for the person. */
export function refused(error: unknown): ConnectError {
  if (error instanceof ConnectError) return error;
  if (!(error instanceof StatusError)) return new ConnectError('INTERNAL');
  return new ConnectError(OFF_REASONS.some(reason => error.reasons.has(reason)) ? 'API_OFF' : 'REFUSED');
}

/** Ask Google to cancel the sign-in. A token that Google does not know any more is cancelled already. */
export async function revoke(network: NetworkWall, refreshToken: string): Promise<void> {
  try {
    await network.request({ service: 'token', path: '/revoke', form: { token: refreshToken }, maxBytes: 64 * 1024 });
  } catch (error) {
    if (error instanceof StatusError && error.reasons.has('invalid_token')) return;
    throw refused(error);
  }
}

export const isStatus = (error: unknown, ...statuses: readonly number[]): error is StatusError => error instanceof StatusError && statuses.includes(error.status);

