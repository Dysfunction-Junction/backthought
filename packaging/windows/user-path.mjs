// Reads and writes the raw Windows PATH registry value with its type, for scripts that must restore it exactly.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import process from 'node:process';

export const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
export const powershellExe = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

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
