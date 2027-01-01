/**
 * One run for one Google account: read what changed in each source and write it to one file. The run itself saves
 * nothing but that file. It gives back a new position for each source, and the caller stores it after the import.
 */
import { randomBytes } from 'node:crypto';
import { calendarCounts, readCalendars } from './calendar.ts';
import { contactCounts, readContacts } from './contacts.ts';
import type { ConnectError, ConnectErrorCode } from './errors.ts';
import { mailCounts, readMail } from './mail.ts';
import { refused, SOURCES } from './session.ts';
import type { Session, Source } from './session.ts';
import type { Counts, Progress, Run } from './source.ts';
import type { Json } from './values.ts';
import { ZipWriter } from './zip-writer.ts';

const READERS: Readonly<Record<Source, { read(run: Run, progress: Progress): Promise<void>; counts(): Counts }>> = {
  calendar: { read: readCalendars, counts: calendarCounts },
  contacts: { read: readContacts, counts: contactCounts },
  mail: { read: readMail, counts: mailCounts },
};

/** After one of these the other sources would only fail too. */
const STOPS_ALL: readonly ConnectErrorCode[] = ['OFFLINE', 'SIGN_IN_AGAIN', 'CLIENT'];

export interface SourceResult {
  /** `not-allowed`: the person did not give this permission. */
  readonly status: 'ok' | 'failed' | 'not-allowed';
  /** Also after a failure: what was fetched before it is in the file, and the position says so. Null: from the start. */
  readonly position: Json | null;
  /** There is more to fetch at once. */
  readonly more: boolean;
  readonly counts: Counts;
  readonly error?: { readonly code: ConnectErrorCode; readonly text: string; readonly retryAfter?: number };
}

export interface FetchResult {
  /** The name of the file in the folder. Null: nothing is new. */
  readonly file: string | null;
  readonly sources: Readonly<Record<Source, SourceResult>>;
}

export interface FetchInput {
  /** The id that the sign-in gave. */
  readonly account: string;
  readonly folder: string;
  readonly positions: Partial<Readonly<Record<Source, Json>>>;
}

export async function fetchAccount(session: Session, input: FetchInput): Promise<FetchResult> {
  const allowed = await session.sources();
  // Letters at the end: a name that ends in a number would look like one part of a larger export.
  const zip = new ZipWriter(input.folder, `google-${randomBytes(8).toString('hex')}-account`);
  const run: Run = { session, zip, base: `backthought-account/v1/google/${input.account}`, now: Math.floor(Date.now() / 1000) };
  const results = {} as Record<Source, SourceResult>;
  let stopped: ConnectError | undefined;
  try {
    for (const source of SOURCES) {
      const { read, counts } = READERS[source];
      const progress: Progress = { position: input.positions[source], counts: counts(), more: false };
      let failure = allowed.includes(source) ? stopped : undefined;
      if (allowed.includes(source) && failure === undefined) {
        try {
          await read(run, progress);
        } catch (error) {
          failure = refused(error);
          if (failure.code === 'FILE') throw failure; // the file cannot be trusted, so no position may move
          if (STOPS_ALL.includes(failure.code)) stopped = failure;
        }
      }
      results[source] = {
        status: !allowed.includes(source) ? 'not-allowed' : failure === undefined ? 'ok' : 'failed',
        position: progress.position ?? null, more: progress.more, counts: progress.counts,
        ...(failure !== undefined ? { error: { code: failure.code, text: failure.message, ...(failure.retryAfter !== undefined ? { retryAfter: failure.retryAfter } : {}) } } : {}),
      };
    }
    return { file: zip.finish() ?? null, sources: results };
  } catch (error) {
    zip.abort();
    throw error;
  }
}
