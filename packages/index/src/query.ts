import { IndexError } from './driver.ts';
import type { SqlDriver } from './driver.ts';

/** The most words one plain search takes. Every word opens its own index cursor, so the number is bounded. */
export const MAX_QUERY_WORDS = 100;
const MAX_EXPANSIONS = 200;
/** Endings that can give back a word whose stem is a given stored stem (`univers` is the stem of `universe`). */
const ENDINGS = ['e', 'al', 's', 'ed', 'ing', 'y', 'ly', 'ion', 'ity', 'er', 'ness'];

/**
 * Turn what a person typed into an FTS5 expression, or undefined when it holds no searchable word.
 *
 * SQLite's own tokenizer reads the text (in temporary in-memory tables), and the expression is built only from the
 * tokens it returns. A token never holds a quote, NUL or operator character, so no input can cause a syntax error.
 * Each part between spaces becomes one phrase (`don't` is the phrase `don t`); all phrases must match in one chunk.
 *
 * The last word also matches as a prefix. A plain `"kay"*` is wrong, because the porter tokenizer stems the prefix
 * too: `kay` becomes `kai` and misses `kayak`; `bus` becomes `bu` and matches `button`. So a prefix that changes when
 * it is stemmed is replaced by the longer prefixes, taken from the index's own vocabulary, that do not change.
 * Limit: a word cut inside an ending that stemming removes (`happines`, stored as `happi`) does not match.
 */
export function plainQuery(db: SqlDriver, text: string): string | undefined {
  db.exec(`
    CREATE VIRTUAL TABLE temp.query_raw USING fts5(text, tokenize='unicode61');
    CREATE VIRTUAL TABLE temp.query_raw_terms USING fts5vocab(temp, query_raw, 'instance');
    CREATE VIRTUAL TABLE temp.query_stem USING fts5(text, tokenize='porter unicode61');
    CREATE VIRTUAL TABLE temp.query_stem_terms USING fts5vocab(temp, query_stem, 'instance');
    CREATE VIRTUAL TABLE temp.index_terms USING fts5vocab(main, chunks_fts, 'row');
  `);
  try {
    const insert = db.prepare('INSERT INTO temp.query_raw(rowid, text) VALUES (?, ?)');
    [...new Set(text.split(/\s+/u).reverse())].reverse().forEach((part, i) => {
      if (part) insert.run(i + 1, part);
    });
    const parts = new Map<number, string[]>();
    let words = 0;
    for (const row of db.prepare('SELECT doc, term FROM temp.query_raw_terms ORDER BY doc, offset').iterate()) {
      if (++words > MAX_QUERY_WORDS) throw new IndexError('QUERY_WORDS', 'The search holds too many words.');
      const doc = row.doc as number;
      const tokens = parts.get(doc);
      if (tokens) tokens.push(row.term as string);
      else parts.set(doc, [row.term as string]);
    }
    const phrases = [...parts.values()];
    const last = phrases.pop();
    if (!last) return undefined;
    const lead = last.slice(0, -1);
    const word = last[last.length - 1]!;
    const quoted = (tokens: string[]) => `"${tokens.join(' ')}"`;
    const alternatives = [quoted(last), ...prefixes(db, word).map(p => quoted([...lead, p.text]) + (p.open ? '*' : ''))];
    const ending = `(${alternatives.join(' OR ')})`;
    return phrases.length ? `(${phrases.map(quoted).join(' ')}) AND ${ending}` : ending;
  } finally {
    db.exec(`
      DROP TABLE temp.query_raw_terms; DROP TABLE temp.query_raw; DROP TABLE temp.query_stem_terms;
      DROP TABLE temp.query_stem; DROP TABLE temp.index_terms;
    `);
  }
}

/** Query texts that together match exactly the stored stems starting with `word` (`open`: match as a prefix). */
function prefixes(db: SqlDriver, word: string): { text: string; open: boolean }[] {
  const clear = db.prepare('DELETE FROM temp.query_stem');
  const insert = db.prepare('INSERT INTO temp.query_stem(text) VALUES (?)');
  const read = db.prepare('SELECT term FROM temp.query_stem_terms LIMIT 1');
  const stem = (text: string) => {
    clear.run();
    insert.run(text);
    return read.get()?.term;
  };
  const stored = db.prepare('SELECT 1 FROM temp.index_terms WHERE term = ?');
  const next = db.prepare('SELECT term FROM temp.index_terms WHERE term >= ? AND term < ? LIMIT 1');
  const out: { text: string; open: boolean }[] = [];
  const queue = [word];
  for (let prefix = queue.shift(); prefix !== undefined && out.length < MAX_EXPANSIONS; prefix = queue.shift()) {
    if (stem(prefix) === prefix) {
      out.push({ text: prefix, open: true });
      continue;
    }
    if (stored.get(prefix)) {
      const ending = ENDINGS.find(value => stem(prefix + value) === prefix);
      if (ending !== undefined) out.push({ text: prefix + ending, open: false });
    }
    // One step longer: every next character the index vocabulary has after this prefix.
    let from = `${prefix}\u0001`;
    // Indexed text decides how many there are, so the queue counts toward the limit too.
    while (out.length + queue.length < MAX_EXPANSIONS) {
      const term = next.get(from, `${prefix}\u{10FFFF}`)?.term;
      if (typeof term !== 'string') break;
      const point = term.codePointAt(prefix.length)!;
      queue.push(prefix + String.fromCodePoint(point));
      from = prefix + String.fromCodePoint(point === 0xD7FF ? 0xE000 : point + 1);
    }
  }
  return out;
}

/** Refuse a raw FTS5 expression that SQLite cannot parse. SQLite's own message quotes the input, so it is dropped. */
export function assertFtsQuery(db: SqlDriver, query: string): void {
  try {
    db.prepare('SELECT 1 FROM chunks_fts WHERE chunks_fts MATCH ? LIMIT 1').get(query);
  } catch (error) {
    const { code, errcode } = error as { code?: unknown; errcode?: unknown };
    if (code !== 'SQLITE_ERROR' && errcode !== 1) throw error;
    throw new IndexError('QUERY', 'The full-text expression is not valid.');
  }
}
