// Shared helpers of the setup wizard tests (D-27, A-68). They install software and change HKCU, so they run only in CI.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { isDeepStrictEqual } from 'node:util';
import { sha256File } from '../node/fetch-runtime.mjs';
import { runPs, systemRoot } from './user-path.mjs';

export { powershellExe, readRawPath, runPs, windowsPowerShellEnv, writeRawUserPath } from './user-path.mjs';

const UNINSTALL_KEY = 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{7E4B2F91-6C38-4A5D-9E12-8A4C7B3D5E6F}_is1';
const SETUP_KEY = 'Software\\BackThought\\Setup';
export const MACHINE_ENVIRONMENT_KEY = 'SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment';

export const startMenuShortcut = join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'BackThought.lnk');

/** The real desktop folder, which can be redirected (for example into OneDrive). */
export function desktopFolder() {
  return runPs(['[Console]::Out.Write([Environment]::GetFolderPath("DesktopDirectory"))']);
}

/** Target, arguments and icon file of a shortcut. */
export function readShortcut(lnkPath) {
  // Shell.Application reads Unicode targets; WScript.Shell turns characters outside the ANSI code page into "?".
  return JSON.parse(runPs([
    '$folder = (New-Object -ComObject Shell.Application).NameSpace((Split-Path -Parent $env:BT_TEST_LNK))',
    '$link = $folder.ParseName((Split-Path -Leaf $env:BT_TEST_LNK)).GetLink',
    '$icon = ""; $index = $link.GetIconLocation([ref]$icon)',
    '[Console]::Out.Write((@{ target = [string]$link.Path; args = [string]$link.Arguments; icon = [string]$icon; iconIndex = [int]$index } | ConvertTo-Json -Compress))',
  ], { BT_TEST_LNK: lnkPath }));
}

/** The images of an .ico file, as they are also stored in the resources of an exe. */
export function readIconImages(icoPath) {
  const bytes = readFileSync(icoPath);
  const images = [];
  const count = bytes.readUInt16LE(4);
  assert(count > 0, `No image in ${icoPath}`);
  for (let i = 0; i < count; i++) {
    const at = 6 + i * 16;
    const start = bytes.readUInt32LE(at + 12);
    const length = bytes.readUInt32LE(at + 8);
    // subarray() would silently shorten a wrong range, down to nothing.
    assert(length > 0 && start >= 6 + count * 16 && start + length <= bytes.length, `Image ${i} is outside ${icoPath}`);
    images.push({ size: bytes[at] || 256, data: bytes.subarray(start, start + length) });
  }
  return images;
}

export function requireCiRunner() {
  assert.equal(process.platform, 'win32', 'The setup wizard tests must run on Windows');
  assert.equal(process.env.GITHUB_ACTIONS, 'true',
    'Refusing to run: these tests install software and change the user PATH (GitHub Actions runners only)');
}

export function textPath(value, kind = 'ExpandString') {
  return { kind, base64: Buffer.from(value, 'utf16le').toString('base64') };
}

export function pathText(raw) {
  return Buffer.from(raw.base64, 'base64').toString('utf16le');
}

function readUserRegistryStrings(subkey, names) {
  return JSON.parse(runPs([
    `$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${subkey}', $false)`,
    'if ($null -eq $k) { [Console]::Out.Write("null"); exit 0 }',
    'try {',
    '  $out = @{}',
    `  foreach ($name in @(${names.map(name => `'${name}'`).join(', ')})) { $out[$name] = [string]$k.GetValue($name, "") }`,
    '  [Console]::Out.Write(($out | ConvertTo-Json -Compress))',
    '} finally { $k.Dispose() }',
  ]));
}

/** The Apps & Features entry, or null when BackThought is not registered. */
export function readUninstallEntry() {
  return readUserRegistryStrings(UNINSTALL_KEY, ['DisplayName', 'DisplayVersion', 'InstallLocation', 'UninstallString', 'DisplayIcon']);
}

