export { IndexError, openSqlDriver, SQLCIPHER_PARAMETERS, verifySqlCipherAddon } from './driver.ts';
export type { IndexPolicy, OpenOptions, SqlDriver, SqlStatement, SqlValue } from './driver.ts';
export { applyIncremental, blobTombstone, initializeSchema } from './projection.ts';
export type { DeriveItem, ProjectionOptions, ProjectionResult } from './projection.ts';
export { MAX_QUERY_WORDS } from './query.ts';
export { search, timeline } from './search.ts';
export type {
  IndexedItem, ItemFilters, SearchHit, SearchOptions, TimelineCursor, TimelineOptions, TimelinePage,
} from './search.ts';
export {
  assertKeyringNotOlder, authenticateCopyKeyring, openItemKeyLookup, readIndexGeneration, readProvenIndexGeneration, rebuildIndex, removeStatusScratch, rebuildIndexUnlessCurrent,
  readIndexItem, searchIndex, searchIndexShown, timelineIndex, timelineIndexShown, updateIndex,
} from './store.ts';
export type {
  AuthenticatedCopyKeyring, IndexGeneration, IndexItemKeyLookup, IndexItemRecord, IndexStoreOptions, ProvenIndexGeneration, RebuildResult, TombstoneSet,
} from './store.ts';
