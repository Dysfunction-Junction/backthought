/** The loopback wizard (ROADMAP P-5). The `foundry wizard` command in `packages/cli` starts it. */
export { startWizard, DEFAULT_CLOSE_GRACE_MS, DEFAULT_HEARTBEAT_INTERVAL_MS, DEFAULT_HEARTBEAT_TIMEOUT_MS } from './server.ts';
export type { CloseReason, ImportSourceText, WizardHandle, WizardOptions } from './server.ts';
export { ChildRunner, childArguments, validateSecretString, WIZARD_COMMANDS } from './child.ts';
export type {
  ChildRequest, ChildResult, ConsentBasis, ConsentSubjectKind, ProfileKind, RunningChildHandle, ScheduleCadence, WizardCommand,
} from './child.ts';
export { checkImportPath, stripOuterQuotes, validateRawImportPath } from './import-path.ts';
export type { ImportPathCheck } from './import-path.ts';
export {
  SPEC9_BASIS_LABELS, SPEC9_CHILD_PROMPT_RULE, SPEC9_ERASURE_LIMIT, SPEC9_LEGAL_NOTICE,
  STEP4_FAT32_REFUSAL, STEP4_MODE_A_LABEL, STEP4_SAME_DISK_WARNING, STEP4_SKIP_WARNING,
  STEP4_UNKNOWN_DISK_WARNING, STEP6_STALE_COPY_WARNING,
} from './copy-text.ts';
export { readAnswer, readArguments, readInput, readRequest } from './read-side.ts';
export type { ReadCommand, ReadRequest, ReadSource } from './read-side.ts';
export { BAD_FILE_CODES, DropFolder, MACHINE_CODES, partOf } from './drop-folder.ts';
export type { DropHost, DropResult, DropState } from './drop-folder.ts';
export { PassphraseHolder, DEFAULT_IDLE_WIPE_MS } from './passphrase.ts';
export { openBrowser, openerCommand } from './open.ts';
export { detectCloudSync, cloudSyncWarningText } from './cloud-sync.ts';
export type { CloudSyncProvider } from './cloud-sync.ts';
export {
  defaultHomePath, HOME_POINTER_ERROR_CODE, HOME_POINTER_ERROR_MESSAGE, HomePointerError, inspectHomePointer,
  normalizeCandidateHomePath, pointerPath, readHomePointer, validateHomePath, writeHomePointer,
} from './pointer.ts';
export type { PointerInspection } from './pointer.ts';
export {
  cleanWizardTempFiles, deriveWizardState, DROP_FOLDER_FILE, readDropFolderOn, readSettings, readWizardProgress, SETTINGS_FILE,
  WIZARD_STATE_FILE, WIZARD_TEMP_PATTERN, writeDropFolderOn, writeSettings, writeWizardProgress,
} from './state.ts';
export type { DerivedWizardState, FoundrySettings, HardwareTier, WizardProgress } from './state.ts';
