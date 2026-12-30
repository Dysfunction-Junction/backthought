// Setup wizard tests for upgrades, refusals, coexistence with install.ps1, PATH and shortcut ownership (D-27, A-68).
// CI only: it installs into the runner's real profile and changes the runner's user PATH (restored at the end).
//
// Usage:
//   node packaging/windows/test-windows-wizard-upgrade.mjs --assets-dir <dir> --version <ver> --iscc <ISCC.exe>
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { inspectZip, packZip } from '../bundle/archive-codec.mjs';
import { sha256File } from '../node/fetch-runtime.mjs';
import {
  desktopFolder, powershellExe, readOwnedPathEntry, readRawPath, readSetupRecords, readUninstallEntry, requireCiRunner, runLauncher, runPs,
  startMenuShortcut, textPath, uninstallWizard, verifyInstalledManifest, windowsPowerShellEnv, writeDisplayVersion,
  writeRawUserPath, writeSetupRecord,
} from './wizard-test-lib.mjs';

const OLD_VERSION = '0.0.1';
const OLD_ONLY_FILE = 'app/old-only/nested/old-module.js';
// Left out of the fixture, so that the new version adds it: the name that a user's file collides with.
const NEW_ONLY_FILE = 'LIMITS.md';
// Inno Setup: "The Preparing to Install stage determined that Setup cannot proceed with installation".
const REFUSED = 7;
const BASE_PATH = 'C:\\bt-test-a;%BT_TEST_SENTINEL%\\bin';

requireCiRunner();
const opts = {};
for (let i = 2; i < process.argv.length; i += 2) opts[process.argv[i]] = process.argv[i + 1];
const version = opts['--version'];
assert(opts['--assets-dir'] && version && opts['--iscc'], 'Required: --assets-dir <dir> --version <ver> --iscc <ISCC.exe>');
const assetsDir = resolve(opts['--assets-dir']);
const newSetup = join(assetsDir, `BackThought-${version}-win32-x64-setup.exe`);
const scriptInstaller = join(assetsDir, 'install.ps1');

const programs = join(process.env.LOCALAPPDATA, 'Programs');
const appRoot = join(programs, 'BackThoughtApp');
const appBin = join(appRoot, 'bin');
const scriptRoot = join(programs, 'BackThought');
const scriptBin = join(scriptRoot, 'bin');
const desktopShortcut = join(desktopFolder(), 'BackThought.lnk');
const work = mkdtempSync(join(realpathSync.native(tmpdir()), 'bt-wizard-upgrade-'));

/** Adds the manifest to `files`, packs them as the 0.0.1 zip and runs the real build script on it. */
function buildSetup(files) {
  const manifest = [...files].map(([name, data]) => `${createHash('sha256').update(data).digest('hex')}  ${name}\n`).join('');
  const zip = join(work, `backthought-${OLD_VERSION}-win32-x64.zip`);
  writeFileSync(zip, packZip([...files, ['MANIFEST.sha256', Buffer.from(manifest)]]
    .map(([name, data]) => ({ name: `backthought-${OLD_VERSION}-win32-x64/${name}`, data }))));
  return spawnSync(process.execPath, [
    join(dirname(fileURLToPath(import.meta.url)), 'build-installer.mjs'),
    '--zip', zip, '--version', OLD_VERSION, '--out-dir', work, '--iscc', resolve(opts['--iscc']),
  ], { encoding: 'utf8', windowsHide: true, timeout: 300_000 });
}

/** Builds the 0.0.1 setup exe from the real zip: one extra listed file, one file less. */
function buildOldSetup() {
  const prefix = `backthought-${version}-win32-x64/`;
  const files = new Map();
  for (const entry of inspectZip(readFileSync(join(assetsDir, `backthought-${version}-win32-x64.zip`))).entries) {
    if (!entry.isDir) files.set(entry.name.slice(prefix.length), entry.data);
  }
  assert(files.delete(NEW_ONLY_FILE), `The bundle has no ${NEW_ONLY_FILE}`);
  files.delete('MANIFEST.sha256');
  files.set(OLD_ONLY_FILE, Buffer.from('// TEST ONLY: shipped by 0.0.1 only.\n'));

  const withoutLauncher = buildSetup(new Map([...files].filter(([name]) => name !== 'backthought.cmd')));
  assert.notEqual(withoutLauncher.status, 0, 'A bundle without backthought.cmd must not be packed');
  assert.match(withoutLauncher.stderr, /no regular file backthought\.cmd/u);

  const res = buildSetup(files);
  assert.equal(res.status, 0, `The fixture could not be built: ${res.stderr}`);
  return join(work, `BackThought-${OLD_VERSION}-win32-x64-setup.exe`);
}

