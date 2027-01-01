/**
 * @file sources.ts
 * The one list of what BackThought can import (A-73). The Import screen, step 6 of the setup and `backthought import`
 * all read it. A new source is one importer and one row here; a row is added only when its import works.
 *
 * Everything here is a file that the person downloads. The import never signs in anywhere and never uses the network.
 * A connected account (A-82) is no exception: a program of its own (`packages/connect`) fetches the data and writes a
 * file, and the import reads that file like any other.
 */
import { calendarImporter } from './importers/calendar.js';
import { chatgptImporter } from './importers/chatgpt.js';
import { chromeImporter } from './importers/chrome.js';
import { claudeImporter } from './importers/claude.js';
import { contactsImporter } from './importers/contacts.js';
import { facebookImporter, facebookThreads } from './importers/facebook.js';
import { accountImporters, accountMailLabels } from './importers/google-account.js';
import { mailImporter } from './importers/mail.js';
import { markdownImporter } from './importers/markdown.js';
import { recordsImporters } from './importers/records.js';
import type { Archive, Importer } from './types.js';

export interface ImportSource {
  /** The name for `import --as <id>` and for the pages. */
  readonly id: string;
  readonly label: string;
  /** How the person gets the file, in plain words, one step each. */
  readonly steps: readonly string[];
  /** Which files of the export are read. */
  readonly files: string;
  readonly importers: readonly Importer[];
  /** Another view of the archive, for a source that spreads one thing over several files. */
  readonly view?: (archive: Archive) => Archive;
  /** True: also used without `--as`, because its paths inside the zip are exact. */
  readonly automatic: boolean;
}

export const IMPORT_SOURCES: readonly ImportSource[] = Object.freeze([
  {
    id: 'google-takeout',
    label: 'Google: Mail, Calendar, Contacts and Chrome history',
    steps: [
      'Open takeout.google.com and sign in to the account you want to export.',
      'Choose "Deselect all". Then choose Mail, Calendar, Contacts and Chrome.',
      'Choose "Next step", then "Export once" and ".zip".',
      'Google sends you an email when it is ready. This can take hours or days, and you can close BackThought while you wait.',
      'Download every part before the link expires. Keep all parts in one folder.',
    ],
    files: 'Mail (.mbox), Calendar (.ics), Contacts (.vcf) and the Chrome history (History.json), in the .zip files from Google',
    importers: [contactsImporter, calendarImporter, mailImporter, chromeImporter],
    automatic: true,
  },
  {
    id: 'facebook-messages',
    label: 'Facebook: Messages',
    steps: [
      'On facebook.com, open "Settings & privacy", then "Settings", then "Accounts Center".',
      'Choose "Your information and permissions", then the download or export of your information.',
      'Choose only Messages. Set the format to JSON (not HTML) and the dates to all time.',
      'Facebook tells you when the file is ready. Download it before the link expires. If there are several .zip files, import each one.',
      'Chats with end-to-end encryption can be missing from this file.',
    ],
    files: 'The messages (message_1.json and so on) in the .zip file from Facebook. Pictures and other files are not read',
    importers: [facebookImporter],
    view: facebookThreads,
    automatic: true,
  },
  {
    id: 'chatgpt-chats',
    label: 'ChatGPT: your chats',
    steps: [
      'On chatgpt.com, open "Settings", then "Data controls".',
      'Next to "Export data", choose "Export", and confirm.',
      'You get an email with a link when the file is ready. This can take a day or longer.',
      'Download the .zip file before the link expires. Do not unpack it.',
    ],
    files: 'Your chats (conversations.json, or conversations-000.json and so on) in the .zip file from ChatGPT. Pictures and other files are not read',
    importers: [chatgptImporter],
    automatic: false,
  },
  {
    id: 'claude-chats',
    label: 'Claude: your chats',
    steps: [
      'On claude.ai, in a web browser or the desktop app, open "Settings", then "Privacy".',
      'Choose "Export data", and confirm.',
      'You get an email with a link when the file is ready.',
      'Download the .zip file before the link expires. Do not unpack it.',
    ],
    files: 'Your chats (conversations.json) in the .zip file from Claude. Projects and files are not read, but the text of an attachment that stands in a chat is',
    importers: [claudeImporter],
    automatic: false,
  },
  {
    id: 'markdown-notes',
    label: 'Notes in Markdown files, for example Obsidian',
    steps: [
      'Find the folder with your notes. In Obsidian this is the folder of your vault.',
      'Make a .zip file of the whole folder. On Windows: right-click the folder, then "Compress to" and "ZIP file".',
    ],
    files: 'The .md files in the .zip file. Pictures, other files, and the folders .obsidian and .trash are not read',
    importers: [markdownImporter],
    automatic: false,
  },
  {
    id: 'backthought-records',
    label: 'A BackThought records file',
    steps: [
      'Use a program that can write a BackThought records file, for example a converter for another app.',
      'It gives you one .zip file.',
      'To write a converter yourself, read "The records file" in the user guide.',
    ],
    files: 'A .zip file with a folder named backthought-records',
    importers: recordsImporters,
    automatic: true,
  },
]);

/**
 * The files of a connected account (A-82). No row of the list above, because nobody can choose such a file: BackThought
 * makes it. It is known by its exact paths, like the automatic sources.
 */
export const ACCOUNT_FILES: Pick<ImportSource, 'importers' | 'view'> = Object.freeze({ importers: accountImporters, view: accountMailLabels });

/** The importers of one source, or of everything that is known by its paths. Undefined: there is no source with this id. */
export function importersFor(sourceId?: string): readonly Importer[] | undefined {
  if (sourceId === undefined) return [...IMPORT_SOURCES.filter(source => source.automatic), ACCOUNT_FILES].flatMap(source => source.importers);
  return IMPORT_SOURCES.find(source => source.id === sourceId)?.importers;
}

/** The archive as the chosen source (or every automatic source) must see it. Give this to `importArchive`. */
export function archiveFor(archive: Archive, sourceId?: string): Archive {
  const sources = sourceId === undefined ? [...IMPORT_SOURCES.filter(source => source.automatic), ACCOUNT_FILES] : IMPORT_SOURCES.filter(source => source.id === sourceId);
  return sources.reduce((seen, source) => source.view?.(seen) ?? seen, archive);
}
