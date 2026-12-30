// End-to-end verification of the double-clickable BackThought Windows installation wizard (.exe) (D-27).
// Tests silent install on a path with spaces + Unicode, MANIFEST + node.exe Authenticode verification,
// Start Menu shortcut, Apps & Features uninstall registry entry, HKCU Path REG_EXPAND_SZ preservation,
// hostile PATH / NODE_OPTIONS resilience, init-inside-install-root refusal, check/init/import/search/wizard,
// and vault-preserving silent uninstall.
//
// Usage:
//   node packaging/windows/test-windows-wizard.mjs --assets-dir <dir> --version <ver>
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { packZip } from '../bundle/archive-codec.mjs';
import { loadRuntimePin, sha256File, verifyWindowsAuthenticode } from '../node/fetch-runtime.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const UNINSTALL_REG_SUBKEY = 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{7E4B2F91-6C38-4A5D-9E12-8A4C7B3D5E6F}_is1';

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--assets-dir') opts.assetsDir = argv[++i];
    else if (argv[i] === '--version') opts.version = argv[++i];
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  return opts;
}

function psExe() {
  const sysRoot = process.env.SystemRoot || process.env.WINDIR;
  return join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function runPsJson(script, extraEnv = {}) {
  const out = execFileSync(psExe(), ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    windowsHide: true,
  });
  return out.trim() ? JSON.parse(out.trim()) : null;
}

function readWindowsRegPath(hive, subkey) {
  const script = [
    '$ErrorActionPreference = "Stop"',
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    `$k = [Microsoft.Win32.Registry]::${hive}.OpenSubKey('${subkey}', $false)`,
    'try {',
    '  $val = [string]$k.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)',
    '  $kind = if ($null -ne $k.GetValue("Path")) { $k.GetValueKind("Path").ToString() } else { "None" }',
    '  [Console]::Out.Write((@{ value = $val; kind = $kind } | ConvertTo-Json -Compress))',
    '} finally { $k.Dispose() }',
  ].join('; ');
  return runPsJson(script);
}

function writeWindowsUserPath(rawValue) {
  const script = [
    '$ErrorActionPreference = "Stop"',
    '$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)',
    'try { $k.SetValue("Path", $env:BT_TEST_RESTORE_PATH, [Microsoft.Win32.RegistryValueKind]::ExpandString) } finally { $k.Dispose() }',
  ].join('; ');
  execFileSync(psExe(), ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, BT_TEST_RESTORE_PATH: rawValue },
    windowsHide: true,
  });
}

function readUninstallEntry() {
  const script = [
    '$ErrorActionPreference = "Stop"',
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    `$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${UNINSTALL_REG_SUBKEY}', $false)`,
    'if ($null -eq $k) { [Console]::Out.Write("null"); exit 0 }',
    'try {',
    '  [Console]::Out.Write((@{',
    '    displayName = [string]$k.GetValue("DisplayName", "")',
    '    displayVersion = [string]$k.GetValue("DisplayVersion", "")',
    '    installLocation = [string]$k.GetValue("InstallLocation", "")',
    '    uninstallString = [string]$k.GetValue("UninstallString", "")',
    '  } | ConvertTo-Json -Compress))',
    '} finally { $k.Dispose() }',
  ].join('; ');
  return runPsJson(script);
}

function readShortcut(lnkPath) {
  const script = [
    '$ErrorActionPreference = "Stop"',
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$ws = New-Object -ComObject WScript.Shell',
    '$sc = $ws.CreateShortcut($env:BT_TEST_LNK)',
    '[Console]::Out.Write((@{ target = [string]$sc.TargetPath; args = [string]$sc.Arguments } | ConvertTo-Json -Compress))',
  ].join('; ');
  return runPsJson(script, { BT_TEST_LNK: lnkPath });
}

function hashDirectoryTree(root) {
  const h = createHash('sha256');
  const walk = (rel) => {
    const abs = rel ? join(root, rel) : root;
    const names = readdirSync(abs).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of names) {
      const childRel = rel ? `${rel}/${name}` : name;
      const childAbs = join(root, childRel);
      const st = lstatSync(childAbs);
      h.update(childRel + '\0');
      if (st.isDirectory()) {
        h.update('D\0');
        walk(childRel);
      } else {
        h.update('F\0');
        h.update(readFileSync(childAbs));
      }
    }
  };
  walk('');
  return h.digest('hex');
}

