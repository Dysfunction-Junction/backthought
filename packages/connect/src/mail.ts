/**
 * Gmail. New mail comes from the history of the mailbox. Older mail comes in windows of one month, the newest first.
 *
 * The position holds the ids that are found and not yet fetched (`pending`). So a run can stop anywhere, and nothing
 * depends on the order of Google's lists, which Google does not promise.
 */
import { Buffer } from 'node:buffer';
import { ConnectError } from './errors.ts';
import { isStatus } from './session.ts';
import { LineFile } from './zip-writer.ts';
import { at, listOf, objectOf, parseObject, stableJson, textOf } from './values.ts';
import type { Json } from './values.ts';
import { MAX_FILE_BYTES, ofOneThing, page, pagesOf } from './source.ts';
import type { Progress, Run } from './source.ts';

const MAX_MAILS = 200;
/** Also counts mails that are not written, so a run with many of those ends too. */
const MAX_REQUESTS = 1_000;
const MAX_PENDING = 200_000;
/** A mail of Gmail has at most 50 MB, and base64 makes three bytes four. */
const MAX_MAIL_ANSWER_BYTES = 72 * 1024 * 1024;
/** A large mail on a slow line may take long, as long as it goes on. */
const MAIL_TIME_MS = 30 * 60_000;
const MAIL_IDLE_MS = 60_000;
const DAY = 86_400;
const MONTH = 30 * DAY;
/** Before this, one window takes all the rest. */
const OLDEST_WINDOW = Date.UTC(1995, 0, 1) / 1000;
/** A mail that failed in this many runs, over at least this time, is given up: it is asked for once in that time only. */
const MAX_FAILED_RUNS = 5;
const GIVE_UP_AFTER = 7 * DAY;
/** When more mails fail, those that were given up first are no longer asked for. They are still counted. */
const MAX_FAILED_MAILS = 10_000;
const FAILURES_IN_A_ROW = 3;
const LEFT_OUT = ['SPAM', 'TRASH', 'DRAFT'];
const QUERY = '-in:spam -in:trash -in:drafts';

const ID = /^[A-Za-z0-9_-]{1,64}$/u;
export const isMailId = (value: unknown): value is string => typeof value === 'string' && ID.test(value);
const idOf = (value: unknown): string | undefined => (isMailId(value) ? value : undefined);
const numberText = (value: unknown): string | undefined => (typeof value === 'string' && /^\d{1,20}$/u.test(value) ? value : undefined);
const seconds = (value: unknown): number | undefined => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined);

/** A mail that could not be read: how many runs tried, when the first one and the last one did. */
interface Failed { readonly runs: number; readonly first: number; readonly last: number }
const isGivenUp = ({ runs, first, last }: Failed): boolean => runs >= MAX_FAILED_RUNS && last - first >= GIVE_UP_AFTER;

interface Position {
  /** The newest entry of the mailbox history that was read. */
  history: string;
  /** When the history was read last, and the date of the newest mail that was fetched. Used when the history is too old. */
  checked: number;
  newest: number;
  /** Mail from here on was listed. Null: none yet. */
  before: number | null;
  done: boolean;
  pending: string[];
  later: Map<string, Failed>;
  /** How many failed mails had no more room in `later`. */
  forgotten: number;
}

/** A saved position. One that is damaged counts as none: everything is read again, and the import skips what it has. */
function positionOf(value: Json | undefined): Position | undefined {
  const [history, checked, newest] = [numberText(at(value, 'history')), seconds(at(value, 'checked')), seconds(at(value, 'newest'))];
  const [before, done, pending, later, forgotten] = [at(value, 'before'), at(value, 'done'), at(value, 'pending'), objectOf(at(value, 'later')), seconds(at(value, 'forgotten'))];
  const failed = new Map<string, Failed>(); // not an object: an id can be `__proto__`
  for (const [id, entry] of Object.entries(later ?? {})) {
    const [runs, first, last] = ['runs', 'first', 'last'].map(name => seconds(at(objectOf(entry), name)));
    if (!isMailId(id) || runs === undefined || first === undefined || last === undefined) return undefined;
    failed.set(id, { runs, first, last });
  }
  if (history === undefined || checked === undefined || newest === undefined || typeof done !== 'boolean' || later === undefined || forgotten === undefined
    || (before !== null && seconds(before) === undefined) || !Array.isArray(pending) || !pending.every(isMailId)) return undefined;
  return { history, checked, newest, before: before as number | null, done, pending, later: failed, forgotten };
}

