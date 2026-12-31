import { IndexError } from './driver.ts';
import type { SqlDriver, SqlValue } from './driver.ts';
import { assertFtsQuery, plainQuery } from './query.ts';

export interface ItemFilters {
  /** Item date (`source_at`): inclusive lower and exclusive upper bound. Either one leaves out undated items. */
  from?: string;
  until?: string;
  /** One source, or items of any of these. */
  source?: string | readonly string[];
  profile?: string;
  collection?: string;
  /** A-76: leave out items at the levels of `SENSITIVE`. For what a screen shows; it protects nothing. */
  hideSensitive?: boolean;
}

const SENSITIVE = "('secret', 'child', 'clinical')";

export interface SearchOptions extends ItemFilters {
  /** Import time: inclusive lower and exclusive upper bound. */
  importedFrom?: string;
  importedUntil?: string;
  tier?: string;
  limit?: number;
  /** Which matches fill the limit, and their order: the best (default), or the newest by item date with undated last. */
  sort?: 'best' | 'newest';
  /** The query is a raw FTS5 expression. Default: plain words (`plainQuery`). */
  fts?: boolean;
}

export interface IndexedItem {
  item_id: string;
  event_seq: number;
  source: string;
  /** The item's own date, or null when it has none. */
  source_at: string | null;
  imported_at: string;
  title: string | null;
  mime: string | null;
  /** The start of the item's text (its first chunk), or null when it has no text. */
  head: string | null;
}

export interface SearchHit extends IndexedItem {
  snippet: string;
  score: number;
}

export interface TimelineCursor {
  /** Null: the position is among the undated items, which come last. */
  sourceAt: string | null;
  eventSeq: number;
}

export interface TimelineOptions extends ItemFilters {
  limit?: number;
  before?: TimelineCursor;
  /** Also list items without a date, after the dated ones. */
  undated?: boolean;
}

export interface TimelinePage {
  items: IndexedItem[];
  /** The cursor of the next page, or null when this page is the last one. */
  next: TimelineCursor | null;
}

function checkLimit(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
    throw new IndexError('PROJECTION', 'The limit must be between 1 and 1000.');
  }
  return limit;
}

function where(conditions: readonly (readonly [string, SqlValue | undefined])[]): { sql: string[]; values: SqlValue[] } {
  const given = conditions.filter((entry): entry is readonly [string, SqlValue] => entry[1] !== undefined);
  return { sql: given.map(([column]) => `${column} ?`), values: given.map(([, value]) => value) };
}

/** `where` for item filters. Several sources are one condition; an empty list matches nothing. */
function whereItems(options: ItemFilters, more: readonly (readonly [string, SqlValue | undefined])[] = []) {
  const { sql, values } = where([...itemFilters(options), ...more]);
  if (options.source !== undefined) {
    const sources = typeof options.source === 'string' ? [options.source] : options.source;
    sql.push(`i.source IN (${sources.map(() => '?').join(', ')})`);
    values.push(...sources);
  }
  if (options.hideSensitive) sql.push(`(i.sensitivity IS NULL OR i.sensitivity NOT IN ${SENSITIVE})`);
  return { sql, values };
}

const optionalDate = (value: string | undefined) => (value === undefined ? undefined : importDate(value));

const itemFilters = (options: ItemFilters) => [
  // A comparison with NULL is never true, so a date bound leaves out undated items.
  ['i.source_at >=', optionalDate(options.from)],
  ['i.source_at <', optionalDate(options.until)],
  ['i.profile =', options.profile],
  ['i.collection =', options.collection],
] as const;

const headStatement = (db: SqlDriver) => {
  const read = db.prepare('SELECT text FROM chunks WHERE item_id=? AND ord=0');
  return (itemId: string) => (read.get(itemId)?.text as string | undefined) ?? null;
};

/** A-76: does the vault hold an item at the hidden levels that these filters (and words) would show? */
export function hidesSensitive(db: SqlDriver, options: SearchOptions | TimelineOptions, query?: string): boolean {
  const search: SearchOptions = query === undefined ? {} : options;
  const { sql, values } = whereItems({ ...options, hideSensitive: false }, [
    ['i.imported_at >=', optionalDate(search.importedFrom)],
    ['i.imported_at <', optionalDate(search.importedUntil)],
    ['i.tier =', search.tier],
  ]);
  sql.push(`i.sensitivity IN ${SENSITIVE}`);
  if (query === undefined && !(options as TimelineOptions).undated) sql.push('i.source_at IS NOT NULL'); // = `timeline`
  if (query === undefined) return db.prepare(`SELECT 1 FROM items i WHERE ${sql.join(' AND ')} LIMIT 1`).get(...values) !== undefined;
  const expression = search.fts ? query : plainQuery(db, query);
  if (!query.trim() || expression === undefined) return false;
  return db.prepare(`SELECT 1 FROM chunks_fts JOIN chunks c ON c.chunk_id=chunks_fts.rowid JOIN items i USING (item_id)
    WHERE ${['chunks_fts MATCH ?', ...sql].join(' AND ')} LIMIT 1`).get(expression, ...values) !== undefined;
}

