/**
 * A-78: versions of one record. A line of a records file (A-72) keeps its id for ever, and the importer stores that id
 * in the item's path. So two stored items with the same identity are two versions of one record. The index lists the
 * newest one only, and a redaction covers the older ones too. Both use the rules below.
 */
const RECORD_MIME = 'application/vnd.backthought.record+json';

const text = (value: unknown): value is string => typeof value === 'string' && value !== '';

/**
 * What all versions of a record share, or undefined for every event that is not an imported line of a records file:
 * profile, source, path and collection. The automatic collections `<profile>/<source>/<year or undated>` count as one,
 * because a corrected time can move a record to another year. A collection that the person named counts on its own.
 */
export function recordIdentity(event: Readonly<Record<string, unknown>>): string | undefined {
  const { kind, profile, collection, source } = event;
  const body = event.body as Record<string, unknown> | null | undefined;
  if (kind !== 'item.imported' || typeof body !== 'object' || body === null || body.mime !== RECORD_MIME) return undefined;
  const { path } = body;
  if (!text(profile) || !text(collection) || !text(source) || !source.startsWith('records/') || !text(path)) return undefined;
  const automatic = `${profile}/${source}/`;
  const year = collection.startsWith(automatic) && /^(?:undated|\d{4})$/u.test(collection.slice(automatic.length));
  return JSON.stringify([profile, year ? null : collection, source, path]);
}

const sequence = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/**
 * The place of a version among the versions of its record: the sequence number of its first import. The highest one is
 * the newest. A collection rekey stores a copy under a new number, also after a newer import when it was interrupted,
 * so `copyForward` writes the first number into each copy (`body.first_seq`).
 */
export function versionRank(body: Readonly<Record<string, unknown>> | undefined, seq: number): number {
  const { rekeyed_from: from, first_seq: first } = body ?? {};
  if (!sequence(from) || from >= seq) return seq; // not a copy
  return sequence(first) && first <= from ? first : from;
}
