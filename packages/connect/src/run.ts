/**
 * The command: `connect sign-in`, `connect fetch` and `connect disconnect`. Another program starts it, one process for
 * each task.
 *
 * - Everything private comes in on standard input, as one JSON object. Nothing private is ever an argument, a variable or
 *   part of an error.
 * - Answers go out on file descriptor 3, one JSON object in each line. It must be a pipe: tokens do not belong in a file
 *   or on a screen. Standard output stays empty.
 * - A failure is one line on standard error, `connect: <sentence> [<CODE>]`, and one line on the pipe.
 *
 *     sign-in     {"client":{"id","secret"}}
 *                 -> {"type":"open","address"}  {"type":"done","account":{"id","email"},"refreshToken","missing":[...]}
 *     fetch       {"client","account","refreshToken","folder","positions":{"calendar","contacts","mail"},"knownMail":[...]}
 *                 -> {"type":"token","refreshToken"} when Google sent a new one, to be stored at once
 *                    {"type":"done","file","sources":{...}}
 *     disconnect  {"refreshToken"}  ->  {"type":"done"}
 *
 * Rules for the caller of `fetch`:
 * - Import the files of a folder in the order of their names, the oldest first, and before the next fetch. An event and a
 *   contact have Google's own time of the last change, so they are right in any order but for two changes in one second.
 * - Save the new positions only after the import of the file.
 * - `knownMail` is a list of the Gmail ids that the vault has (at most 2,000,000). They are listed and not downloaded. It is
 *   only needed while the position of the mail is not `done`. Without it everything is read again, and the import skips
 *   what it has.
 * - `counts.failing` is the number of mails that could not be read so far, and `counts.givenUp` the number of those that are
 *   only asked for once a week. Both are about all runs, not only this one. `counts.calendarsFailed` is about this run.
 */
import { Buffer } from 'node:buffer';
import { fstatSync, lstatSync, readSync, writeSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import process from 'node:process';
import { asConnectError, ConnectError } from './errors.ts';
import { fetchAccount } from './fetch.ts';
import { isMailId } from './mail.ts';
import { NetworkWall } from './network.ts';
import type { TestServer } from './network.ts';
import { revoke, Session, SOURCES, tokenOf } from './session.ts';
import type { Client, Source } from './session.ts';
import { signIn } from './sign-in.ts';
import { at, objectOf, parseObject, textOf } from './values.ts';
import type { Json } from './values.ts';

const ANSWERS = 3;
const MAX_INPUT_BYTES = 64 * 1024 * 1024;
const MAX_KNOWN_MAIL = 2_000_000;
/** These change where Node connects to, whom it trusts, or print what is sent. */
const DANGEROUS = /^NODE_(?:OPTIONS|DEBUG|DEBUG_NATIVE|EXTRA_CA_CERTS|TLS_REJECT_UNAUTHORIZED|USE_ENV_PROXY|USE_SYSTEM_CA)$/iu;

export interface RunOptions {
  /** TEST ONLY. The shipped program passes no options, and nothing that it reads can set this. */
  readonly testServer?: TestServer & { readonly signInMs?: number };
}

const pause = new Int32Array(new SharedArrayBuffer(4));

/** Repeat a system call that a pipe answers with "not now". */
function patient<Result>(step: () => Result): Result {
  for (;;) {
    try {
      return step();
    } catch (error) {
      if ((error as { code?: unknown }).code !== 'EAGAIN') throw error;
      Atomics.wait(pause, 0, 0, 10);
    }
  }
}

function readInput(): Json {
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const chunk = Buffer.alloc(64 * 1024);
    let count: number;
    try {
      count = patient(() => readSync(0, chunk, 0, chunk.length, null));
    } catch (error) {
      if ((error as { code?: unknown }).code !== 'EOF') throw new ConnectError('USAGE'); // Windows reports the end this way
      count = 0;
    }
    if (count === 0) break;
    chunks.push(chunk.subarray(0, count));
    size += count;
    if (size > MAX_INPUT_BYTES) throw new ConnectError('USAGE');
  }
  const bytes = Buffer.concat(chunks, size);
  try {
    return parseObject(bytes);
  } catch {
    throw new ConnectError('USAGE');
  } finally {
    bytes.fill(0);
    for (const chunk of chunks) chunk.fill(0);
  }
}

function answer(value: Json): void {
  const line = Buffer.from(`${JSON.stringify(value)}\n`, 'utf8');
  for (let done = 0; done < line.length;) done += patient(() => writeSync(ANSWERS, line, done, line.length - done));
}

