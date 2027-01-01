/**
 * Everything that comes from the provider is hostile until it is checked. These helpers read one value of a parsed
 * answer and give undefined when it has another form.
 */
import { createHash } from 'node:crypto';
import type { Buffer } from 'node:buffer';
import { ConnectError } from './errors.ts';

export type Json = Readonly<Record<string, unknown>>;

export function objectOf(value: unknown): Json | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Json : undefined;
}

/** Own fields only: an answer has no say over `constructor` or `__proto__`. */
export const at = (value: Json | undefined, name: string): unknown => (value !== undefined && Object.hasOwn(value, name) ? value[name] : undefined);

export function textOf(value: unknown, limit: number): string | undefined {
  return typeof value === 'string' && value !== '' && value.length <= limit ? value : undefined;
}

/** A list, or nothing when the field is missing. Another type is a bad answer. */
export function listOf(value: unknown): readonly unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ConnectError('BAD_ANSWER');
  return value;
}

/** Parse an answer that must be one JSON object. */
export function parseObject(bytes: Buffer): Json {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new ConnectError('BAD_ANSWER');
  }
  const found = objectOf(value);
  if (found === undefined) throw new ConnectError('BAD_ANSWER');
  return found;
}

const MAX_DEPTH = 64;

/**
 * JSON with the names of each object in a fixed order, so that the same data always gives the same bytes. Undefined: it is
 * nested deeper than anything real.
 */
export function stableJson(value: unknown, depth = 0): string | undefined {
  if (typeof value !== 'object' || value === null) return JSON.stringify(value);
  if (depth === MAX_DEPTH) return undefined;
  const parts: string[] = [];
  const isList = Array.isArray(value);
  for (const name of isList ? value.keys() : Object.keys(value).sort()) {
    const inner = stableJson((value as Record<string | number, unknown>)[name], depth + 1);
    if (inner === undefined) return undefined;
    parts.push(isList ? inner : `${JSON.stringify(name)}:${inner}`);
  }
  return isList ? `[${parts.join(',')}]` : `{${parts.join(',')}}`;
}

/** 32 hexadecimal digits that stand for an account or a calendar. Its address stays out of every path. */
export const shortHash = (kind: 'account' | 'calendar', id: string): string => createHash('sha256').update(`google ${kind}\n${id}`).digest('hex').slice(0, 32);
