/**
 * The passphrase the wizard holds while it is open (A-60, owner exception to A-34; rulings W3, B3).
 *
 * - The bytes live in ONE unpooled Buffer inside the wizard process. They are never written anywhere: not to a file,
 *   a log, a response or a URL. A child process gets its own copy on stdin (`copy()`), and the caller zeroes that copy.
 * - `wipe()` zeroes the Buffer. The server calls it when the page closes, when the server stops (any reason, Ctrl+C
 *   included) and after `idleMs` without a USER STEP ACTION (`touch()`). Heartbeats never call `touch()`.
 * - Limits: JavaScript strings cannot be zeroed, so the holder takes and gives bytes only. A program running as the
 *   same user can read the process memory while the wizard is open (ARCHITECTURE 5.6).
 */
import { Buffer } from 'node:buffer';

/** Fifteen minutes (ruling W3). */
export const DEFAULT_IDLE_WIPE_MS = 15 * 60 * 1000;

export class PassphraseHolder {
  #bytes: Buffer | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  readonly #idleMs: number;
  readonly #onWipe: () => void;

  /**
   * `onWipe` runs on every `wipe`, also when nothing is held: a lock must also stop an unlock that is still being
   * checked. It does not run when `set` replaces a passphrase.
   */
  constructor(idleMs: number = DEFAULT_IDLE_WIPE_MS, onWipe: () => void = () => {}) {
    this.#idleMs = idleMs;
    this.#onWipe = onWipe;
  }

  /** Take the passphrase: it is copied into a new unpooled Buffer and `bytes` is zeroed. Starts the idle limit. */
  set(bytes: Uint8Array): void {
    this.#drop();
    const held = Buffer.alloc(bytes.length);
    held.set(bytes);
    bytes.fill(0);
    this.#bytes = held;
    this.touch();
  }

  /** True while a passphrase is held. */
  has(): boolean {
    return this.#bytes !== undefined;
  }

  /** A new unpooled copy for one child's stdin; the caller zeroes it. Undefined when nothing is held. */
  copy(): Buffer | undefined {
    if (this.#bytes === undefined) return undefined;
    const out = Buffer.alloc(this.#bytes.length);
    this.#bytes.copy(out);
    return out;
  }

  /** A user step action: restart the idle limit. Does nothing when nothing is held. */
  touch(): void {
    if (this.#bytes === undefined) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.wipe(), this.#idleMs).unref();
  }

  /** Zero and drop the held bytes and stop the idle timer. Safe to call more than once. */
  wipe(): void {
    this.#drop();
    this.#onWipe();
  }

  #drop(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#bytes?.fill(0);
    this.#bytes = undefined;
  }

  /** TEST ONLY: the held Buffer itself (not a copy), so a test can check that it is zeroed after a wipe. */
  viewForTest(): Uint8Array | undefined {
    return this.#bytes;
  }
}
