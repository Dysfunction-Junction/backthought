/**
 * @file sources.ts
 * The one list of what BackThought can import (A-73). The Import screen, step 6 of the setup and `backthought import`
 * all read it. A new source is one importer and one row here; a row is added only when its import works.
 *
 * Everything is a file that the person downloads. BackThought never signs in anywhere and never uses the network.
 */
import { calendarImporter } from './importers/calendar.js';
import { contactsImporter } from './importers/contacts.js';
import { mailImporter } from './importers/mail.js';
import { recordsImporters } from './importers/records.js';
import type { Importer } from './types.js';

export interface ImportSource {
  /** The name for `import --as <id>` and for the pages. */
  readonly id: string;
  readonly label: string;
  /** How the person gets the file, in plain words, one step each. */
  readonly steps: readonly string[];
  /** Which files of the export are read. */
  readonly files: string;
  readonly importers: readonly Importer[];
  /** True: also used without `--as`, because its paths inside the zip are exact. */
  readonly automatic: boolean;
}

export const IMPORT_SOURCES: readonly ImportSource[] = Object.freeze([
  {
    id: 'google-takeout',
    label: 'Google: Mail, Calendar and Contacts',
    steps: [
      'Open takeout.google.com and sign in to the account you want to export.',
      'Choose "Deselect all". Then choose Mail, Calendar and Contacts.',
      'Choose "Next step", then "Export once" and ".zip".',
      'Google sends you an email when it is ready. This can take hours or days, and you can close BackThought while you wait.',
      'Download every part before the link expires. Keep all parts in one folder.',
    ],
    files: 'Mail (.mbox), Calendar (.ics) and Contacts (.vcf), in the .zip files from Google',
    importers: [contactsImporter, calendarImporter, mailImporter],
    automatic: true,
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

/** The importers of one source, or of every automatic source. Undefined: there is no source with this id. */
export function importersFor(sourceId?: string): readonly Importer[] | undefined {
  if (sourceId === undefined) return IMPORT_SOURCES.filter(source => source.automatic).flatMap(source => source.importers);
  return IMPORT_SOURCES.find(source => source.id === sourceId)?.importers;
}