function runSetup(exe, expectedStatus, args = []) {
  const log = join(work, 'setup.log');
  rmSync(log, { force: true });
  const res = spawnSync(exe, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', `/LOG=${log}`, ...args], {
    encoding: 'utf8', windowsHide: true, timeout: 180_000,
  });
  if (res.status !== expectedStatus) {
    const tail = existsSync(log) ? readFileSync(log, 'utf8').slice(-4000) : '(no log)';
    assert.fail(`Setup exit code ${res.status}, expected ${expectedStatus} (args: ${args.join(' ')})\n${tail}`);
  }
}

function runScriptInstaller(...args) {
  const res = spawnSync(powershellExe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptInstaller, ...args], {
    env: windowsPowerShellEnv(), encoding: 'utf8', windowsHide: true, timeout: 180_000,
  });
  assert.equal(res.status, 0, `install.ps1 ${args.join(' ')} failed: ${res.stderr}\n${res.stdout}`);
}

/** Every folder, link and file below `root`, with the SHA-256 of each file. */
function snapshot(root) {
  const out = {};
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    const abs = join(entry.parentPath, entry.name);
    out[relative(root, abs).replaceAll('\\', '/')] = entry.isSymbolicLink() ? `link to ${readlinkSync(abs)}`
      : entry.isDirectory() ? 'folder' : sha256File(abs);
  }
  return out;
}

/** The whole raw value: text and registry type. */
function assertUserPath(expected, message) {
  assert.deepEqual(readRawPath(), textPath(expected), message);
}

function assertLauncherWorks(root) {
  const res = runLauncher(join(root, 'bin', 'backthought.cmd'), ['--version'], process.env);
  assert.equal(res.status, 0, `Launcher in ${root} failed: ${res.stderr}`);
}

function fileHash(path) {
  return existsSync(path) ? sha256File(path) : null;
}

function assertNotInstalled() {
  assert.equal(readUninstallEntry(), null, 'BackThought must not be registered');
  assert.equal(readSetupRecords(), null, 'No ownership record may exist');
  for (const shortcut of [startMenuShortcut, desktopShortcut]) assert(!existsSync(shortcut), `No shortcut may exist: ${shortcut}`);
}

