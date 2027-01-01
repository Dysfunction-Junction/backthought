/**
 * "Use another vault" on the lock screen (A-74): which folder may be opened, and which may get a new vault.
 *
 * Both checks only read. A new vault needs a folder that is missing or empty, so nothing of the person's is ever mixed
 * with a vault, and the folder may not lie inside the vault in use or contain it.
 */
import { opendirSync } from 'node:fs';
import process from 'node:process';
import { inspectNoSymlinkPath, sameOrInside, validateRawImportPath } from './import-path.ts';
import { normalizeCandidateHomePath } from './pointer.ts';
import { deriveWizardState, SETTINGS_FILE, WIZARD_STATE_FILE, WIZARD_TEMP_PATTERN } from './state.ts';

export type OtherVaultCheck = { readonly home: string } | { readonly error: string };

/** What an earlier, unfinished setup leaves in its folder before there is a vault. */
const isSetupFile = (name: string): boolean => name === SETTINGS_FILE || name === WIZARD_STATE_FILE || WIZARD_TEMP_PATTERN.test(name);

function onlySetupFiles(folder: string): boolean {
  // Real files only: a folder or a link with such a name is the person's own.
  const handle = opendirSync(folder);
  try {
    for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) if (!entry.isFile() || !isSetupFile(entry.name)) return false;
    return true;
  } finally {
    handle.closeSync();
  }
}

export const samePlace = (a: string, b: string, platform: string = process.platform): boolean => sameOrInside(a, b, platform) && sameOrInside(b, a, platform);
/** Is one of the two folders inside the other, or are they the same? */
export const overlaps = (a: string, b: string, platform: string = process.platform): boolean => sameOrInside(a, b, platform) || sameOrInside(b, a, platform);

/** `earlier`: the vault that an unfinished setup would go back to. It is in use as much as `current` is. */
export function checkOtherVault(
  mode: 'open' | 'new', raw: unknown, current: string, earlier?: string, platform: string = process.platform,
): OtherVaultCheck {
  const cleaned = typeof raw === 'string' ? validateRawImportPath(raw, platform) : undefined; // takes "Copy as path" quotes off
  const home = cleaned === undefined ? undefined : normalizeCandidateHomePath(cleaned, platform);
  if (home === undefined) return { error: 'Enter the full path of a folder on this computer. A whole drive or a network folder does not work.' };
  const found = inspectNoSymlinkPath(home, platform);
  if (!found.ok && found.reason === 'symlink') return { error: 'This path goes through a link. Enter the real path of the folder.' };
  if (found.ok && !found.st.isDirectory()) return { error: 'That is a file. Enter the path of a folder.' };
  if (samePlace(current, home, platform)) return { error: 'This is the vault you are using now. Enter its passphrase above.' };

  if (mode === 'open') {
    if (!found.ok || !deriveWizardState(home).vaultExists) return { error: 'There is no BackThought vault in that folder.' };
    return { home };
  }
  if (overlaps(current, home, platform) || (earlier !== undefined && overlaps(earlier, home, platform))) {
    return { error: 'A new vault cannot be inside the vault you are using now, or around it. Choose another folder.' };
  }
  if (found.ok) {
    if (deriveWizardState(home).vaultExists) return { error: 'There is a vault in that folder already. Choose "Open this vault".' };
    try {
      if (!onlySetupFiles(home)) return { error: 'That folder is not empty. Choose an empty folder, or a new name.' };
    } catch {
      return { error: 'BackThought cannot read that folder. Choose another one.' };
    }
  }
  return { home };
}