function makeTinyTakeoutZip(outPath) {
  const senderAddr = ['sender', '@', 'example.invalid'].join('');
  const rcptAddr = ['recipient', '@', 'example.invalid'].join('');
  const msgId = ['<wizard-smoke-1', '@', 'example.invalid>'].join('');
  const mbox = [
    `From ${senderAddr} Mon Jan 01 00:00:00 2024`,
    `From: Sender <${senderAddr}>`,
    `To: Recipient <${rcptAddr}>`,
    'Date: Mon, 01 Jan 2024 00:00:00 +0000',
    'Subject: Wizard Smoke Canary',
    `Message-ID: ${msgId}`,
    '',
    'BackThought wizard verification token: crystalcompass88.',
    '',
  ].join('\r\n');
  writeFileSync(outPath, packZip([
    { name: 'Takeout/Mail/All mail Including Spam and Trash.mbox', data: Buffer.from(mbox, 'utf8') },
  ]));
}

function runLauncher(launcher, args, env, stdinText) {
  const cmdExe = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
  const quoted = [launcher, ...args].map(a => `"${a}"`).join(' ');
  return spawnSync(cmdExe, ['/d', '/s', '/c', `"${quoted}"`], {
    env,
    input: stdinText,
    encoding: 'utf8',
    windowsHide: true,
    windowsVerbatimArguments: true,
    timeout: 120_000,
  });
}

