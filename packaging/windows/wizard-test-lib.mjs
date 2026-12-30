// Shared helpers of the setup wizard tests (D-27, A-68). They install software and change HKCU, so they run only in CI.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { sha256File } from '../node/fetch-runtime.mjs';

const UNINSTALL_KEY = 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{7E4B2F91-6C38-4A5D-9E12-8A4C7B3D5E6F}_is1';
const SETUP_KEY = 'Software\\BackThought\\Setup';
export const MACHINE_ENVIRONMENT_KEY = 'SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment';

export const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
export const powershellExe = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
export const startMenuShortcut = join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'BackThought.lnk');

export function requireCiRunner() {
  assert.equal(process.platform, 'win32', 'The setup wizard tests must run on Windows');
  assert.equal(process.env.GITHUB_ACTIONS, 'true',
    'Refusing to run: these tests install software and change the user PATH (GitHub Actions runners only)');
}

/** Without PowerShell 7's PSModulePath, which stops Windows PowerShell 5.1 from loading its own modules. */
export function windowsPowerShellEnv(extra = {}) {
  const clean = Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'psmodulepath');
  return { ...Object.fromEntries(clean), ...extra };
}

export function runPs(lines, extraEnv = {}) {
  const script = ['$ErrorActionPreference = "Stop"', '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8', ...lines].join('\n');
  return execFileSync(powershellExe, ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: windowsPowerShellEnv(extraEnv),
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
}

/** The raw Path value: `{ kind, base64 }`, with kind "None" when it does not exist. Text is UTF-16LE. */
export function readRawPath(hive = 'CurrentUser', subkey = 'Environment') {
  return JSON.parse(runPs([
    `$k = [Microsoft.Win32.Registry]::${hive}.OpenSubKey('${subkey}', $false)`,
    'try {',
    '  $kind = "None"; $bytes = [byte[]]@()',
    '  if ($k.GetValueNames() -contains "Path") {',
    '    $kind = $k.GetValueKind("Path").ToString()',
    '    $value = $k.GetValue("Path", $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)',
    '    if ($kind -eq "Binary") { $bytes = [byte[]]$value }',
    '    elseif ($kind -eq "String" -or $kind -eq "ExpandString") { $bytes = [System.Text.Encoding]::Unicode.GetBytes([string]$value) }',
    '    else { throw "Unexpected Path kind: $kind" }',
    '  }',
    '  [Console]::Out.Write((@{ kind = $kind; base64 = [Convert]::ToBase64String($bytes) } | ConvertTo-Json -Compress))',
    '} finally { $k.Dispose() }',
  ]));
}

export function writeRawUserPath({ kind, base64 }) {
  runPs([
    '$bytes = [byte[]][Convert]::FromBase64String([string]$env:BT_TEST_PATH_BYTES)',
    '$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)',
    'try {',
    '  if ($env:BT_TEST_PATH_KIND -eq "None") { $k.DeleteValue("Path", $false) }',
    '  elseif ($env:BT_TEST_PATH_KIND -eq "Binary") { $k.SetValue("Path", $bytes, [Microsoft.Win32.RegistryValueKind]::Binary) }',
    '  else { $k.SetValue("Path", [System.Text.Encoding]::Unicode.GetString($bytes), [Microsoft.Win32.RegistryValueKind]$env:BT_TEST_PATH_KIND) }',
    '} finally { $k.Dispose() }',
  ], { BT_TEST_PATH_KIND: kind, BT_TEST_PATH_BYTES: base64 });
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
  return readUserRegistryStrings(UNINSTALL_KEY, ['DisplayName', 'DisplayVersion', 'InstallLocation', 'UninstallString']);
}

export function writeDisplayVersion(version) {
  runPs([
    `$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${UNINSTALL_KEY}', $true)`,
    'try { $k.SetValue("DisplayVersion", $env:BT_TEST_VERSION, [Microsoft.Win32.RegistryValueKind]::String) } finally { $k.Dispose() }',
  ], { BT_TEST_VERSION: version });
}

/** The PATH entry that the setup wizard recorded as its own, or null when its registry key does not exist. */
export function readOwnedPathEntry() {
  return readUserRegistryStrings(SETUP_KEY, ['OwnedPathEntry'])?.OwnedPathEntry ?? null;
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

/** Runs unins000.exe and waits until its temp copy has removed the uninstaller itself, its last step. */
export async function uninstallWizard(installDir) {
  const uninstaller = join(installDir, 'unins000.exe');
  const res = spawnSync(uninstaller, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART'], {
    encoding: 'utf8', windowsHide: true, timeout: 120_000,
  });
  assert.equal(res.status, 0, `unins000.exe failed (${res.status}): ${res.stderr}`);
  const deadline = Date.now() + 30_000;
  while (existsSync(uninstaller) && Date.now() < deadline) await new Promise(r => setTimeout(r, 250));
  assert(!existsSync(uninstaller), 'Uninstall must remove unins000.exe');
  assert.equal(readUninstallEntry(), null, 'Uninstall must remove the Apps & Features registry key');
}