/** Search plain words, or a raw FTS5 expression with `fts`. Keeps the best chunk of each item; order: `sort`. */
export function search(db: SqlDriver, query: string, options: SearchOptions = {}): SearchHit[] {
  const limit = checkLimit(options.limit ?? 20);
  if (!query.trim()) return [];
  const { sql, values } = whereItems(options, [
    ['i.imported_at >=', optionalDate(options.importedFrom)],
    ['i.imported_at <', optionalDate(options.importedUntil)],
    ['i.tier =', options.tier],
  ]);
  const expression = options.fts ? query : plainQuery(db, query);
  if (expression === undefined) return [];
  if (options.fts) assertFtsQuery(db, expression);

  // Stream matches from FTS5's own cursor. The ranking buffer holds at most
  // one chunk per result, even when the query matches the entire corpus.
  type Candidate = Omit<SearchHit, 'head'> & { chunk_id: string };
  const best = new Map<string, Candidate>();
  const byScore = (a: Candidate, b: Candidate) => a.score - b.score ||
    (a.item_id < b.item_id ? -1 : Number(a.item_id > b.item_id));
  // The timeline's order. '' sorts below every date, so undated items are last.
  const byDate = (a: Candidate, b: Candidate) => {
    const [x, y] = [a.source_at ?? '', b.source_at ?? ''];
    return x === y ? b.event_seq - a.event_seq : x > y ? -1 : 1;
  };
  const compare = options.sort === 'newest' ? byDate : byScore;
  let worst: Candidate | undefined;
  const rows = db.prepare(`
    SELECT i.item_id, i.event_seq, i.source, i.source_at, i.imported_at, i.title, i.mime,
      CAST(c.chunk_id AS TEXT) AS chunk_id,
      snippet(chunks_fts, 0, '', '', ' ... ', 16) AS snippet, bm25(chunks_fts) AS score
    FROM chunks_fts JOIN chunks c ON c.chunk_id=chunks_fts.rowid
    JOIN items i USING (item_id) WHERE ${['chunks_fts MATCH ?', ...sql].join(' AND ')}
  `).iterate(expression, ...values) as IterableIterator<unknown>;
  for (const row of rows) {
    const candidate = row as Candidate;
    const previous = best.get(candidate.item_id);
    if (previous) {
      if (candidate.score > previous.score || (candidate.score === previous.score &&
          BigInt(candidate.chunk_id) >= BigInt(previous.chunk_id))) continue;
    } else if (worst && best.size === limit) {
      if (compare(candidate, worst) >= 0) continue;
      best.delete(worst.item_id);
    }
    best.set(candidate.item_id, candidate);
    worst = undefined;
    for (const hit of best.values()) {
      if (!worst || compare(hit, worst) > 0) worst = hit;
    }
  }
  const head = headStatement(db);
  return [...best.values()].sort(compare).map(({ chunk_id: _chunk, ...hit }) => ({ ...hit, head: head(hit.item_id) }));
}

/** Items, newest first by item date, then by event number. Undated items come last, and only with `undated`. */
export function timeline(db: SqlDriver, options: TimelineOptions = {}): TimelinePage {
  const limit = checkLimit(options.limit ?? 50);
  const { sql, values } = whereItems(options);
  if (!options.undated) sql.push('i.source_at IS NOT NULL');
  const { before } = options;
  if (before?.sourceAt === null) {
    sql.push('i.source_at IS NULL AND i.event_seq < ?');
    values.push(before.eventSeq);
  } else if (before) {
    sql.push('((i.source_at, i.event_seq) < (?, ?) OR i.source_at IS NULL)');
    values.push(before.sourceAt, before.eventSeq);
  }
  // SQLite sorts NULL below every value, so undated items are last in descending order. LIMIT bounds the sorter.
  const rows = db.prepare(`
    SELECT i.item_id, i.event_seq, i.source, i.source_at, i.imported_at, i.title, i.mime
    FROM items i ${sql.length ? `WHERE ${sql.join(' AND ')}` : ''}
    ORDER BY i.source_at DESC, i.event_seq DESC LIMIT ?
  `).all(...values, limit + 1) as unknown as Omit<IndexedItem, 'head'>[];
  const more = rows.length > limit;
  const head = headStatement(db);
  const items = rows.slice(0, limit).map(row => ({ ...row, head: head(row.item_id) }));
  const last = items[items.length - 1];
  return { items, next: more && last ? { sourceAt: last.source_at, eventSeq: last.event_seq } : null };
}

export function importDate(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new IndexError('PROJECTION', 'Invalid index timestamp.');
  return date.toISOString();
}

/**
 * The stored form of an item's own date: `YYYY-MM-DDTHH:MM:SS.sssZ`, or null when the value is missing, is not a date
 * or is outside the years 0000 to 9999 (such a date has another text form, which would sort wrongly).
 */
export function itemDate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const text = date.toISOString();
  return text.length === 24 ? text : null;
}