async function resolveWizardUrl(child, timeoutMs = 15_000) {
  return await new Promise((resolvePromise) => {
    let settled = false;
    let buf = '';
    const done = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(val);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    const onData = (chunk) => {
      buf += chunk.toString('utf8');
      const m = /http:\/\/127\.0\.0\.1:\d+\/\?token=[0-9a-f]+/u.exec(buf);
      if (m) done(m[0]);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('exit', () => done(null));
  });
}

function verifyInstalledManifest(installDir) {
  const manifestPath = join(installDir, 'MANIFEST.sha256');
  assert(existsSync(manifestPath), `Missing ${manifestPath}`);
  const lines = readFileSync(manifestPath, 'utf8').split(/\r?\n/u).filter(Boolean);
  assert(lines.length > 0, 'Installed MANIFEST.sha256 is empty');
  for (const line of lines) {
    const m = /^([0-9a-f]{64})  (.+)$/u.exec(line);
    assert(m, `Malformed MANIFEST.sha256 line: ${line}`);
    const [, expectedSha, relPath] = m;
    const abs = join(installDir, ...relPath.split('/'));
    assert(existsSync(abs), `Installed file missing: ${relPath}`);
    assert.equal(sha256File(abs), expectedSha, `Installed checksum mismatch for ${relPath}`);
  }
}

async function sleep(ms) {
  await new Promise(r => setTimeout(r, ms));
}

async function main() {
  assert.equal(process.platform, 'win32', 'test-windows-wizard.mjs must run on Windows');
  const opts = parseArgs(process.argv.slice(2));
  assert(opts.assetsDir && opts.version, 'Usage: node packaging/windows/test-windows-wizard.mjs --assets-dir <dir> --version <ver>');

  const assetsDir = resolve(opts.assetsDir);
  const version = opts.version;
  const setupExe = join(assetsDir, `BackThought-${version}-win32-x64-setup.exe`);
  assert(existsSync(setupExe), `Missing ${setupExe}`);

  const pin = loadRuntimePin(REPO_ROOT);
  const winSpec = pin.platforms['win32-x64'];
  const origUserPath = readWindowsRegPath('CurrentUser', 'Environment');
  const origMachinePath = readWindowsRegPath('LocalMachine', 'SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment');
  const testVarToken = '%FOUNDRY_TEST_SENTINEL%\\bin';
  const work = mkdtempSync(join(tmpdir(), 'bt-win-wizard-test-'));
  const startMenuLnk = join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'BackThought.lnk');

  try {
    const seededUserPath = origUserPath.value ? `${origUserPath.value};${testVarToken}` : testVarToken;
    writeWindowsUserPath(seededUserPath);

    const installDir = join(work, 'Wizard Install Élan 日本語');
    const fakeBin = join(work, 'fake-node-bin');
    const vaultDir = join(work, 'Vault Space Élan 日本語');
    const takeoutZip = join(work, 'takeout space Élan.zip');
    mkdirSync(fakeBin, { recursive: true });
    makeTinyTakeoutZip(takeoutZip);

    // Fake `node` exiting 97 first on PATH + hostile NODE_OPTIONS / NODE_PATH.
    writeFileSync(join(fakeBin, 'node.cmd'), '@echo off\r\nexit /b 97\r\n', 'utf8');
    writeFileSync(join(fakeBin, 'node.bat'), '@echo off\r\nexit /b 97\r\n', 'utf8');

    const hostileEnv = {
      ...process.env,
      PATH: `${fakeBin};${process.env.PATH ?? ''}`,
      NODE_OPTIONS: '--require=/nonexistent/hostile-preload.cjs --max-old-space-size=1',
      NODE_PATH: join(work, 'hostile-node-path'),
    };

    // 1. Silent install into path with spaces + Unicode.
    const instRes = spawnSync(
      setupExe,
      ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', `/DIR=${installDir}`],
      { encoding: 'utf8', windowsHide: true, timeout: 180_000 },
    );
    assert.equal(instRes.status, 0, `Setup.exe failed (${instRes.status}): ${instRes.stderr}\n${instRes.stdout}`);

    // 2. Verify MANIFEST.sha256, pinned OpenJS-signed node.exe, launcher, and uninstaller.
    verifyInstalledManifest(installDir);
    const installedNode = join(installDir, ...winSpec.binaryPathInBundle.split('/'));
    assert.equal(sha256File(installedNode), winSpec.binarySha256, 'Installed node.exe SHA-256 mismatch');
    verifyWindowsAuthenticode(installedNode, winSpec.authenticodeSubject);

    const launcher = join(installDir, 'bin', 'backthought.cmd');
    const uninstaller = join(installDir, 'unins000.exe');
    assert(existsSync(launcher), `Missing ${launcher}`);
    assert(existsSync(uninstaller), `Missing ${uninstaller}`);

    // 3. Verify Start Menu shortcut.
    assert(existsSync(startMenuLnk), `Missing Start Menu shortcut: ${startMenuLnk}`);
    const sc = readShortcut(startMenuLnk);
    assert.equal(sc.target.toLowerCase(), launcher.toLowerCase(), `Unexpected shortcut target: ${sc.target}`);
    assert.equal(sc.args, 'wizard', `Unexpected shortcut args: ${sc.args}`);

    // 4. Verify Apps & Features uninstall registry entry.
    const regEntry = readUninstallEntry();
    assert(regEntry, `Missing Uninstall registry entry: HKCU\\${UNINSTALL_REG_SUBKEY}`);
    assert.equal(regEntry.displayName, 'BackThought', `Unexpected DisplayName: ${regEntry.displayName}`);
    assert.equal(regEntry.displayVersion, version, `Unexpected DisplayVersion: ${regEntry.displayVersion}`);

    // 5. Verify HKCU Path preserves %VAR% as REG_EXPAND_SZ and adds <installDir>\bin; HKLM untouched.
    const afterUserPath = readWindowsRegPath('CurrentUser', 'Environment');
    assert.equal(afterUserPath.kind, 'ExpandString', `Expected HKCU Path kind ExpandString, got ${afterUserPath.kind}`);
    assert(afterUserPath.value.includes(testVarToken), 'HKCU Path lost unexpanded %VAR% entry');
    assert(afterUserPath.value.toLowerCase().includes(join(installDir, 'bin').toLowerCase()), 'HKCU Path missing BackThought bin');
    const afterMachinePath = readWindowsRegPath('LocalMachine', 'SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment');
    assert.equal(afterMachinePath.value, origMachinePath.value, 'Machine PATH must never be modified');

    // 6. Verify hostile-env execution, unknown flag exit code, and flat install-root vault guard.
    const badUsage = runLauncher(launcher, ['--definitely-unknown-flag'], hostileEnv);
    assert.equal(badUsage.status, 1, `Expected exit 1 for unknown flag, got ${badUsage.status}`);

    const insideVault = runLauncher(launcher, ['init', '--vault', join(installDir, 'my-vault'), '--passphrase-stdin'], hostileEnv, 'pass-1234\npass-1234\n');
    assert.notEqual(insideVault.status, 0, 'backthought init must refuse a vault inside flat install root');

    const checkRes = runLauncher(launcher, ['check', '--json'], hostileEnv);
    assert.equal(checkRes.status, 0, `backthought check failed: ${checkRes.stderr}`);
    const checkJson = JSON.parse(checkRes.stdout);
    assert(checkJson && typeof checkJson.ram?.totalBytes === 'number', 'Unexpected check JSON');

    const initRes = runLauncher(launcher, ['init', '--vault', vaultDir, '--passphrase-stdin', '--json'], hostileEnv, 'correct-horse-99\n');
    assert.equal(initRes.status, 0, `backthought init failed: ${initRes.stderr}`);

    const impRes = runLauncher(launcher, ['import', takeoutZip, '--vault', vaultDir, '--passphrase-stdin', '--json'], hostileEnv, 'correct-horse-99\n');
    assert.equal(impRes.status, 0, `backthought import failed: ${impRes.stderr}`);

    const searchRes = runLauncher(launcher, ['search', 'crystalcompass88', '--vault', vaultDir, '--passphrase-stdin', '--json'], hostileEnv, 'correct-horse-99\n');
    assert.equal(searchRes.status, 0, `backthought search failed: ${searchRes.stderr}`);
    const hits = JSON.parse(searchRes.stdout);
    assert(hits.results.length >= 1, 'Expected search hit for wizard smoke canary');

    // 7. Start wizard (--no-browser), confirm loopback URL, then kill cleanly.
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const wizProc = spawn(join(sysRoot, 'System32', 'cmd.exe'), [
      '/d', '/s', '/c', `""${launcher}" wizard --vault "${vaultDir}" --no-browser"`,
    ], { env: hostileEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
    const wizUrl = await resolveWizardUrl(wizProc);
    spawnSync(join(sysRoot, 'System32', 'taskkill.exe'), ['/PID', String(wizProc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    assert(wizUrl, 'Wizard did not print loopback URL');

    // 8. Drop user-keep.txt, hash vault, uninstall silently, and assert clean vault-safe removal.
    const userKeep = join(installDir, 'user-keep.txt');
    writeFileSync(userKeep, 'keep-me\n', 'utf8');
    const vaultHashBefore = hashDirectoryTree(vaultDir);

    const uninstRes = spawnSync(
      uninstaller,
      ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART'],
      { encoding: 'utf8', windowsHide: true, timeout: 120_000 },
    );
    assert.equal(uninstRes.status, 0, `unins000.exe failed (${uninstRes.status}): ${uninstRes.stderr}`);

    // Inno Setup's uninstaller clones itself to temp to remove unins000.exe; poll up to 15 s.
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && (existsSync(uninstaller) || existsSync(launcher) || existsSync(installedNode))) {
      await sleep(250);
    }
    assert(!existsSync(launcher), 'Uninstall must remove bin\\backthought.cmd');
    assert(!existsSync(installedNode), 'Uninstall must remove runtime\\node.exe');
    assert(!existsSync(startMenuLnk), 'Uninstall must remove Start Menu shortcut');
    assert.equal(readUninstallEntry(), null, 'Uninstall must remove Apps & Features registry key');

    const pathAfterUninstall = readWindowsRegPath('CurrentUser', 'Environment');
    assert.equal(pathAfterUninstall.kind, 'ExpandString', 'HKCU Path kind must remain ExpandString after uninstall');
    assert(pathAfterUninstall.value.includes(testVarToken), 'Uninstall must preserve %VAR% entries in HKCU Path');
    assert(!pathAfterUninstall.value.toLowerCase().includes(join(installDir, 'bin').toLowerCase()), 'Uninstall must remove BackThought bin from HKCU Path');

    assert(existsSync(userKeep), 'Uninstall must NEVER delete user files inside install dir');
    assert.equal(hashDirectoryTree(vaultDir), vaultHashBefore, 'Uninstall must leave vault hash byte-identical');

    console.log('Windows installation wizard (.exe) end-to-end tests passed.');
  } finally {
    writeWindowsUserPath(origUserPath.value);
    rmSync(work, { recursive: true, force: true });
  }
}

await main();
