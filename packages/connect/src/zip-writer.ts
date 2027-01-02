/**
 * The file of one run: a zip without compression, written entry by entry, so that nothing waits in memory. It has the
 * name `<name>.part` until it is complete. The import reads `.zip` files only, so it never sees half of one.
 */
import { Buffer } from 'node:buffer';
import { closeSync, existsSync, ftruncateSync, openSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { ConnectError } from './errors.ts';

/** The plain zip format ends at 4 GiB and 65,535 entries. A run stops long before. */
const MAX_BYTES = 3 * 1024 ** 3;
const MAX_ENTRIES = 60_000;
const UTF8_NAMES = 0x0800;
const NO_DATE = 0x5821; // 1 January 2024: the time of the run is nobody's business

interface Entry { readonly name: Buffer; readonly start: number; crc: number; size: number }

/** Run one step of writing. A foreign error names a path, so it becomes ours. */
function file<Result>(step: () => Result): Result {
  try {
    return step();
  } catch (error) {
    throw error instanceof ConnectError ? error : new ConnectError('FILE');
  }
}

export class ZipWriter {
  readonly #folder: string;
  readonly #name: string;
  readonly #entries: Entry[] = [];
  #fd: number | undefined;
  #made = false;
  #offset = 0;
  #open: Entry | undefined;

  /** Nothing is made on the disk before the first entry. */
  constructor(folder: string, name: string) {
    this.#folder = folder;
    this.#name = name;
  }

  /** Bytes written so far. */
  get size(): number {
    return this.#offset;
  }

  #append(bytes: Uint8Array): void {
    if (this.#offset + bytes.length > MAX_BYTES) throw new ConnectError('TOO_LARGE');
    file(() => {
      for (let done = 0; done < bytes.length;) done += writeSync(this.#fd!, bytes, done, bytes.length - done, this.#offset + done);
    });
    this.#offset += bytes.length;
  }

  #header(entry: Entry): Buffer {
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(UTF8_NAMES, 6);
    header.writeUInt16LE(NO_DATE, 12);
    header.writeUInt32LE(entry.crc, 14);
    header.writeUInt32LE(entry.size, 18);
    header.writeUInt32LE(entry.size, 22);
    header.writeUInt16LE(entry.name.length, 26);
    return header;
  }

  begin(name: string): void {
    if (this.#open !== undefined || this.#entries.length === MAX_ENTRIES) throw new ConnectError('INTERNAL');
    this.#fd ??= file(() => openSync(join(this.#folder, `${this.#name}.part`), 'wx', 0o600));
    this.#made = true;
    const entry: Entry = { name: Buffer.from(name, 'utf8'), start: this.#offset, crc: 0, size: 0 };
    this.#append(this.#header(entry)); // its sizes are written at the end of the entry
    this.#append(entry.name);
    this.#open = entry;
  }

  write(bytes: Uint8Array): void {
    const entry = this.#open!;
    this.#append(bytes);
    entry.crc = crc32(bytes, entry.crc);
    entry.size += bytes.length;
  }

  end(): void {
    const entry = this.#open!;
    const header = this.#header(entry);
    file(() => { if (writeSync(this.#fd!, header, 0, header.length, entry.start) !== header.length) throw new ConnectError('FILE'); });
    this.#entries.push(entry);
    this.#open = undefined;
  }

  /** Take back the entry that is open. */
  drop(): void {
    this.#offset = this.#open!.start;
    this.#open = undefined;
  }

  /** The name of the finished file, or undefined when there was nothing to write. */
  finish(): string | undefined {
    if (this.#open !== undefined) throw new ConnectError('INTERNAL');
    if (this.#entries.length === 0) {
      this.abort();
      return undefined;
    }
    const start = this.#offset;
    for (const entry of this.#entries) {
      const header = Buffer.alloc(46);
      header.writeUInt32LE(0x02014b50, 0);
      header.writeUInt16LE(20, 4);
      this.#header(entry).copy(header, 6, 4, 30); // the same fields, in the same order
      header.writeUInt32LE(entry.start, 42);
      this.#append(header);
      this.#append(entry.name);
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(this.#entries.length, 8);
    end.writeUInt16LE(this.#entries.length, 10);
    end.writeUInt32LE(this.#offset - start, 12);
    end.writeUInt32LE(start, 16);
    this.#append(end);
    const name = `${this.#name}.zip`;
    try {
      file(() => {
        ftruncateSync(this.#fd!, this.#offset); // a dropped entry can have been longer than what came after it
        closeSync(this.#fd!);
        this.#fd = undefined;
        if (existsSync(join(this.#folder, name))) throw new ConnectError('FILE');
        renameSync(join(this.#folder, `${this.#name}.part`), join(this.#folder, name));
      });
    } catch (error) {
      this.abort();
      throw error;
    }
    this.#made = false;
    return name;
  }

  /** Remove the unfinished file. */
  abort(): void {
    if (!this.#made) return;
    this.#made = false;
    try { if (this.#fd !== undefined) closeSync(this.#fd); } catch { /* it is removed anyway */ }
    this.#fd = undefined;
    try { unlinkSync(join(this.#folder, `${this.#name}.part`)); } catch { /* the caller clears the folder at the next start */ }
  }
}

/** A file with one JSON object in each line. It is only in the zip when it has a line. */
export class LineFile {
  readonly #zip: ZipWriter;
  readonly #name: string;
  #begun = false;

  constructor(zip: ZipWriter, name: string) {
    this.#zip = zip;
    this.#name = name;
  }

  add(line: string): void {
    if (!this.#begun) this.#zip.begin(this.#name);
    this.#begun = true;
    this.#zip.write(Buffer.from(`${line}\n`, 'utf8'));
  }

  end(): void {
    if (this.#begun) this.#zip.end();
    this.#begun = false;
  }
}
