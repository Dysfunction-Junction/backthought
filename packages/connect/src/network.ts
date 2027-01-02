/**
 * The only file of BackThought that connects to another computer, and `#exchange` is the only function in it that does.
 * `scripts/check-network-wall.mjs` looks for network tools in all other files. It is a guard against accidents and no
 * proof: code that hides what it does gets past it.
 *
 * - Hosts, paths and methods come from the list below: GET only, and POST for the two addresses that need it.
 * - https with a checked certificate, no redirects, no proxy, a time limit, and a size limit for each answer.
 * - A busy or failing provider is asked a few more times, with growing waits.
 *
 * A test can send all of this to a server on 127.0.0.1. Only code can do that (`TestServer`), and the shipped program does not.
 */
import { Buffer } from 'node:buffer';
import { Agent as PlainAgent, request as plainRequest } from 'node:http';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { Agent, request as secureRequest } from 'node:https';
import { ConnectError } from './errors.ts';
import { at, listOf, objectOf, parseObject } from './values.ts';

const SERVICES = {
  token: { host: 'oauth2.googleapis.com', method: 'POST', path: /^\/(?:token|revoke)$/u },
  calendar: { host: 'www.googleapis.com', method: 'GET', path: /^\/calendar\/v3\/(?:users\/me\/calendarList|calendars\/[^/]+\/events)$/u },
  contacts: { host: 'people.googleapis.com', method: 'GET', path: /^\/v1\/people\/me\/connections$/u },
  mail: { host: 'gmail.googleapis.com', method: 'GET', path: /^\/gmail\/v1\/users\/me\/(?:profile|labels|history|messages(?:\/[A-Za-z0-9_-]{1,64})?)$/u },
} as const;
export type Service = keyof typeof SERVICES;

const KIB = 1024;
const MAX_ERROR_BYTES = 64 * KIB;
const DEFAULT_MAX_BYTES = 32 * KIB * KIB;
const DEFAULT_TIME_MS = 90_000;
const MAX_TRIES = 5;
/** Waiting longer than this is for the caller: it gets `LIMIT` with the number of seconds. */
const MAX_WAIT_SECONDS = 60;

/** TEST ONLY. Sends every request to `http://127.0.0.1:<port>/<host>/<path>`. */
export interface TestServer {
  readonly port: number;
  readonly wait?: (ms: number) => Promise<void>;
  readonly timeMs?: number;
  readonly idleMs?: number;
}

export interface Call {
  readonly service: Service;
  readonly path: string;
  readonly query?: readonly (readonly [name: string, value: string])[];
  /** The access token. */
  readonly bearer?: string;
  readonly form?: Readonly<Record<string, string>>;
  readonly maxBytes?: number;
  /** For one try. With `idleMs` it is for all tries together. */
  readonly timeMs?: number;
  /** Give up a try when no byte arrives for this long. For a large answer on a slow line. */
  readonly idleMs?: number;
  readonly tries?: number;
}

/** An answer with a status that the caller must understand: 400, 401, 403, 404, 410 and others. */
export class StatusError extends Error {
  readonly status: number;
  readonly reasons: ReadonlySet<string>;

  constructor(status: number, reasons: ReadonlySet<string>) {
    super('The provider refused the request.'); // never the provider's text
    this.name = 'StatusError';
    this.status = status;
    this.reasons = reasons;
  }
}

interface Answer { readonly status: number; readonly retryAfter?: string; readonly body: Buffer }

/** The reasons of an error, from both forms that Google uses. */
function reasonsOf(body: Buffer): ReadonlySet<string> {
  const found = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value === 'string' && value.length <= 100) found.add(value);
  };
  try {
    const { error } = parseObject(body);
    add(error);
    const inner = objectOf(error);
    add(at(inner, 'status'));
    for (const list of ['errors', 'details']) for (const entry of listOf(at(inner, list)).slice(0, 20)) add(at(objectOf(entry), 'reason'));
  } catch { /* an error without a readable reason */ }
  return found;
}

const BUSY_REASONS = ['rateLimitExceeded', 'userRateLimitExceeded', 'quotaExceeded', 'dailyLimitExceeded', 'RATE_LIMIT_EXCEEDED', 'RESOURCE_EXHAUSTED'];

/** Seconds to wait, from a number or a date. */
function retryAfterSeconds(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (/^\d{1,9}$/u.test(value)) return Number(value);
  const until = Date.parse(value);
  return Number.isNaN(until) ? undefined : Math.max(0, Math.ceil((until - Date.now()) / 1000));
}

export class NetworkWall {
  readonly #test: TestServer | undefined;
  readonly #agent: Agent | PlainAgent;

  constructor(test?: TestServer) {
    if (test !== undefined && !(Number.isInteger(test.port) && test.port > 0 && test.port < 65_536)) throw new ConnectError('USAGE');
    this.#test = test;
    // An agent of its own: the shared one follows proxy variables. `rejectUnauthorized` here wins over the variable that
    // turns the check of certificates off.
    this.#agent = test === undefined ? new Agent({ keepAlive: true, maxSockets: 1, rejectUnauthorized: true, minVersion: 'TLSv1.2' }) : new PlainAgent({ keepAlive: true, maxSockets: 1 });
  }

  close(): void {
    this.#agent.destroy();
  }

