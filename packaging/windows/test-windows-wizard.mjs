// End-to-end verification of the double-clickable BackThought Windows installation wizard (.exe) (D-27).
// Tests silent install on a path with spaces + Unicode, MANIFEST + node.exe Authenticode verification,
// Start Menu and desktop shortcuts with their icon, Apps & Features uninstall registry entry, HKCU Path REG_EXPAND_SZ preservation,
// hostile PATH / NODE_OPTIONS resilience, init-inside-install-root refusal, check/init/import/search/wizard,
// and vault-preserving silent uninstall.
//
// Usage:
//   node packaging/windows/test-windows-wizard.mjs --assets-dir <dir> --version <ver>
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { packZip } from '../bundle/archive-codec.mjs';
import { loadRuntimePin, sha256File, verifyWindowsAuthenticode } from '../node/fetch-runtime.mjs';
import {
  desktopFolder, MACHINE_ENVIRONMENT_KEY, pathText, readIconImages, readRawPath, readShortcut, readUninstallEntry,
  requireCiRunner, runLauncher, startMenuShortcut, textPath, uninstallWizard, verifyInstalledManifest, writeRawUserPath,
} from './wizard-test-lib.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--assets-dir') opts.assetsDir = argv[++i];
    else if (argv[i] === '--version') opts.version = argv[++i];
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  return opts;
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

async function main() {
  requireCiRunner();
  const opts = parseArgs(process.argv.slice(2));
  assert(opts.assetsDir && opts.version, 'Usage: node packaging/windows/test-windows-wizard.mjs --assets-dir <dir> --version <ver>');

  const assetsDir = resolve(opts.assetsDir);
  const version = opts.version;
  const setupExe = join(assetsDir, `BackThought-${version}-win32-x64-setup.exe`);
  assert(existsSync(setupExe), `Missing ${setupExe}`);

  const pin = loadRuntimePin(REPO_ROOT);
  const winSpec = pin.platforms['win32-x64'];
  const origUserPath = readRawPath();
  const origMachinePath = readRawPath('LocalMachine', MACHINE_ENVIRONMENT_KEY);
  const testVarToken = '%FOUNDRY_TEST_SENTINEL%\\bin';
  const work = mkdtempSync(join(realpathSync.native(tmpdir()), 'bt-win-wizard-test-'));

  try {
    const seededUserPath = origUserPath.kind === 'None' ? testVarToken : `${pathText(origUserPath)};${testVarToken}`;
    writeRawUserPath(textPath(seededUserPath));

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

    // 3. Verify the icon and both shortcuts (the desktop shortcut is on by default).
    const icon = join(installDir, 'bin', 'backthought.ico');
    const sourceIcon = join(REPO_ROOT, 'packaging', 'windows', 'backthought.ico');
    assert.equal(sha256File(icon), sha256File(sourceIcon), 'Installed icon differs from the repository icon');
    const iconImages = readIconImages(sourceIcon);
    assert.deepEqual(iconImages.map(image => image.size), [16, 24, 32, 48, 64, 128, 256]);
    const setupBytes = readFileSync(setupExe);
    for (const { size, data } of iconImages) assert(setupBytes.includes(data), `The setup exe does not carry the ${size} px icon`);
    const desktopShortcut = join(desktopFolder(), 'BackThought.lnk');
    for (const shortcut of [startMenuShortcut, desktopShortcut]) {
      assert(existsSync(shortcut), `Missing shortcut: ${shortcut}`);
      const sc = readShortcut(shortcut);
      assert.equal(sc.target.toLowerCase(), launcher.toLowerCase(), `Unexpected target of ${shortcut}`);
      assert.equal(sc.args, 'open', `Unexpected arguments of ${shortcut}`);
      assert.equal(sc.icon.toLowerCase(), icon.toLowerCase(), `Unexpected icon of ${shortcut}`);
      assert.equal(sc.iconIndex, 0);
    }

    // 4. Verify Apps & Features uninstall registry entry.
    const regEntry = readUninstallEntry();
    assert(regEntry, `Missing Uninstall registry entry: HKCU`);
    assert.equal(regEntry.DisplayName, 'BackThought', `Unexpected DisplayName: ${regEntry.DisplayName}`);
    assert.equal(regEntry.DisplayVersion, version, `Unexpected DisplayVersion: ${regEntry.DisplayVersion}`);

    assert.equal(regEntry.DisplayIcon.toLowerCase(), icon.toLowerCase(), `Unexpected DisplayIcon: ${regEntry.DisplayIcon}`);

    // 5. Verify HKCU Path preserves %VAR% as REG_EXPAND_SZ and adds <installDir>\bin; HKLM untouched.
    assert.deepEqual(readRawPath(), textPath(`${seededUserPath};${join(installDir, 'bin')}`), 'Install must append exactly one HKCU Path entry');
    assert.deepEqual(readRawPath('LocalMachine', MACHINE_ENVIRONMENT_KEY), origMachinePath, 'Machine PATH must never be modified');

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

    // 7. Start the app as the shortcut does (plus --no-browser), confirm loopback URL, then kill cleanly.
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const wizProc = spawn(join(sysRoot, 'System32', 'cmd.exe'), [
      '/d', '/s', '/c', `""${launcher}" open --vault "${vaultDir}" --no-browser"`,
    ], { env: hostileEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
    const wizUrl = await resolveWizardUrl(wizProc);
    spawnSync(join(sysRoot, 'System32', 'taskkill.exe'), ['/PID', String(wizProc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    assert(wizUrl, 'BackThought did not print a loopback URL');

    // 8. Drop user-keep.txt, hash vault, uninstall silently, and assert clean vault-safe removal.
    const userKeep = join(installDir, 'user-keep.txt');
    writeFileSync(userKeep, 'keep-me\n', 'utf8');
    const vaultHashBefore = hashDirectoryTree(vaultDir);

    await uninstallWizard(installDir);
    assert(!existsSync(launcher), 'Uninstall must remove bin\\backthought.cmd');
    assert(!existsSync(installedNode), 'Uninstall must remove runtime\\node.exe');
    assert(!existsSync(icon), 'Uninstall must remove the icon');
    assert(!existsSync(startMenuShortcut), 'Uninstall must remove the Start Menu shortcut');
    assert(!existsSync(desktopShortcut), 'Uninstall must remove the desktop shortcut');

    assert.deepEqual(readRawPath(), textPath(seededUserPath), 'Uninstall must restore HKCU Path byte for byte');

    assert(existsSync(userKeep), 'Uninstall must NEVER delete user files inside install dir');
    assert.equal(hashDirectoryTree(vaultDir), vaultHashBefore, 'Uninstall must leave vault hash byte-identical');

    console.log('Windows installation wizard (.exe) end-to-end tests passed.');
  } finally {
    writeRawUserPath(origUserPath);
    rmSync(work, { recursive: true, force: true });
  }
}

await main();
