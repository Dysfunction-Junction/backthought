/**
 * The drop folder (A-81): `<vault home>-drop`. While the vault is unlocked, each settled `.zip` file in it is imported.
 *
 * This file decides which file comes next and what happens to it afterwards. When to look, and how an import runs, is the
 * server's part. Nothing here deletes a file or writes over one. File names are hostile: `state()` gives them cleaned.
 */
import {
  closeSync, existsSync, lstatSync, mkdirSync, opendirSync, openSync, readdirSync, renameSync, statfsSync, unlinkSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import type { ChildResult } from './child.ts';
import { detectCloudSync } from './cloud-sync.ts';
import { inspectNoSymlinkPath, validateRawImportPath } from './import-path.ts';
import { clean, errorCode } from './read-side.ts';
import { deriveWizardState, readDropFolderOn, writeDropFolderOn } from './state.ts';

const MAX_ENTRIES = 1000;
const MAX_RESULTS = 20;
const MAX_SHOWN_NAME = 80;
const MAX_TRIES = 3;
/** After so many failed imports in a row during which the file changed, the page says so. */
const MAX_CHANGES = 3;
/** A zip without its end can still be on its way. Also how long a file that cannot be opened stops the newer ones. */
const YOUNG_MS = 2 * 60_000;
/** Less free space than this can itself be the reason of a failure. */
const LOW_DISK_BYTES = 256 * 1024 * 1024;
export const DROP_SETTLE_MS = 5000;

/** The codes of an import that prove a bad file: every `ArchiveErrorCode`, without the one that is about a folder. */
export const BAD_FILE_CODES: ReadonlySet<string> = new Set([
  'INVALID_FORMAT', 'HEADER_MISMATCH', 'INVALID_DATA_DESCRIPTOR', 'INVALID_MULTIPART', 'TRUNCATED_CENTRAL_DIRECTORY', 'BAD_OFFSET',
  'OVERLAPPING_ENTRIES', 'PATH_TRAVERSAL', 'DUPLICATE_ENTRY', 'UNSUPPORTED_COMPRESSION', 'ENCRYPTED_ENTRY', 'ENTRY_BOMB',
  'SIZE_MISMATCH', 'CRC_MISMATCH',
]);
const UNFINISHED_CODES: ReadonlySet<string> = new Set(['INVALID_FORMAT', 'TRUNCATED_CENTRAL_DIRECTORY']);
/**
 * Failures of the vault, the index or the computer. They never count against a file. `ERASED` is not here: in an import it
 * means that the file holds records of an erased collection, and that stays so.
 */
export const MACHINE_CODES: ReadonlySet<string> = new Set([
  'BUSY', 'IO', 'TIMEOUT', 'INTERRUPTED', 'USAGE', 'NO_VAULT', 'LINKED_FOLDER', 'INVALID_HOME_POINTER', 'ARCHIVE_CHANGED', 'PRE_PROFILE_VAULT',
  'REKEY_IN_PROGRESS', 'VAULT_DAMAGED', 'INDEX_DAMAGED',
  'AUTH', 'MAC', 'KEY', 'KDF', 'VERSION', 'INVENTORY', 'CHAIN', 'SIGNATURE', 'HEAD', 'ANCHOR', 'FILE', 'FILE_SIZE', 'FILE_HASH',
  'SEQUENCE', 'LENGTH', 'SCHEMA', 'CANONICAL',
  'ADDON', 'FORMAT', 'CONFIG', 'EXTENSION', 'PLAIN_POLICY', 'PROJECTION', 'KEYRING_OLDER',
]);

const USE_FORM = 'put all parts in one folder and choose part 1 in the form on this page.';
const PART_OF_SET = `Part of a larger export. To import it, ${USE_FORM}`;
const PART_ONE_DONE = 'Part 1 of this export was imported already, and is in Imported. To import the rest, '
  + USE_FORM;
const IN_USE = 'Another program is using this file, or BackThought may not read it.';
const NOT_REAL_FILE = 'This is a link, not a real file. BackThought leaves it alone.';
const BAD_NAME = 'BackThought cannot use this file name. Give the file another name.';
const NOT_KNOWN = 'BackThought does not know this file. If it is a ChatGPT or Claude export, or notes, use the form on this page.';
const NOT_READABLE = 'No record in this file could be read.';
const NO_RESULT = 'The import ended without a result.';
const CHANGED = 'The file changed meanwhile. BackThought imports it again.';
const KEEPS_CHANGING = 'This file keeps changing. BackThought tries again when it stays the same.';
const NOT_MOVED = 'BackThought could not move this file to its subfolder, so it stays here and is not imported again now. '
  + 'Another program may be using it.';
export const DROP_STOPPED = 'You stopped the import.';

/** The same answer as the importers' `parsePartName`, which this package cannot import (a test compares them). */
export function partOf(name: string): { prefix: string; ordinal: number; isTakeoutPart: boolean } | undefined {
  const match = /^(.+)-(\d+)\.zip$/i.exec(name);
  if (match === null) return undefined;
  return { prefix: match[1]!, ordinal: Number.parseInt(match[2]!, 10), isTakeoutPart: /^takeout(?:$|-)/i.test(match[1]!) };
}

interface Stamp { readonly size: bigint; readonly mtimeNs: bigint; readonly dev: bigint; readonly ino: bigint }

const sameStamp = (a: Stamp, b: Stamp): boolean => a.size === b.size && a.mtimeNs === b.mtimeNs
  && (a.ino === 0n || b.ino === 0n || (a.ino === b.ino && a.dev === b.dev));

/** One state of one file. Another stamp under the same name is another file, and starts again. */
interface DroppedFile {
  readonly name: string;
  readonly stamp: Stamp;
  /** When this stamp was first seen. */
  since: number;
  tries: number;
  /** It looked cut off while it was young. */
  unfinished: boolean;
  /** Since when it cannot be opened for reading. */
  blockedSince?: number;
  /** It is done with, but it could not be moved. */
  stuck: boolean;
}

export interface DropResult {
  readonly name: string;
  readonly at: string;
  readonly result: 'imported' | 'refused' | 'failed';
  readonly added?: number;
  readonly present?: number;
  readonly skipped?: number;
  readonly erased?: number;
  readonly reason?: string;
  /** What happened to the file itself, when it did not go to its subfolder. */
  readonly note?: string;
}

export interface DropState {
  readonly on: boolean;
  readonly path: string;
  readonly cloudWarning: string | null;
  /** Why nothing in the folder can be imported. */
  readonly problem: string | null;
  /** Why the queue waits for the next unlock or "Look now". */
  readonly paused: string | null;
  readonly waiting: number;
  readonly held: number;
  /** The first of the files that wait for the person, with the reason. */
  readonly heldFiles: readonly { name: string; reason: string }[];
  readonly otherFiles: number;
  readonly current: string | null;
  readonly results: readonly DropResult[];
}

export interface DropHost {
  /** Import one file. Undefined: it could not start, and nothing happened. */
  importFile(path: string): Promise<ChildResult | undefined>;
  readonly env?: Record<string, string | undefined>;
  now?(): number;
  lowDisk?(bytes: bigint): boolean;
  readonly settleMs?: number;
}

export type DropSwitch = { ok: true } | { ok: false; error: string; needsCloudAck?: true };

function folderProblem(path: string): string | undefined {
  const found = inspectNoSymlinkPath(path, process.platform);
  if (!found.ok) {
    return found.reason === 'symlink' ? 'The path of the drop folder goes through a link. BackThought needs a real folder there.'
      : 'The drop folder is missing. Turn it off and on again to make a new one.';
  }
  if (!found.st.isDirectory()) return 'There is a file where the drop folder should be. Move it to another place.';
  return deriveWizardState(path).vaultExists ? 'There is a BackThought vault in that folder, so it cannot be the drop folder.' : undefined;
}

/**
 * Move `from` into the folder `target` under its own name, or `name (2).zip` and so on. Node's rename replaces a file, so the
 * new name is first taken with an empty file, which the system refuses (`wx`) when the name exists. The rename then replaces
 * that empty file only. A hard link would do the same, but not on exFAT. Throws when it does not work. False: the file is
 * another one than `same` accepts, and nothing was moved.
 */
function moveInto(from: string, target: string, name: string, same: () => boolean): boolean {
  if (!existsSync(target)) mkdirSync(target, { mode: 0o700 });
  const found = inspectNoSymlinkPath(target, process.platform);
  if (!found.ok || !found.st.isDirectory()) throw new Error('not a real folder');
  const stem = name.slice(0, -4);
  for (let n = 1; ; n++) {
    const to = join(target, n === 1 ? name : `${stem} (${n})${name.slice(-4)}`);
    try {
      closeSync(openSync(to, 'wx', 0o600));
    } catch (error) {
      if ((error as { code?: unknown }).code === 'EEXIST' || existsSync(to)) continue;
      throw error;
    }
    let moved = false;
    try {
      if (same()) {
        renameSync(from, to);
        moved = true;
      }
    } finally {
      if (!moved && lstatSync(to).size === 0) unlinkSync(to); // our own empty file
    }
    return moved;
  }
}

/** A file name for the page: no control characters or direction overrides, on one line, the middle cut out when long. */
function shownName(name: string): string {
  const text = [...clean(name).replace(/\s+/gu, ' ').trim()];
  return text.length <= MAX_SHOWN_NAME ? text.join('') : `${text.slice(0, 50).join('')}...${text.slice(-25).join('')}`;
}

/** The four numbers of an import, or undefined when its answer does not have them. */
function numbersOf(json: unknown) {
  const { itemsAdded: added, itemsAlreadyPresent: present, itemsSkipped: skipped, itemsRefusedRedacted: erased } =
    (typeof json === 'object' && json !== null ? json : {}) as Record<string, unknown>;
  const numbers = { added, present, skipped, erased };
  return Object.values(numbers).every(value => Number.isSafeInteger(value)) ? numbers as Record<keyof typeof numbers, number> : undefined;
}

export class DropFolder {
  readonly home: string;
  readonly path: string;
  readonly #host: DropHost;
  #files = new Map<string, DroppedFile>();
  #held = new Map<string, string>();
  #queue: string[] = [];
  #otherFiles = 0;
  #problem: string | undefined;
  #paused: string | undefined;
  #current: string | undefined;
  #running = false;
  /** For each name: how many imports in a row failed while the file changed. */
  readonly #changes = new Map<string, number>();
  #results: DropResult[] = [];

  constructor(home: string, host: DropHost) {
    this.home = home;
    this.path = `${resolve(home)}-drop`; // `resolve` drops a separator at the end, which would put it inside the vault
    this.#host = host;
  }

  #now(): number {
    return this.#host.now?.() ?? Date.now();
  }

  isOn(): boolean {
    return readDropFolderOn(this.home);
  }

  /** Make the folder when it is missing. A folder that a cloud program copies needs `confirmed`. */
  turnOn(confirmed: boolean): DropSwitch {
    const found = inspectNoSymlinkPath(this.path, process.platform);
    const missing = !found.ok && found.reason === 'not_found';
    const problem = missing ? undefined : folderProblem(this.path);
    if (problem !== undefined) return { ok: false, error: problem };
    const warning = this.#cloudWarning();
    if (warning !== null && !confirmed) return { ok: false, needsCloudAck: true, error: warning };
    try {
      if (missing) mkdirSync(this.path, { mode: 0o700 });
      const now = folderProblem(this.path);
      if (now !== undefined) return { ok: false, error: now };
      writeDropFolderOn(this.home, true);
    } catch {
      return { ok: false, error: 'BackThought could not make the drop folder.' };
    }
    this.resume();
    return { ok: true };
  }

  turnOff(): DropSwitch {
    try {
      writeDropFolderOn(this.home, false);
    } catch {
      return { ok: false, error: 'BackThought could not save this change.' };
    }
    return { ok: true };
  }

  pause(reason: string): void {
    this.#paused = reason;
  }

  /** The person unlocked the vault or pressed "Look now". */
  resume(): void {
    this.#paused = undefined;
  }

  /** Look at the folder, then import file after file while `mayStart()` says so. Never rejects, and runs once at a time. */
  async run(mayStart: () => boolean): Promise<void> {
    if (!this.isOn()) return;
    let next = this.#look();
    if (this.#running) return;
    this.#running = true;
    try {
      while (next !== undefined && this.#paused === undefined && mayStart() && this.isOn()) {
        this.#current = next.name;
        let result: ChildResult | undefined;
        try {
          result = await this.#host.importFile(join(this.path, next.name));
        } finally {
          this.#current = undefined;
        }
        if (result === undefined) return;
        // No waiting from here to the end of the move: when the page is closed, the server ends right after the import.
        const changes = this.#changes.get(next.name);
        this.#finish(next, result);
        if (this.#changes.get(next.name) === changes) this.#changes.delete(next.name); // it ended in another way
        next = this.#look();
      }
    } catch {
      this.pause(NO_RESULT);
    } finally {
      this.#running = false;
    }
  }

  state(): DropState {
    const on = this.isOn();
    return {
      on,
      path: this.path,
      cloudWarning: this.#cloudWarning(),
      problem: on ? this.#problem ?? null : null,
      paused: on ? this.#paused ?? null : null,
      waiting: on ? this.#queue.filter(name => name !== this.#current).length : 0,
      held: on ? this.#held.size : 0,
      heldFiles: !on ? [] : [...this.#held].slice(0, MAX_RESULTS).map(([name, reason]) => ({ name: shownName(name), reason })),
      otherFiles: on ? this.#otherFiles : 0,
      current: this.#current === undefined ? null : shownName(this.#current),
      results: this.#results,
    };
  }

  #cloudWarning(): string | null {
    const provider = detectCloudSync(this.path, this.#host.env ?? process.env);
    return provider === null ? null
      : `This folder looks like it is synced by ${provider}. Its files are not encrypted, so ${provider} gets a copy of them.`;
  }

  #stamp(name: string): Stamp | undefined {
    try {
      const stat = lstatSync(join(this.path, name), { bigint: true });
      return stat.isFile() ? stat : undefined;
    } catch {
      return undefined;
    }
  }

  /** Read the folder. The file to import now: the oldest one, or none while that one is not ready (A-78: the order matters). */
  #look(): DroppedFile | undefined {
    const before = this.#files;
    this.#held = new Map();
    this.#queue = [];
    this.#otherFiles = 0;
    this.#problem = folderProblem(this.path);
    if (this.#problem !== undefined) return undefined;
    const names: string[] = [];
    try {
      const folder = opendirSync(this.path);
      try {
        let count = 0;
        for (let entry = folder.readSync(); entry !== null; entry = folder.readSync()) {
          if (++count > MAX_ENTRIES) {
            // Without the whole list, the oldest file and the parts of an export are not known.
            this.#otherFiles = 0;
            this.#problem = `The drop folder holds more than ${MAX_ENTRIES.toLocaleString('en')} files and folders. Move some of them to another place. `
              + 'Until then, BackThought imports nothing from it.';
            return undefined;
          }
          if (entry.isDirectory()) continue;
          if (entry.name.toLowerCase().endsWith('.zip')) names.push(entry.name);
          else this.#otherFiles++;
        }
      } finally {
        folder.closeSync();
      }
    } catch {
      this.#problem = 'BackThought cannot read the drop folder.';
      return undefined;
    }

    const now = this.#now();
    this.#files = new Map(); // not before the list is complete: what is known of a file outlives a failed look
    for (const name of names) {
      const stamp = this.#stamp(name);
      if (stamp === undefined) {
        if (existsSync(join(this.path, name))) this.#held.set(name, NOT_REAL_FILE);
        continue;
      }
      const known = before.get(name);
      const file = known !== undefined && sameStamp(known.stamp, stamp) ? known
        : { name, stamp, since: now, tries: 0, unfinished: false, stuck: false };
      if (file.since > now) file.since = now; // the clock went back
      this.#files.set(name, file);
    }
    this.#holdParts();
    for (const { name, stuck } of this.#files.values()) {
      if (validateRawImportPath(join(this.path, name)) !== join(this.path, name)) this.#held.set(name, BAD_NAME);
      else if (stuck) this.#held.set(name, NOT_MOVED);
    }

    let queue = [...this.#files.values()].filter(file => !this.#held.has(file.name))
      .sort((a, b) => (a.stamp.mtimeNs < b.stamp.mtimeNs ? -1 : a.stamp.mtimeNs > b.stamp.mtimeNs ? 1 : a.name < b.name ? -1 : 1));
    const ready = (file: DroppedFile) => now - file.since >= (this.#host.settleMs ?? DROP_SETTLE_MS) && !(file.unfinished && this.#isYoung(file));
    let next: DroppedFile | undefined;
    for (const file of queue) {
      if (!ready(file)) break;
      if (this.#canOpen(file.name)) {
        delete file.blockedSince;
        next = file;
        break;
      }
      file.blockedSince = Math.min(file.blockedSince ?? now, now);
      if (now - file.blockedSince < YOUNG_MS) break;
      this.#held.set(file.name, IN_USE);
    }
    queue = queue.filter(file => !this.#held.has(file.name));
    this.#queue = queue.map(file => file.name);
    return next;
  }

  /** Without this, a file that another program holds would end every import with an error of the computer. */
  #canOpen(name: string): boolean {
    try {
      closeSync(openSync(join(this.path, name), 'r'));
      return true;
    } catch {
      return false;
    }
  }

  /** The names of the exports whose part 1 is in `Imported`, also as `name (2).zip`. */
  #importedSets(): ReadonlySet<string> {
    const folder = join(this.path, 'Imported');
    try {
      if (!inspectNoSymlinkPath(folder, process.platform).ok) return new Set();
      return new Set(readdirSync(folder).map(name => partOf(name.replace(/ \(\d+\)(?=\.zip$)/iu, '')))
        .filter(part => part?.ordinal === 1).map(part => part!.prefix));
    } catch {
      return new Set();
    }
  }

  /** The command itself reads all parts of an export when it gets part 1, so none of them is a file of its own. */
  #holdParts(): void {
    const sets = new Map<string, { names: string[]; first: boolean }>();
    let imported: ReadonlySet<string> | undefined;
    for (const name of this.#files.keys()) {
      const part = partOf(name);
      if (part === undefined) continue;
      if (part.isTakeoutPart && part.ordinal > 1) this.#held.set(name, (imported ??= this.#importedSets()).has(part.prefix) ? PART_ONE_DONE : PART_OF_SET);
      const set = sets.get(part.prefix) ?? { names: [], first: false };
      set.names.push(name);
      if (part.ordinal === 1) set.first = true;
      sets.set(part.prefix, set);
    }
    for (const { names, first } of sets.values()) if (first && names.length > 1) for (const name of names) this.#held.set(name, PART_OF_SET);
  }

  /** A file time in the future counts from the first look, so it does not wait for ever. */
  #isYoung(file: DroppedFile): boolean {
    return this.#now() - Math.min(Number(file.stamp.mtimeNs / 1_000_000n), file.since) < YOUNG_MS;
  }

  #report(name: string, result: DropResult['result'], more: Partial<DropResult> = {}): void {
    this.#results = [{ name: shownName(name), at: new Date(this.#now()).toISOString(), result, ...more }, ...this.#results].slice(0, MAX_RESULTS);
  }

  /** A note when the file could not be moved, and `CHANGED` when it is not the imported one any more. */
  #move(file: DroppedFile, folder: 'Imported' | 'Not imported'): string | undefined {
    try {
      if (folderProblem(this.path) !== undefined) throw new Error('not the same folder');
      const moved = moveInto(join(this.path, file.name), join(this.path, folder), file.name, () => this.#isSame(file));
      return moved ? undefined : CHANGED;
    } catch {
      if (!this.#isSame(file)) return CHANGED;
      file.stuck = true;
      return NOT_MOVED;
    }
  }

  #isSame(file: DroppedFile): boolean {
    const stamp = this.#stamp(file.name);
    return stamp !== undefined && sameStamp(stamp, file.stamp);
  }

  /** Nothing is known of the new file yet, so there is no pause; one line for the person, not one for each round. */
  #changed(name: string): void {
    if (this.#stamp(name) === undefined) return;
    const changes = (this.#changes.get(name) ?? 0) + 1;
    this.#changes.set(name, changes);
    if (changes === MAX_CHANGES) this.#report(name, 'failed', { reason: KEEPS_CHANGING });
  }

  #refuse(file: DroppedFile, reason: string): void {
    const note = this.#move(file, 'Not imported');
    if (note === CHANGED) this.#changed(file.name);
    else this.#report(file.name, 'refused', { reason, ...(note === undefined ? {} : { note }) });
  }

  #finish(started: DroppedFile, result: ChildResult): void {
    const { name } = started;
    if (result.killed && result.code !== 0) return this.pause(DROP_STOPPED);
    const numbers = result.code === 0 ? numbersOf(result.json) : undefined;
    if (numbers !== undefined) {
      const { added, present, skipped, erased } = numbers;
      if (added + present + erased === 0) return this.#refuse(started, skipped > 0 ? NOT_READABLE : NOT_KNOWN);
      const moved = this.#move(started, 'Imported');
      const note = moved === CHANGED && this.#stamp(name) === undefined ? undefined : moved; // it is gone: nothing to import again
      return this.#report(name, 'imported', { ...numbers, ...(note === undefined ? {} : { note }) });
    }

    const code = result.code === 0 ? undefined : errorCode(result.errorLine);
    const message = code === undefined ? NO_RESULT : clean(result.errorLine);
    if (code !== 'AUTH') {
      // The failure is about a file that is not there any more, or that is now a part of a larger export.
      if (!this.#isSame(started)) return this.#changed(name);
      this.#look();
      if (this.#held.has(name)) return;
    }
    if (code !== undefined && BAD_FILE_CODES.has(code)) {
      if (UNFINISHED_CODES.has(code) && this.#isYoung(started)) started.unfinished = true;
      else this.#refuse(started, message);
      return;
    }
    const counts = (code === undefined || !MACHINE_CODES.has(code)) && !this.#lowDisk(started.stamp.size);
    if (counts && ++started.tries >= MAX_TRIES) return this.#refuse(started, message);
    this.#report(name, 'failed', { reason: message });
    this.pause(message);
  }

  /** A full disk can look like an internal error of the database. */
  #lowDisk(bytes: bigint): boolean {
    if (this.#host.lowDisk !== undefined) return this.#host.lowDisk(bytes);
    try {
      const { bavail, bsize } = statfsSync(this.home);
      return Number(bavail) * Number(bsize) < Math.max(LOW_DISK_BYTES, 2 * Number(bytes));
    } catch {
      return true;
    }
  }
}
