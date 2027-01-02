/** What the three sources of an account share. */
import { ConnectError } from './errors.ts';
import { StatusError } from './network.ts';
import type { Session } from './session.ts';
import { at, textOf } from './values.ts';
import type { Json } from './values.ts';
import type { ZipWriter } from './zip-writer.ts';

/** The import reads lines up to 8 MiB. */
export const MAX_LINE_CHARS = 2 * 1024 * 1024; // one character takes at most 4 bytes here
/** A file with more than this ends the run. The next run goes on. */
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_PAGES = 20_000;

export interface Run {
  readonly session: Session;
  readonly zip: ZipWriter;
  /** The folder inside the zip. */
  readonly base: string;
  /** Seconds since 1970. */
  readonly now: number;
  /** Gmail ids that are not downloaded again. */
  readonly knownMail: ReadonlySet<string>;
}

export type Counts = Record<string, number>;

/**
 * How far a source has come. It is kept up to date while the source is read, so that it is right also when a later
 * request fails: everything before it is in the file.
 */
export interface Progress {
  /** For the next run. Undefined: from the start. The caller saves it after the import, and never before. */
  position: Json | undefined;
  readonly counts: Counts;
  more: boolean;
}

/** All pages of a list. An answer that never ends, or that leads back to the same page, is refused. */
export async function* pagesOf(read: (pageToken: string | undefined) => Promise<Json>): AsyncGenerator<Json> {
  const seen = new Set<string>();
  let token: string | undefined;
  for (;;) {
    const page = await read(token);
    yield page;
    const next = at(page, 'nextPageToken');
    if (next === undefined || next === '') return;
    token = textOf(next, 16 * 1024);
    if (token === undefined || seen.has(token) || seen.size === MAX_PAGES) throw new ConnectError('BAD_ANSWER');
    seen.add(token);
  }
}

/** After one of these, nothing else that is asked in this run can work. Google's limit counts for a whole interface. */
const ENDS_A_SOURCE: readonly string[] = ['OFFLINE', 'SIGN_IN_AGAIN', 'CLIENT', 'FILE', 'LIMIT', 'INTERNAL'];

/**
 * Is a failure the fault of one thing (a mail, a calendar), so that the next one can be read? One that is cut off or
 * too slow looks like a broken connection. So `small`, a request that always works, is asked once.
 */
export async function ofOneThing(error: unknown, small: () => Promise<unknown>): Promise<boolean> {
  if (error instanceof StatusError) return true;
  if (!(error instanceof ConnectError)) return false;
  if (error.code === 'OFFLINE') return small().then(() => true, () => false);
  return !ENDS_A_SOURCE.includes(error.code);
}

export const page = (token: string | undefined): readonly (readonly [string, string])[] => (token === undefined ? [] : [['pageToken', token]]);

/** A marker for changes. A longer one is no marker of Google. */
export const markerOf = (value: unknown): string | undefined => textOf(value, 16 * 1024);