interface Mail { readonly facts: Json; readonly raw: Buffer }

/**
 * Take a mail out of its answer without a second copy of it: the text of the mail stands between the quotes after
 * `"raw":`. Inside a JSON text a quote has a backslash before it, so these bytes can only be the field itself.
 */
function splitAnswer(answer: Buffer): Mail {
  const mark = Buffer.from('"raw"');
  for (let found = answer.indexOf(mark); found !== -1; found = answer.indexOf(mark, found + 1)) {
    let start = found + mark.length;
    const skip = (): void => { while ([0x20, 0x09, 0x0a, 0x0d].includes(answer[start]!)) start++; };
    skip();
    if (answer[start] !== 0x3a) continue; // a text that is just "raw"
    start++;
    skip();
    if (answer[start] !== 0x22) break;
    const end = answer.indexOf(0x22, start + 1);
    if (end === -1) break;
    return { facts: parseObject(Buffer.concat([answer.subarray(0, start + 1), answer.subarray(end)])), raw: answer.subarray(start + 1, end) };
  }
  throw new ConnectError('BAD_ANSWER');
}

const PIECE = 64 * 1024; // a multiple of four

/** The bytes of the mail, piece by piece. */
function* decoded(raw: Buffer): Generator<Buffer> {
  const tail = raw.toString('latin1', Math.max(0, raw.length - 16));
  const length = raw.length - (tail.length - tail.replace(/(?:=|\\u003[dD])+$/u, '').length);
  if (length === 0 || length % 4 === 1) throw new ConnectError('BAD_ANSWER');
  for (let start = 0; start < length; start += PIECE) {
    const text = raw.toString('latin1', start, Math.min(start + PIECE, length));
    if (!/^[A-Za-z0-9_-]+$/u.test(text)) throw new ConnectError('BAD_ANSWER');
    yield Buffer.from(text, 'base64url');
  }
}