/** Opens `file` without sharing, as a program that uses it. Returns the function that lets go of it. */
async function lockFile(file) {
  const child = spawn(powershellExe, ['-NoProfile', '-NonInteractive', '-Command',
    '$ErrorActionPreference = "Stop"; $f = [IO.File]::Open($env:BT_TEST_LOCK, "Open", "Read", "None"); [Console]::Out.WriteLine("locked"); [void][Console]::In.ReadLine(); $f.Dispose()',
  ], { env: windowsPowerShellEnv({ BT_TEST_LOCK: file }), stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  const exited = new Promise(done => { child.once('exit', done); });
  const first = await Promise.race([new Promise(done => { child.stdout.once('data', chunk => done(String(chunk))); }), exited]);
  assert.match(String(first), /^locked/u, 'The test could not lock the file');
  return async () => {
    child.stdin.end('\n');
    await exited;
  };
}

/**
 * Runs setup while a rule denies this user to read values of HKCU\Environment (writing stays allowed).
 * One PowerShell process does it all, because PowerShell cannot start while the rule is there.
 */
function runSetupWithUnreadablePath(exe) {
  const exitCode = runPs([
    '$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", [Microsoft.Win32.RegistryKeyPermissionCheck]::ReadWriteSubTree,',
    '  [System.Security.AccessControl.RegistryRights]"ReadPermissions, ChangePermissions")',
    '$access = [System.Security.AccessControl.AccessControlSections]::Access',
    '$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User',
    '$rule = New-Object System.Security.AccessControl.RegistryAccessRule($me, "QueryValues", "Deny")',
    '$acl = $k.GetAccessControl($access); $acl.AddAccessRule($rule); $k.SetAccessControl($acl)',
    'try {',
    '  $readable = $true',
    '  try { [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $false).Dispose() } catch { $readable = $false }',
    '  if ($readable) { throw "The test rule does not stop PATH from being read" }',
    '  $info = New-Object System.Diagnostics.ProcessStartInfo($env:BT_TEST_SETUP, "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART")',
    '  $info.UseShellExecute = $false',
    '  $p = [System.Diagnostics.Process]::Start($info)',
    '  if (-not $p.WaitForExit(180000)) {',
    '    # Setup works in a child process. All of it must be gone before the rule is removed.',
    '    & "$env:SystemRoot\\System32\\taskkill.exe" /PID $p.Id /T /F | Out-Null',
    '    $p.WaitForExit()',
    '    throw "Setup did not finish"',
    '  }',
    '  [Console]::Out.Write($p.ExitCode)',
    '} finally {',
    '  $acl = $k.GetAccessControl($access); [void]$acl.RemoveAccessRule($rule); $k.SetAccessControl($acl)',
    '  $k.Dispose()',
    '}',
  ], { BT_TEST_SETUP: exe });
  assert.equal(exitCode, '0', 'Setup must succeed when PATH cannot be read');
}

/** A refused run changes nothing: files, registration, PATH and shortcuts. */
function assertRefused(exe, args, root) {
  const state = () => ({
    files: snapshot(root),
    entry: readUninstallEntry(),
    records: readSetupRecords(),
    path: readRawPath(),
    shortcuts: [startMenuShortcut, desktopShortcut].map(fileHash),
  });
  const before = state();
  runSetup(exe, REFUSED, args);
  assert.deepEqual(state(), before, 'A refused setup must change nothing');
}

const cases = {
  '1 and 3: upgrade, repair, downgrade, moved folder, cleared PATH task': async (oldSetup) => {
    writeRawUserPath(textPath(BASE_PATH));
    runSetup(oldSetup, 0);
    assert(existsSync(join(appRoot, OLD_ONLY_FILE)), 'The fixture must install its extra file');
    assert(!existsSync(join(appRoot, NEW_ONLY_FILE)), 'The fixture must not have the new file');
    assert.equal(readUninstallEntry().DisplayVersion, OLD_VERSION);
    assertUserPath(`${BASE_PATH};${appBin}`, 'Install must append one PATH entry');
    assert.equal(readOwnedPathEntry(), appBin);

    const userFiles = { 'my-notes.txt': 'mine\n', 'app/my-own.js': '// mine\n' };
    for (const [name, text] of Object.entries(userFiles)) writeFileSync(join(appRoot, name), text);
    const assertUserFiles = () => {
      for (const [name, text] of Object.entries(userFiles)) assert.equal(readFileSync(join(appRoot, name), 'utf8'), text);
    };

    // The second run is a repair with the same version.
    for (const label of ['upgrade', 'repair']) {
      runSetup(newSetup, 0);
      assert(!existsSync(join(appRoot, 'app', 'old-only')), `${label}: the obsolete file and its empty folders must be gone`);
      assert(existsSync(join(appRoot, NEW_ONLY_FILE)), `${label}: the new file must exist`);
      assertUserFiles();
      verifyInstalledManifest(appRoot);
      assertLauncherWorks(appRoot);
      assert.equal(readUninstallEntry().DisplayVersion, version);
      assertUserPath(`${BASE_PATH};${appBin}`, `${label}: there must be exactly one PATH entry`);
      assert.equal(readOwnedPathEntry(), appBin, `${label}: PATH ownership must be kept`);
    }

    assertRefused(oldSetup, [], appRoot);
    const elsewhere = join(work, 'elsewhere');
    assertRefused(newSetup, [`/DIR=${elsewhere}`], appRoot);
    assert(!existsSync(elsewhere), 'A refused folder must not be created');

    // Prerelease order, by changing only the registered version.
    const core = version.split('-')[0];
    const patchUp = core.replace(/\d+$/u, n => String(Number(n) + 1));
    const newer = [patchUp, `${patchUp}-alpha`];
    if (version !== core) newer.push(core, `${version}.1`, `${version}.99999999999999999999`);
    // Build metadata is refused also for a version that would be older.
    for (const registered of [...newer, 'not-a-version', `${OLD_VERSION}+build`]) {
      writeDisplayVersion(registered);
      assertRefused(newSetup, [], appRoot);
    }
    writeDisplayVersion(`${core}-0`);
    runSetup(newSetup, 0);
    assert.equal(readUninstallEntry().DisplayVersion, version);

    runSetup(newSetup, 0, ['/MERGETASKS=!addtopath']);
    assertUserPath(BASE_PATH, 'Clearing the PATH task must remove the owned entry');
    assert.equal(readOwnedPathEntry(), null);

    await uninstallWizard(appRoot);
    assertUserFiles();
    assert.deepEqual(Object.keys(snapshot(appRoot)).sort(), ['app', ...Object.keys(userFiles)].sort(),
      'Uninstall must leave only the user files');
    assertUserPath(BASE_PATH);
  },

  '2: a new file collides with a user file': async (oldSetup) => {
    writeRawUserPath(textPath(BASE_PATH));
    runSetup(oldSetup, 0);
    writeFileSync(join(appRoot, NEW_ONLY_FILE), 'my own limits\n');
    assertRefused(newSetup, [], appRoot);
    await uninstallWizard(appRoot);
    assert.equal(readFileSync(join(appRoot, NEW_ONLY_FILE), 'utf8'), 'my own limits\n');
    assertUserPath(BASE_PATH);
  },

  '4: folders that are not ours': async () => {
    writeRawUserPath(textPath(BASE_PATH));
    for (const name of ['current.json', 'backthought.cmd']) {
      const dir = join(work, `occupied-${name}`);
      mkdirSync(dir);
      writeFileSync(join(dir, name), 'my own file\n');
      assertRefused(newSetup, [`/DIR=${dir}`], dir);
    }
    assert(!existsSync(scriptRoot), 'The script install root must not exist yet');
    for (const dir of [scriptRoot, join(scriptRoot, 'sub')]) {
      runSetup(newSetup, REFUSED, [`/DIR=${dir}`]);
      assert(!existsSync(scriptRoot), 'A refused setup must not create the script install root');
      assertNotInstalled();
      assertUserPath(BASE_PATH);
    }
  },

  '5: coexistence with install.ps1, both install orders and both uninstall orders': async () => {
    const parts = {
      script: {
        root: scriptRoot, bin: scriptBin,
        install: () => runScriptInstaller(),
        uninstall: async () => runScriptInstaller('-Uninstall'),
      },
      wizard: {
        root: appRoot, bin: appBin,
        install: () => runSetup(newSetup, 0),
        uninstall: () => uninstallWizard(appRoot),
      },
    };
    for (const [first, second] of [['script', 'wizard'], ['wizard', 'script']]) {
      for (const removed of ['wizard', 'script']) {
        console.log(`   install ${first}, install ${second}, uninstall ${removed}`);
        const kept = parts[removed === 'wizard' ? 'script' : 'wizard'];
        writeRawUserPath(textPath(BASE_PATH));
        parts[first].install();
        const firstFiles = snapshot(parts[first].root);
        parts[second].install();
        assert.deepEqual(snapshot(parts[first].root), firstFiles, 'The second install must not touch the first');
        assertUserPath([BASE_PATH, parts[first].bin, parts[second].bin].join(';'));

        const keptFiles = snapshot(kept.root);
        await parts[removed].uninstall();
        assert(!existsSync(parts[removed].root), `${removed}: its folder must be gone`);
        assert.deepEqual(snapshot(kept.root), keptFiles, 'Uninstall must not touch the other installation');
        assertUserPath(`${BASE_PATH};${kept.bin}`);
        assertLauncherWorks(kept.root);
        await kept.uninstall();
        assertUserPath(BASE_PATH);
      }
    }
  },

  '6: a PATH entry that existed before the install': async () => {
    // An existing empty folder is an allowed destination.
    const dir = join(work, 'chosen folder');
    mkdirSync(dir);
    const before = `${BASE_PATH};${join(dir, 'bin')};C:\\bt-test-z`;
    writeRawUserPath(textPath(before));
    runSetup(newSetup, 0, [`/DIR=${dir}`]);
    assertUserPath(before);
    assert.equal(readOwnedPathEntry(), null, 'An existing entry is not ours');
    await uninstallWizard(dir);
    assertUserPath(before);
  },

  '7: PATH stored as a type that cannot be read as text': async () => {
    const before = { kind: 'Binary', base64: Buffer.from([0x43, 0x00, 0x3b, 0x00, 0xff, 0x01]).toString('base64') };
    writeRawUserPath(before);
    runSetup(newSetup, 0);
    assert.deepEqual(readRawPath(), before);
    assertLauncherWorks(appRoot);
    await uninstallWizard(appRoot);
    assert.deepEqual(readRawPath(), before);
  },

  '7b: PATH that this user may not read': async () => {
    writeRawUserPath(textPath(BASE_PATH));
    runSetupWithUnreadablePath(newSetup);
    assertUserPath(BASE_PATH, 'An unreadable PATH must not be written');
    assert.equal(readOwnedPathEntry(), null);
    await uninstallWizard(appRoot);
    assertUserPath(BASE_PATH);
  },

  '7c: uninstall cannot change PATH, and a reinstall owns the entry again': async () => {
    writeRawUserPath(textPath(BASE_PATH));
    runSetup(newSetup, 0);
    const installed = readRawPath();
    const unreadable = { kind: 'Binary', base64: 'QwA=' };
    writeRawUserPath(unreadable);
    await uninstallWizard(appRoot, appBin);
    assert.deepEqual(readRawPath(), unreadable);
    writeRawUserPath(installed);
    runSetup(newSetup, 0);
    assert.deepEqual(readRawPath(), installed, 'The entry must not be added twice');
    assert.equal(readOwnedPathEntry(), appBin);
    await uninstallWizard(appRoot);
    assertUserPath(BASE_PATH, 'The entry must be gone after the second uninstall');
  },

  '7d: a PATH record that cannot be read as text': async () => {
    writeRawUserPath(textPath(BASE_PATH));
    runSetup(newSetup, 0);
    const installed = readRawPath();
    writeSetupRecord('OwnedPathEntry', '1', 'DWord');
    await uninstallWizard(appRoot, '1');
    assert.deepEqual(readRawPath(), installed, 'Without a readable record, PATH must not be changed');
    writeSetupRecord('OwnedPathEntry', appBin);
    runSetup(newSetup, 0);
    await uninstallWizard(appRoot);
    assertUserPath(BASE_PATH);
  },

  '7e: the type of PATH stays, and a PATH that did not exist is removed again': async () => {
    // In a REG_SZ value, %TOOLS% is a literal folder name.
    const literal = 'C:\\bt-test-a;%TOOLS%\\bin';
    writeRawUserPath(textPath(literal, 'String'));
    runSetup(newSetup, 0);
    assert.deepEqual(readRawPath(), textPath(`${literal};${appBin}`, 'String'));
    await uninstallWizard(appRoot);
    assert.deepEqual(readRawPath(), textPath(literal, 'String'));

    const missing = { kind: 'None', base64: '' };
    writeRawUserPath(missing);
    for (let run = 0; run < 2; run++) {
      runSetup(newSetup, 0);
      assertUserPath(appBin);
    }
    await uninstallWizard(appRoot);
    assert.deepEqual(readRawPath(), missing);
  },

  '8: PATH with empty segments and separators at the ends': async () => {
    for (const before of ['C:\\bt-test-a;;%BT_TEST_SENTINEL%\\bin;', ';C:\\bt-test-a', '']) {
      writeRawUserPath(textPath(before));
      runSetup(newSetup, 0);
      assertUserPath(before === '' ? appBin : `${before};${appBin}`);
      await uninstallWizard(appRoot);
      assert.deepEqual(readRawPath(), textPath(before));
    }
  },

  '9: shortcuts that the user made': async (oldSetup) => {
    writeRawUserPath(textPath(BASE_PATH));
    // Inno's own [Icons] section would also delete a .url file with the same name.
    const own = [startMenuShortcut, desktopShortcut, desktopShortcut.replace(/lnk$/u, 'url')];
    for (const file of own) writeFileSync(file, `my own ${file}\n`);
    const assertOwn = files => {
      for (const file of files) assert.equal(readFileSync(file, 'utf8'), `my own ${file}\n`, `The user's file changed: ${file}`);
    };
    for (const setup of [oldSetup, newSetup]) {
      runSetup(setup, 0);
      assertOwn(own);
      assert.equal(readSetupRecords().StartMenuShortcut + readSetupRecords().DesktopShortcut, '', 'The user\'s shortcuts must not be recorded');
    }
    await uninstallWizard(appRoot);
    assertOwn(own);
    for (const file of own) unlinkSync(file);

    // The user replaces our desktop shortcut after the install.
    runSetup(oldSetup, 0);
    for (const file of [startMenuShortcut, desktopShortcut]) assert(existsSync(file), `Missing shortcut: ${file}`);
    assert.equal(readSetupRecords().DesktopShortcut.toLowerCase(), desktopShortcut.toLowerCase());
    writeFileSync(desktopShortcut, `my own ${desktopShortcut}\n`);
    runSetup(newSetup, 0);
    assertOwn([desktopShortcut]);
    await uninstallWizard(appRoot);
    assertOwn([desktopShortcut]);
    assert(!existsSync(startMenuShortcut), 'Our own Start Menu shortcut must be gone');
    unlinkSync(desktopShortcut);

    // The recorded desktop folder is another one, as after a move into OneDrive. If the recorded file is still there,
    // the file on the current desktop is the user's copy. If not, the shortcut moved with the folder.
    const otherDesktop = join(work, 'other-desktop');
    mkdirSync(otherDesktop);
    const recorded = join(otherDesktop, 'BackThought.lnk');
    for (const moved of [false, true]) {
      runSetup(newSetup, 0);
      const content = fileHash(desktopShortcut);
      if (!moved) copyFileSync(desktopShortcut, recorded);
      writeSetupRecord('DesktopShortcut', recorded);
      await uninstallWizard(appRoot);
      assert(!existsSync(recorded), 'The recorded shortcut must be gone');
      assert.equal(fileHash(desktopShortcut), moved ? null : content, `Wrong result on the current desktop (moved: ${moved})`);
      if (!moved) unlinkSync(desktopShortcut);
    }

    // Clearing the task on a later run removes our desktop shortcut only.
    runSetup(newSetup, 0);
    runSetup(newSetup, 0, ['/MERGETASKS=!desktopicon']);
    assert(!existsSync(desktopShortcut), 'Clearing the task must remove our desktop shortcut');
    assert(existsSync(startMenuShortcut));
    await uninstallWizard(appRoot);
  },

  '10: a program folder replaced by a junction': async (oldSetup) => {
    writeRawUserPath(textPath(BASE_PATH));
    runSetup(oldSetup, 0);
    // One folder with only generated files, and one with files of the manifest.
    for (const [folder, file] of [['bin', 'backthought.cmd'], ['app', 'bin/backthought.mjs']]) {
      const outside = join(work, `outside-${folder}`);
      mkdirSync(dirname(join(outside, file)), { recursive: true });
      writeFileSync(join(outside, file), 'outside BackThought\n');
      const before = snapshot(outside);
      const saved = join(work, `saved-${folder}`);
      renameSync(join(appRoot, folder), saved);
      symlinkSync(outside, join(appRoot, folder), 'junction');
      assertRefused(newSetup, [], appRoot);
      assert.deepEqual(snapshot(outside), before, 'Setup must not write through a junction');
      unlinkSync(join(appRoot, folder));
      renameSync(saved, join(appRoot, folder));
    }
    runSetup(newSetup, 0);
    await uninstallWizard(appRoot);
    assertUserPath(BASE_PATH);
  },

  '11: an obsolete file that is in use during the upgrade': async (oldSetup) => {
    writeRawUserPath(textPath(BASE_PATH));
    runSetup(oldSetup, 0);
    const obsolete = join(appRoot, OLD_ONLY_FILE);
    const release = await lockFile(obsolete);
    try {
      runSetup(newSetup, 0);
      assert(existsSync(obsolete), 'The locked file must have survived the upgrade');
    } finally {
      await release();
    }
    await uninstallWizard(appRoot);
    assert(!existsSync(obsolete), 'Uninstall must remove the obsolete file');
    assertUserPath(BASE_PATH);
  },
};

const originalPath = readRawPath();
try {
  assert(!existsSync(appRoot) && !existsSync(scriptRoot), 'The runner must start without BackThought');
  const oldSetup = buildOldSetup();
  for (const [name, run] of Object.entries(cases)) {
    console.log(`Case ${name}`);
    assertNotInstalled();
    await run(oldSetup);
    assertNotInstalled();
    // Only the user files that the case itself created can be left here.
    rmSync(appRoot, { recursive: true, force: true });
  }
  console.log('Setup wizard upgrade, refusal, coexistence, PATH and shortcut tests passed.');
} finally {
  writeRawUserPath(originalPath);
  rmSync(work, { recursive: true, force: true });
}