function checkPipe(): void {
  try {
    const stats = fstatSync(ANSWERS);
    if (!stats.isFile() && !stats.isDirectory() && !stats.isCharacterDevice()) return;
  } catch { /* it is not open */ }
  throw new ConnectError('USAGE');
}

/** Only the known names: a misspelled or unknown one is a mistake of the caller. */
function only(input: Json, names: readonly string[]): void {
  if (Object.keys(input).some(name => !names.includes(name))) throw new ConnectError('USAGE');
}

function needed<Value>(value: Value | undefined): Value {
  if (value === undefined) throw new ConnectError('USAGE');
  return value;
}

function clientOf(value: unknown): Client {
  const client = needed(objectOf(value));
  only(client, ['id', 'secret']);
  return { id: needed(tokenOf(at(client, 'id'))), secret: needed(tokenOf(at(client, 'secret'))) };
}

function folderOf(value: unknown): string {
  const folder = needed(textOf(value, 32_000));
  try {
    if (isAbsolute(folder) && lstatSync(folder).isDirectory()) return folder; // a link is no folder here
  } catch { /* it is not there */ }
  throw new ConnectError('FILE');
}

function positionsOf(value: unknown): Partial<Record<Source, Json>> {
  const positions = value === undefined ? {} : needed(objectOf(value));
  only(positions, SOURCES);
  const found: Partial<Record<Source, Json>> = {};
  for (const source of SOURCES) {
    const position = at(positions, source);
    if (position !== undefined && position !== null) found[source] = needed(objectOf(position));
  }
  return found;
}

function knownMailOf(value: unknown): ReadonlySet<string> {
  if (value === undefined) return new Set();
  if (!Array.isArray(value) || value.length > MAX_KNOWN_MAIL || !value.every(isMailId)) throw new ConnectError('USAGE');
  return new Set(value);
}

async function perform(task: string, input: Json, network: NetworkWall, options: RunOptions): Promise<void> {
  const done = (value: object): void => answer({ type: 'done', ...value });
  const test = options.testServer;
  if (task === 'sign-in') {
    only(input, ['client']);
    return signIn(network, clientOf(at(input, 'client')), {
      deliver: done,
      open: address => answer({ type: 'open', address }),
      ...(test?.signInMs !== undefined ? { timeMs: test.signInMs } : {}),
      ...(test !== undefined ? { signInAddress: `http://127.0.0.1:${test.port}/accounts.google.com/o/oauth2/v2/auth` } : {}),
    });
  }
  const refreshToken = needed(tokenOf(at(input, 'refreshToken')));
  if (task === 'disconnect') {
    only(input, ['refreshToken']);
    await revoke(network, refreshToken);
    return done({});
  }
  only(input, ['client', 'account', 'refreshToken', 'folder', 'positions', 'knownMail']);
  const account = needed(textOf(at(input, 'account'), 32));
  if (!/^[0-9a-f]{32}$/u.test(account)) throw new ConnectError('USAGE');
  const [client, folder, positions] = [clientOf(at(input, 'client')), folderOf(at(input, 'folder')), positionsOf(at(input, 'positions'))];
  const knownMail = knownMailOf(at(input, 'knownMail'));
  const session = new Session(network, client, account, refreshToken, token => answer({ type: 'token', refreshToken: token }));
  done(await fetchAccount(session, { account, folder, positions, knownMail }));
}

/** Run the command that the arguments name. Returns the exit code: 0 good, 1 wrong use, 2 failed. */
export async function run(options: RunOptions = {}): Promise<number> {
  let pipe = false;
  const report = (error: unknown): number => {
    const { code, message, retryAfter } = asConnectError(error);
    try {
      process.stderr.write(`connect: ${message} [${code}]\n`);
      if (pipe) answer({ type: 'error', code, text: message, ...(retryAfter !== undefined ? { retryAfter } : {}) });
    } catch { /* nobody listens any more */ }
    return code === 'USAGE' ? 1 : 2;
  };
  // Node would print the error with the code line around it, and that can hold anything.
  process.on('uncaughtException', () => process.exit(report(undefined)));
  let network: NetworkWall | undefined;
  try {
    const [task, ...rest] = process.argv.slice(2);
    if (rest.length > 0 || (task !== 'sign-in' && task !== 'fetch' && task !== 'disconnect')) throw new ConnectError('USAGE');
    if (Object.keys(process.env).some(name => DANGEROUS.test(name))) throw new ConnectError('ENVIRONMENT');
    checkPipe();
    pipe = true;
    const input = readInput();
    network = new NetworkWall(options.testServer);
    await perform(task, input, network, options);
    return 0;
  } catch (error) {
    return report(error);
  } finally {
    network?.close();
  }
}