export async function readMail({ session, zip, base, now, knownMail }: Run, progress: Progress): Promise<void> {
  const { counts } = progress;
  const call = (path: string, query: readonly (readonly [string, string])[] = []) => ({ service: 'mail' as const, path: `/gmail/v1/users/me/${path}`, query });

  const list = async (query: string): Promise<string[]> => {
    const ids: string[] = [];
    for await (const found of pagesOf(token => session.getObject(call('messages', [['q', `${QUERY} ${query}`], ['maxResults', '500'], ...page(token)])))) {
      for (const message of listOf(at(found, 'messages'))) {
        const id = idOf(at(objectOf(message), 'id'));
        if (id === undefined) counts.unreadable!++;
        else ids.push(id);
      }
      if (ids.length > MAX_PENDING) throw new ConnectError('TOO_LARGE');
    }
    return ids;
  };

  const saved = positionOf(progress.position);
  const countFailed = ({ later, forgotten }: Position): void => {
    counts.givenUp = forgotten + [...later.values()].filter(isGivenUp).length;
    counts.failing = forgotten + later.size;
  };
  if (saved !== undefined) countFailed(saved); // first, so that the answer has them when a request fails

  // The place in the history is read before any list. What arrives while this runs comes again with the next run.
  const current = numberText(at(await session.getObject(call('profile')), 'historyId'));
  if (current === undefined) throw new ConnectError('BAD_ANSWER');
  const position: Position = saved ?? { history: current, checked: now, newest: 0, before: null, done: false, pending: [], later: new Map(), forgotten: 0 };

  /** The ids that are new since the last run: mails that arrived, and mails that came back from spam or trash. */
  const changes = async (): Promise<{ ids: string[]; history: string }> => {
    const ids: string[] = [];
    let history: string | undefined;
    for await (const found of pagesOf(token => session.getObject(call('history', [
      ['startHistoryId', position.history], ['historyTypes', 'messageAdded'], ['historyTypes', 'labelRemoved'], ['maxResults', '500'], ...page(token),
    ])))) {
      history ??= numberText(at(found, 'historyId')); // of the first page: a later page can name a change that no page held
      for (const entry of listOf(at(found, 'history'))) {
        const added = listOf(at(objectOf(entry), 'messagesAdded'));
        const back = listOf(at(objectOf(entry), 'labelsRemoved')).filter(one => listOf(at(objectOf(one), 'labelIds')).some(label => label === 'SPAM' || label === 'TRASH'));
        for (const one of [...added, ...back]) {
          const id = idOf(at(objectOf(at(objectOf(one), 'message')), 'id'));
          if (id === undefined) counts.unreadable!++;
          else ids.push(id);
        }
      }
      if (ids.length > MAX_PENDING) throw new ConnectError('TOO_LARGE');
    }
    if (history === undefined) throw new ConnectError('BAD_ANSWER');
    return { ids, history };
  };

  /** Everything that a later run needs. Called after each step, so that the position is right when the next one fails. */
  const save = (): void => {
    progress.position = { v: 1, ...position, pending: [...position.pending], later: Object.fromEntries(position.later) };
    countFailed(position);
    progress.more = position.pending.length > 0 || !position.done;
  };
  const queue = (ids: readonly string[], first: boolean): void => {
    const wanted = ids.filter(id => !knownMail.has(id));
    counts.known! += ids.length - wanted.length;
    position.pending = [...new Set(first ? [...wanted, ...position.pending] : [...position.pending, ...wanted])];
    if (position.pending.length > MAX_PENDING) throw new ConnectError('TOO_LARGE');
  };

  if (saved !== undefined && position.history !== current) {
    let found: { ids: string[]; history: string };
    try {
      found = await changes();
    } catch (error) {
      if (!isStatus(error, 404)) throw error;
      // Google keeps the history for about a week. First comes everything since the newest mail, and two days before it.
      // A mail with an older date can have arrived too, or come back from spam, so all windows are then listed again.
      const since = Math.min(position.newest || position.checked, position.checked);
      found = { ids: await list(`after:${Math.max(0, since - 2 * DAY)}`), history: current };
      position.before = null;
      position.done = false;
      counts.readAgain!++;
    }
    queue(found.ids, true);
    position.history = found.history;
  }
  position.checked = now;
  save();

  const labels = new Map<string, string>();
  for (const value of listOf(at(await session.getObject(call('labels')), 'labels'))) {
    const label = objectOf(value);
    const [id, name] = [textOf(at(label, 'id'), 200), textOf(at(label, 'name'), 1_000)];
    if (id !== undefined && name !== undefined && at(label, 'type') === 'user') labels.set(id, name);
  }
  const nameOf = (label: string): string => labels.get(label) ?? label.toLowerCase().replaceAll('_', ' ');

  const lines: string[] = [];
  const handled = new Set<string>(); // a zip with the same name twice is refused as a whole
  let requests = 0;
  let inARow = 0;

  /** False: the file is full, and the mail stays for the next run. */
  const take = async (id: string): Promise<boolean> => {
    requests++;
    let answer: Buffer;
    try {
      answer = await session.get({ ...call(`messages/${id}`, [['format', 'raw']]), maxBytes: MAX_MAIL_ANSWER_BYTES, timeMs: MAIL_TIME_MS, idleMs: MAIL_IDLE_MS });
    } catch (error) {
      if (isStatus(error, 404)) counts.gone!++; // deleted in the meantime
      else if (error instanceof ConnectError && error.code === 'TOO_LARGE') counts.tooLarge!++;
      else throw error;
      return true;
    }
    const { facts, raw } = splitAnswer(answer);
    if (at(facts, 'id') !== id) throw new ConnectError('BAD_ANSWER');
    const marks = listOf(at(facts, 'labelIds')).filter((label): label is string => textOf(label, 200) !== undefined);
    if (marks.some(label => LEFT_OUT.includes(label))) {
      counts.leftOut!++;
      return true;
    }
    if (counts.written! > 0 && zip.size + Math.ceil(raw.length * 3 / 4) > MAX_FILE_BYTES) return false;
    const received = numberText(at(facts, 'internalDate'));
    const time = received === undefined || Number(received) > 8.64e15 ? undefined : Math.floor(Number(received) / 1000);
    const line = stableJson({
      ...(time !== undefined ? { date: new Date(time * 1000).toISOString().replace(/\.\d{3}Z$/u, 'Z') } : {}),
      id, labels: marks.filter(label => label !== 'UNREAD').slice(0, 100).map(nameOf),
    })!;
    zip.begin(`${base}/mail/${id}.eml`);
    try {
      for (const piece of decoded(raw)) zip.write(piece);
    } catch (error) {
      zip.drop();
      throw error;
    }
    zip.end();
    lines.push(line);
    counts.written!++;
    if (time !== undefined && time <= now && time > position.newest) position.newest = time; // a date in the future would hide what comes before it
    return true;
  };

  /** List the next month. */
  const older = async (): Promise<void> => {
    const before = position.before ?? now;
    const last = before <= OLDEST_WINDOW;
    const after = last ? 0 : before - MONTH;
    // One second more on each side: Google does not say on which side the edge falls, and the import knows what it has.
    const until = position.before === null ? '' : ` before:${before + 1}`;
    const ids = await list(last ? until : `after:${Math.max(0, after - 1)}${until}`);
    let done = last;
    if (!last && ids.length === 0) {
      const rest = await session.getObject(call('messages', [['q', `${QUERY} before:${after + 1}`], ['maxResults', '1']]));
      done = listOf(at(rest, 'messages')).length === 0 && at(rest, 'nextPageToken') === undefined;
    }
    queue(ids, false);
    position.before = after;
    position.done = done;
    save();
  };

  /** A mail must not stop all the others when it always fails. Returns false when the trouble is not this mail's. */
  const setAside = async (id: string, error: unknown): Promise<boolean> => {
    if (!await ofOneThing(error, () => session.getObject({ ...call('profile'), tries: 1 }))) return false;
    const before = position.later.get(id);
    position.later.delete(id);
    if (position.later.size >= MAX_FAILED_MAILS) {
      const oldest = [...position.later].sort(([, a], [, b]) => a.first - b.first)[0]![0];
      position.later.delete(oldest);
      position.forgotten++;
    }
    position.later.set(id, { runs: (before?.runs ?? 0) + 1, first: before?.first ?? now, last: now });
    return true;
  };
  const isRoom = (): boolean => requests < MAX_REQUESTS && counts.written! < MAX_MAILS && zip.size <= MAX_FILE_BYTES;

  try {
    let isFull = false;
    while (isRoom()) {
      if (position.pending.length === 0) {
        if (position.done) break;
        await older();
        continue;
      }
      const id = position.pending[0]!;
      if (!handled.has(id)) {
        try {
          if (!await take(id)) {
            isFull = true;
            break;
          }
          position.later.delete(id);
          inARow = 0;
        } catch (error) {
          // Three in a row are no longer the fault of one mail. The third one stays in the queue for the next run.
          if (++inARow === FAILURES_IN_A_ROW || !await setAside(id, error)) throw error;
        }
        handled.add(id);
      }
      position.pending.shift();
    }
    // Last come the mails that failed in earlier runs, the one that waited longest first. They hold back nothing.
    inARow = 0;
    for (const [id, failed] of [...position.later].sort(([, a], [, b]) => a.last - b.last)) {
      if (isFull || !isRoom() || inARow === FAILURES_IN_A_ROW) break;
      if (handled.has(id) || (isGivenUp(failed) && now - failed.last < GIVE_UP_AFTER)) continue;
      try {
        if (!await take(id)) break;
        position.later.delete(id);
        inARow = 0;
      } catch (error) {
        inARow++;
        if (!await setAside(id, error)) throw error;
      }
    }
  } finally {
    save();
    const file = new LineFile(zip, `${base}/mail.jsonl`);
    for (const line of lines) file.add(line);
    file.end();
  }
}

export const mailCounts = () => ({ written: 0, leftOut: 0, gone: 0, tooLarge: 0, known: 0, unreadable: 0, failing: 0, givenUp: 0, readAgain: 0 });