  /** The body of a good answer. Throws `StatusError` for an answer that the caller must understand, and `ConnectError` for the rest. */
  async request(call: Call): Promise<Buffer> {
    const tries = call.tries ?? MAX_TRIES;
    const limit = this.#test?.timeMs ?? call.timeMs ?? DEFAULT_TIME_MS;
    const end = performance.now() + limit;
    const left = (): number => (call.idleMs === undefined ? limit : end - performance.now());
    for (let attempt = 1; ; attempt++) {
      let failure: ConnectError;
      let wait: number | undefined;
      try {
        const answer = await this.#exchange(call, left());
        if (answer.status === 200) return answer.body;
        const reasons = reasonsOf(answer.body);
        if (answer.status === 429 || (answer.status === 403 && BUSY_REASONS.some(reason => reasons.has(reason)))) {
          wait = retryAfterSeconds(answer.retryAfter);
          failure = new ConnectError('LIMIT', wait);
        } else if (answer.status >= 500) {
          wait = retryAfterSeconds(answer.retryAfter);
          failure = new ConnectError('UNAVAILABLE', wait);
        } else if (answer.status >= 400) {
          throw new StatusError(answer.status, reasons);
        } else {
          throw new ConnectError('BAD_ANSWER'); // a redirect is never followed
        }
      } catch (error) {
        if (!(error instanceof ConnectError) || error.code !== 'OFFLINE') {
          if (error instanceof ConnectError || error instanceof StatusError) throw error;
          throw new ConnectError('INTERNAL');
        }
        failure = error;
      }
      if (attempt >= tries || (wait ?? 0) > MAX_WAIT_SECONDS || left() <= 0) throw failure;
      // Half a second to a second, then twice as long each time. Two programs never ask in step.
      await this.#wait(Math.max((wait ?? 0) * 1000, 500 * 2 ** (attempt - 1) * (1 + Math.random())));
    }
  }

  #wait(ms: number): Promise<void> {
    return this.#test?.wait?.(ms) ?? new Promise(resolve => { setTimeout(resolve, ms); });
  }

  /** One request and its answer. Nothing else in BackThought connects to another computer. */
  #exchange(call: Call, timeMs: number): Promise<Answer> {
    const { host, method, path } = SERVICES[call.service];
    if (!path.test(call.path) || /%2f|%5c|\/\.{1,2}(?:\/|$)/iu.test(call.path) || (method === 'POST') !== (call.form !== undefined)) throw new ConnectError('INTERNAL');
    const query = new URLSearchParams((call.query ?? []).map(([name, value]) => [name, value])).toString();
    const target = `${call.path}${query ? `?${query}` : ''}`;
    const body = call.form === undefined ? undefined : Buffer.from(new URLSearchParams(Object.entries(call.form)).toString(), 'utf8');
    const headers: Record<string, string> = {
      accept: 'application/json', 'accept-encoding': 'identity', 'user-agent': 'BackThought',
      ...(call.bearer !== undefined ? { authorization: `Bearer ${call.bearer}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/x-www-form-urlencoded', 'content-length': String(body.length) } : {}),
    };
    const limit = call.maxBytes ?? DEFAULT_MAX_BYTES;
    return new Promise((resolve, reject) => {
      let request: ClientRequest;
      const timer = setTimeout(() => fail(new ConnectError('OFFLINE')), Math.max(1, timeMs));
      const idleMs = call.idleMs === undefined ? undefined : this.#test?.idleMs ?? call.idleMs;
      let idle: TimerHandle | undefined;
      const alive = (): void => {
        clearTimeout(idle);
        if (idleMs !== undefined) idle = setTimeout(() => fail(new ConnectError('OFFLINE')), idleMs);
      };
      const settled = (): void => {
        clearTimeout(timer);
        clearTimeout(idle);
      };
      const fail = (error: ConnectError): void => {
        settled();
        reject(error);
        request.destroy();
      };
      const receive = (response: IncomingMessage): void => {
        const status = response.statusCode ?? 0;
        const most = status === 200 ? limit : MAX_ERROR_BYTES;
        const tooLarge = (): void => fail(new ConnectError(status === 200 ? 'TOO_LARGE' : status >= 500 ? 'UNAVAILABLE' : 'BAD_ANSWER'));
        const encoding = response.headers['content-encoding'];
        if (encoding !== undefined && encoding !== 'identity') return fail(new ConnectError('BAD_ANSWER'));
        if (Number(response.headers['content-length'] ?? 0) > most) return tooLarge();
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', chunk => {
          alive();
          size += chunk.length;
          if (size > most) tooLarge();
          else chunks.push(chunk);
        });
        response.on('error', () => fail(new ConnectError('OFFLINE'))); // also an answer that is cut off
        response.on('end', () => {
          settled();
          const retryAfter = response.headers['retry-after'];
          resolve({ status, body: Buffer.concat(chunks, size), ...(typeof retryAfter === 'string' ? { retryAfter } : {}) });
        });
      };
      const options = { method, headers, agent: this.#agent };
      try {
        request = this.#test === undefined
          ? secureRequest({ ...options, host, port: 443, servername: host, path: target }, receive)
          : plainRequest({ ...options, host: '127.0.0.1', port: this.#test.port, path: `/${host}${target}` }, receive);
      } catch {
        settled();
        reject(new ConnectError('OFFLINE'));
        return;
      }
      request.on('error', () => fail(new ConnectError('OFFLINE')));
      alive();
      request.end(body);
    });
  }
}
