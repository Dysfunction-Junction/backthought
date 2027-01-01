export type {
  Archive,
  ArchiveEntry,
  Derived,
  Deriver,
  ImportCheckpointInfo,
  ImportCrashPoint,
  Importer,
  ImportResult,
  ItemErrorCode,
  ItemErrorInfo,
  ItemKeyLookup,
  RawItem,
  SensitivityTier,
  SourceImportCounts,
  SplitOptions,
  StoredItem,
  TombstoneLookup,
  UnlockedKeyringLike,
  VaultAppend,
  VaultAppendResult,
  VaultRecordLocation,
  VaultWriterLike,
} from './types.js';

export {
  computeItemKey,
  DEFAULT_MAX_ITEM_BYTES,
  DEFAULT_PROFILE,
  DEFAULT_SENSITIVITY_BY_SOURCE,
  defaultCollectionName,
  defaultSensitivityForSource,
  formatUtcTimestamp,
  normalizeTimestamp,
  uniqueSorted,
} from './defaults.js';

export { ArchiveError } from './archive/errors.js';
export type { ArchiveErrorCode } from './archive/errors.js';
export { openZipFile, openZipReader, validateArchivePath } from './archive/zip-reader.js';
export type { RandomAccessReader, ZipOpenOptions } from './archive/zip-reader.js';
export { comparePartNames, openArchive, parsePartName } from './archive/multipart.js';
export type { ParsedPartName } from './archive/multipart.js';

export { ItemSkipError } from './importers/errors.js';
export { getParamValue, parseContentLine } from './importers/content-line.js';
export type { ContentLineParam, ParsedContentLine } from './importers/content-line.js';

export {
  CONTACTS_SOURCE_ID,
  contactsDeriver,
  contactsImporter,
  formatContactText,
  parseVcard,
} from './importers/contacts.js';
export type { ParsedContact } from './importers/contacts.js';

export {
  CALENDAR_SOURCE_ID,
  calendarDeriver,
  calendarImporter,
  parseIcalendar,
} from './importers/calendar.js';
export type { ParsedCalendar, ParsedCalendarEvent } from './importers/calendar.js';

export {
  decodeRfc2047,
  isMboxSeparatorLine,
  MAIL_SOURCE_ID,
  mailDeriver,
  mailImporter,
  parseAddressList,
  parseEmailMessage,
} from './importers/mail.js';
export type { ParsedEmail, ParsedEmailAddress } from './importers/mail.js';

export {
  formatRecord,
  MAX_RECORD_LINE_BYTES,
  RECORD_CATEGORIES,
  RECORD_MIME,
  recordsImporter,
  recordsImporters,
} from './importers/records.js';
export type { RecordCategory } from './importers/records.js';

export { CHROME_HISTORY_MIME, CHROME_SOURCE_ID, chromeImporter, formatChromeHistory } from './importers/chrome.js';
export { FACEBOOK_MESSAGES_MIME, FACEBOOK_SOURCE_ID, facebookImporter, facebookThreads, formatFacebookMessages } from './importers/facebook.js';
export { formatMarkdown, MARKDOWN_MIME, MARKDOWN_SOURCE_ID, markdownImporter } from './importers/markdown.js';
export { CHATGPT_MIME, CHATGPT_SOURCE_ID, chatgptImporter, formatChatgptChat } from './importers/chatgpt.js';
export { CLAUDE_MIME, CLAUDE_SOURCE_ID, claudeImporter, formatClaudeChat } from './importers/claude.js';

export {
  ACCOUNT_CALENDAR_SOURCE_ID, ACCOUNT_CONTACT_MIME, ACCOUNT_CONTACTS_SOURCE_ID, ACCOUNT_EVENT_MIME, ACCOUNT_MAIL_SOURCE_ID,
  accountImporters, formatAccountContact, formatAccountEvent,
} from './importers/google-account.js';

export { computeBlobId, deriveCollectionIdKey, loadExistingItemKeys, tombstoneDigest } from './vault-state.js';
export type { ReadVaultRecordFn } from './vault-state.js';

export { importArchive, ImportError } from './pipeline.js';
export type { ImportArchiveOptions, ImportErrorCode } from './pipeline.js';

export { ACCOUNT_FILES, archiveFor, IMPORT_SOURCES, importersFor } from './sources.js';
export type { ImportSource } from './sources.js';

import { calendarDeriver } from './importers/calendar.js';
import { contactsDeriver } from './importers/contacts.js';
import { mailDeriver } from './importers/mail.js';
import type { Buffer } from 'node:buffer';
import { CHATGPT_MIME, formatChatgptChat } from './importers/chatgpt.js';
import { CHROME_HISTORY_MIME, formatChromeHistory } from './importers/chrome.js';
import { CLAUDE_MIME, formatClaudeChat } from './importers/claude.js';
import { FACEBOOK_MESSAGES_MIME, formatFacebookMessages } from './importers/facebook.js';
import { ACCOUNT_CONTACT_MIME, ACCOUNT_EVENT_MIME, formatAccountContact, formatAccountEvent } from './importers/google-account.js';
import { formatMarkdown, MARKDOWN_MIME } from './importers/markdown.js';
import { formatRecord, RECORD_MIME } from './importers/records.js';
import { importersFor } from './sources.js';
import type { Deriver, Importer } from './types.js';

/** The importers that work without a chosen source: they match exact paths only. */
export const DEFAULT_IMPORTERS: readonly Importer[] = Object.freeze([...importersFor()!]);

export const DEFAULT_DERIVERS: readonly Deriver[] = Object.freeze([
  contactsDeriver,
  calendarDeriver,
  mailDeriver,
]);

/**
 * A-72: the text of the item types that `describe.ts` renders, by MIME type. The indexed text of a type must not change
 * without a new `DERIVER_VERSION` in the command line. `truncated`: the bytes are the start of a larger item.
 */
export const DESCRIBED_TYPES: ReadonlyMap<string, (bytes: Buffer, truncated: boolean, mime: string | null) => string> = new Map([
  [RECORD_MIME, formatRecord],
  [CHROME_HISTORY_MIME, formatChromeHistory],
  [FACEBOOK_MESSAGES_MIME, formatFacebookMessages],
  [MARKDOWN_MIME, formatMarkdown],
  [CHATGPT_MIME, formatChatgptChat],
  [CLAUDE_MIME, formatClaudeChat],
  [ACCOUNT_EVENT_MIME, formatAccountEvent],
  [ACCOUNT_CONTACT_MIME, formatAccountContact],
]);