export function writeDisplayVersion(version) {
  runPs([
    `$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${UNINSTALL_KEY}', $true)`,
    'try { $k.SetValue("DisplayVersion", $env:BT_TEST_VERSION, [Microsoft.Win32.RegistryValueKind]::String) } finally { $k.Dispose() }',
  ], { BT_TEST_VERSION: version });
}

/** Everything the setup wizard recorded as its own (PATH entry and shortcuts), or null when its registry key does not exist. */
export function readSetupRecords() {
  return readUserRegistryStrings(SETUP_KEY, [
    'OwnedPathEntry', 'PathCreated', 'StartMenuShortcut', 'StartMenuShortcutSHA256', 'DesktopShortcut', 'DesktopShortcutSHA256',
  ]);
}

/** Changes one record. The kind "DWord" makes a record that is not text. */
export function writeSetupRecord(name, value, kind = 'String') {
  runPs([
    `$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${SETUP_KEY}', $true)`,
    'try { $k.SetValue($env:BT_TEST_NAME, $env:BT_TEST_VALUE, [Microsoft.Win32.RegistryValueKind]$env:BT_TEST_KIND) } finally { $k.Dispose() }',
  ], { BT_TEST_NAME: name, BT_TEST_VALUE: value, BT_TEST_KIND: kind });
}

/** The PATH entry that the setup wizard recorded as its own, or null. */
export function readOwnedPathEntry() {
  return readSetupRecords()?.OwnedPathEntry || null;
}

export function verifyInstalledManifest(installDir) {
  const lines = readFileSync(join(installDir, 'MANIFEST.sha256'), 'utf8').split(/\r?\n/u).filter(Boolean);
  assert(lines.length > 0, 'Installed MANIFEST.sha256 is empty');
  for (const line of lines) {
    const m = /^([0-9a-f]{64})  (.+)$/u.exec(line);
    assert(m, `Malformed MANIFEST.sha256 line: ${line}`);
    const abs = join(installDir, ...m[2].split('/'));
    assert(existsSync(abs), `Installed file missing: ${m[2]}`);
    assert.equal(sha256File(abs), m[1], `Installed checksum mismatch for ${m[2]}`);
  }
}

export function runLauncher(launcher, args, env, stdinText) {
  const quoted = [launcher, ...args].map(a => `"${a}"`).join(' ');
  return spawnSync(join(systemRoot, 'System32', 'cmd.exe'), ['/d', '/s', '/c', `"${quoted}"`], {
    env,
    input: stdinText,
    encoding: 'utf8',
    windowsHide: true,
    windowsVerbatimArguments: true,
    timeout: 120_000,
  });
}

/**
 * Runs unins000.exe and waits for its temp copy, which can still be working when unins000.exe has returned.
 * `expectedPathEntry`: the PATH record that must stay, for a run that cannot change PATH.
 */
export async function uninstallWizard(installDir, expectedPathEntry = null) {
  const uninstaller = join(installDir, 'unins000.exe');
  const res = spawnSync(uninstaller, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART'], {
    encoding: 'utf8', windowsHide: true, timeout: 120_000,
  });
  assert.equal(res.status, 0, `unins000.exe failed (${res.status}): ${res.stderr}`);
  const deadline = Date.now() + 30_000;
  const expectedRecords = expectedPathEntry === null ? null : {
    OwnedPathEntry: expectedPathEntry, PathCreated: '', StartMenuShortcut: '', StartMenuShortcutSHA256: '', DesktopShortcut: '', DesktopShortcutSHA256: '',
  };
  const finished = () => !existsSync(uninstaller) && readUninstallEntry() === null && isDeepStrictEqual(readSetupRecords(), expectedRecords);
  while (!finished() && Date.now() < deadline) await new Promise(r => setTimeout(r, 250));
  assert(!existsSync(uninstaller), 'Uninstall must remove unins000.exe');
  assert.equal(readUninstallEntry(), null, 'Uninstall must remove the Apps & Features registry key');
  assert.deepEqual(readSetupRecords(), expectedRecords, 'Unexpected ownership records after the uninstall');
}
