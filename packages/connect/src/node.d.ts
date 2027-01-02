// Narrow Node 24 built-in declarations for this dependency-free package (no @types/node, like the other packages).
declare module 'node:buffer' {
  export interface Buffer extends Uint8Array<ArrayBuffer> {
    subarray(start?: number, end?: number): Buffer;
    toString(encoding?: 'utf8' | 'latin1' | 'hex' | 'base64url', start?: number, end?: number): string;
    indexOf(value: number | Uint8Array, byteOffset?: number): number;
    copy(target: Uint8Array, targetStart?: number, sourceStart?: number, sourceEnd?: number): number;
    writeUInt16LE(value: number, offset: number): number;
    writeUInt32LE(value: number, offset: number): number;
  }
  export const Buffer: {
    alloc(size: number): Buffer;
    from(value: string, encoding?: 'utf8' | 'base64url'): Buffer;
    concat(values: readonly Uint8Array[], totalLength?: number): Buffer;
  };
}

declare module 'node:crypto' {
  import type { Buffer } from 'node:buffer';
  interface Hash {
    update(data: string): Hash;
    digest(): Buffer;
    digest(encoding: 'hex'): string;
  }
  export function createHash(algorithm: 'sha256'): Hash;
  export function randomBytes(count: number): Buffer;
  export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean;
}

declare module 'node:fs' {
  export interface Stats {
    isFile(): boolean;
    isDirectory(): boolean;
    isCharacterDevice(): boolean;
  }
  export function openSync(path: string, flags: 'wx', mode: number): number;
  export function closeSync(fd: number): void;
  export function existsSync(path: string): boolean;
  export function fstatSync(fd: number): Stats;
  export function ftruncateSync(fd: number, length: number): void;
  export function lstatSync(path: string): Stats;
  export function readdirSync(path: string): string[];
  export function readSync(fd: number, buffer: Uint8Array, offset: number, length: number, position: null): number;
  export function renameSync(oldPath: string, newPath: string): void;
  export function unlinkSync(path: string): void;
  export function writeSync(fd: number, buffer: Uint8Array, offset: number, length: number, position?: number): number;
}

declare module 'node:path' {
  export function isAbsolute(path: string): boolean;
  export function join(...paths: string[]): string;
}

declare module 'node:process' {
  const process: {
    argv: string[];
    env: Record<string, string | undefined>;
    exit(code: number): never;
    on(event: 'uncaughtException', listener: () => void): void;
    stderr: { write(text: string): boolean };
  };
  export default process;
}

declare module 'node:zlib' {
  export function crc32(data: Uint8Array, value?: number): number;
}

declare module 'node:http' {
  import type { Buffer } from 'node:buffer';
  export interface IncomingMessage {
    method?: string;
    url?: string;
    statusCode?: number;
    headers: Record<string, string | string[] | undefined>;
    on(event: 'data', listener: (chunk: Buffer) => void): this;
    on(event: 'end', listener: () => void): this;
    on(event: 'error', listener: (error: Error) => void): this;
  }
  export interface ServerResponse {
    statusCode: number;
    setHeader(name: string, value: string): this;
    end(body: string, callback?: () => void): this;
    on(event: 'close', listener: () => void): this;
  }
  export interface Server {
    headersTimeout: number;
    requestTimeout: number;
    maxConnections: number;
    listen(options: { port: number; host: string; exclusive: boolean }, callback: () => void): this;
    address(): { port: number } | string | null;
    close(): this;
    closeAllConnections(): void;
    on(event: 'error', listener: (error: Error) => void): this;
  }
  export interface ClientRequest {
    on(event: 'error', listener: (error: Error) => void): this;
    end(body?: Uint8Array): this;
    destroy(): this;
  }
  export interface RequestOptions {
    method: string;
    headers: Record<string, string>;
    agent: Agent;
    host: string;
    port: number;
    path: string;
  }
  export class Agent {
    constructor(options: { keepAlive: boolean; maxSockets: number });
    destroy(): void;
  }
  export function request(options: RequestOptions, listener: (response: IncomingMessage) => void): ClientRequest;
  export function createServer(listener: (request: IncomingMessage, response: ServerResponse) => void): Server;
}

declare module 'node:https' {
  import type { ClientRequest, IncomingMessage, RequestOptions } from 'node:http';
  export class Agent {
    constructor(options: { keepAlive: boolean; maxSockets: number; rejectUnauthorized: true; minVersion: 'TLSv1.2' });
    destroy(): void;
  }
  export function request(options: RequestOptions & { servername: string }, listener: (response: IncomingMessage) => void): ClientRequest;
}

declare class URLSearchParams {
  constructor(values: string | Record<string, string> | readonly (readonly [string, string])[] | string[][]);
  get(name: string): string | null;
  getAll(name: string): string[];
  toString(): string;
}

interface TimerHandle { unref(): TimerHandle }
declare function setTimeout(callback: () => void, ms: number): TimerHandle;
declare function clearTimeout(handle: TimerHandle | undefined): void;
declare const performance: { now(): number };
