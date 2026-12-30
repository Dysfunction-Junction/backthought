// Build the BackThought double-clickable Windows installation wizard (.exe) using pinned Inno Setup (D-27).
// Packs strictly from the already-scanned release ZIP bundle (never from a raw source checkout),
// re-verifies MANIFEST.sha256 + pinned OpenJS-signed node.exe before invoking ISCC.exe, and scans
// the compiled setup executable for leaked build-machine paths.
//
// Usage:
//   node packaging/windows/build-installer.mjs --zip <path> --version <semver> --out-dir <dir> --iscc <ISCC.exe>
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { inspectZip } from '../bundle/archive-codec.mjs';
import { loadRuntimePin, sha256File, verifyWindowsAuthenticode } from '../node/fetch-runtime.mjs';
import { matchIdentifiers } from '../../scripts/check-identifiers.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ISS_TEMPLATE = join(REPO_ROOT, 'packaging', 'windows', 'backthought.iss');
const ICON = join(REPO_ROOT, 'packaging', 'windows', 'backthought.ico');
const WIN_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/u;

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--zip') opts.zip = argv[++i];
    else if (a === '--version') opts.version = argv[++i];
    else if (a === '--out-dir') opts.outDir = argv[++i];
    else if (a === '--iscc') opts.iscc = argv[++i];
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

function isSafeRelPath(relPath) {
  // Printable ASCII only: the setup script reads the manifest without a character set.
  if (!relPath || !/^[\x20-\x7e]+$/u.test(relPath)) return false;
  if (relPath.includes('\0') || relPath.includes('\\') || relPath.includes(':')) return false;
  if (relPath.startsWith('/')) return false;
  const parts = relPath.split('/');
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') return false;
    if (part.endsWith('.') || part.endsWith(' ')) return false;
    if (WIN_RESERVED_NAME_RE.test(part)) return false;
  }
  return true;
}

function verifyManifest(stageDir) {
  const manifestPath = join(stageDir, 'MANIFEST.sha256');
  assert(existsSync(manifestPath), 'Extracted bundle is missing MANIFEST.sha256');
  const lines = readFileSync(manifestPath, 'utf8').split(/\r?\n/u).filter(Boolean);
  assert(lines.length > 0, 'MANIFEST.sha256 is empty');
  const listed = new Set();
  for (const line of lines) {
    const m = /^([0-9a-f]{64})  (.+)$/u.exec(line);
    assert(m, `Malformed line in MANIFEST.sha256: ${line}`);
    const [, expectedSha, relPath] = m;
    assert(isSafeRelPath(relPath), `Unsafe path in MANIFEST.sha256: ${relPath}`);
    assert(!listed.has(relPath), `Duplicate path in MANIFEST.sha256: ${relPath}`);
    listed.add(relPath);
    const abs = join(stageDir, ...relPath.split('/'));
    assert(existsSync(abs), `Missing file listed in MANIFEST.sha256: ${relPath}`);
    const actualSha = sha256File(abs);
    assert.equal(actualSha, expectedSha, `MANIFEST.sha256 mismatch for ${relPath}`);
  }
  // Both directions: an unlisted file would be packed without ever being verified.
  const staged = readdirSync(stageDir, { recursive: true, withFileTypes: true })
    .filter(entry => !entry.isDirectory())
    .map(entry => relative(stageDir, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
    .filter(relPath => relPath !== 'MANIFEST.sha256');
  assert.deepEqual(staged.sort(), [...listed].sort(), 'Staged files differ from MANIFEST.sha256');
}

function scanCompiledExeForBuildPaths(exePath, extraForbiddenStrings) {
  const bytes = readFileSync(exePath);
  const views = [
    { encoding: 'latin1', start: 0, width: 1, text: bytes.toString('latin1') },
    { encoding: 'utf16le-0', start: 0, width: 2, text: bytes.subarray(0, bytes.length & ~1).toString('utf16le') },
    { encoding: 'utf16le-1', start: 1, width: 2, text: bytes.subarray(1, 1 + ((bytes.length - 1) & ~1)).toString('utf16le') },
  ];
  const regexes = [
    { label: 'users-path', re: /[A-Za-z]:[\\/]Users[\\/][^\\/\s\0]{2,}/iu },
    { label: 'gh-win-workspace', re: /[Dd]:[\\/]a[\\/][^\\/\s\0]{2,}/iu },
    { label: 'posix-home-path', re: /\/home\/[^/\s\0]{2,}/u },
  ];
  const findings = [];
  for (const view of views) {
    const lowerText = view.text.toLowerCase();
    for (const needle of extraForbiddenStrings) {
      if (needle.length < 6) continue;
      const idx = lowerText.indexOf(needle.toLowerCase());
      if (idx >= 0) {
        findings.push(`forbidden build path (${view.encoding}, offset ${view.start + idx * view.width})`);
      }
    }
    for (const { label, re } of regexes) {
      const m = re.exec(view.text);
      if (m) {
        findings.push(`${label} (${view.encoding}, offset ${view.start + m.index * view.width})`);
      }
    }
  }
  if (findings.length > 0) {
    throw new Error(`Compiled installer leaked build-machine paths: ${findings.join('; ')}`);
  }
}

function scanTextForIdentifiers(label, content) {
  const hits = matchIdentifiers(content);
  if (hits.length > 0) {
    const rules = hits.map(h => `${h.label}@${h.offset}`).join(', ');
    throw new Error(`Identifier check failed on ${label}: ${rules}`);
  }
}

function main() {
  assert.equal(process.platform, 'win32', 'build-installer.mjs must run on Windows');
  const opts = parseArgs(process.argv.slice(2));
  assert(opts.zip && opts.version && opts.outDir && opts.iscc,
    'Required: --zip <path> --version <semver> --out-dir <dir> --iscc <ISCC.exe>');
  assert(opts.version.length <= 64, `Version exceeds 64 characters: ${opts.version}`);
  const semverMatch = SEMVER_RE.exec(opts.version);
  assert(semverMatch, `Invalid strict SemVer version: ${opts.version}`);
  // Windows version resources hold 16-bit numbers.
  assert(semverMatch.slice(1, 4).every(part => Number(part) <= 65535), `Version number above 65535: ${opts.version}`);
  const numericVersion = `${semverMatch[1]}.${semverMatch[2]}.${semverMatch[3]}.0`;

  const zipPath = resolve(opts.zip);
  const outDir = resolve(opts.outDir);
  const isccPath = resolve(opts.iscc);
  assert(existsSync(zipPath), `Missing bundle zip: ${zipPath}`);
  assert(existsSync(isccPath), `Missing ISCC.exe: ${isccPath}`);
  assert(existsSync(ISS_TEMPLATE), `Missing Inno Setup template: ${ISS_TEMPLATE}`);
  mkdirSync(outDir, { recursive: true });

  const pin = loadRuntimePin(REPO_ROOT);
  const winSpec = pin.platforms['win32-x64'];
  assert(winSpec, 'Missing win32-x64 runtime pin');

  const expectedPrefix = `backthought-${opts.version}-win32-x64/`;
  const outputBaseFilename = `BackThought-${opts.version}-win32-x64-setup`;
  const work = mkdtempSync(join(tmpdir(), 'backthought-inno-'));

  try {
    const stageDir = join(work, 'stage');
    mkdirSync(stageDir, { recursive: true });

    const inspected = inspectZip(readFileSync(zipPath));
    assert(inspected.entries.length > 0, 'Bundle zip contains zero entries');
    for (const entry of inspected.entries) {
      assert(!entry.isSymlink && !entry.isSpecial, `Refusing symlink or special ZIP entry: ${entry.name}`);
      if (entry.isDir) continue;
      assert(entry.name.startsWith(expectedPrefix), `Unexpected entry outside ${expectedPrefix}: ${entry.name}`);
      const rel = entry.name.slice(expectedPrefix.length);
      assert(isSafeRelPath(rel), `Unsafe archive entry path: ${rel}`);
      const dest = join(stageDir, ...rel.split('/'));
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, entry.data, { flag: 'wx' });
    }

    // Re-verify MANIFEST.sha256 + exact pinned OpenJS-signed node.exe before packing.
    verifyManifest(stageDir);
    // The generated launcher calls this file, so a bundle without it would install a broken command.
    assert(lstatSync(join(stageDir, 'backthought.cmd'), { throwIfNoEntry: false })?.isFile(),
      'The bundle has no regular file backthought.cmd at its root');
    const nodeExePath = join(stageDir, ...winSpec.binaryPathInBundle.split('/'));
    assert(existsSync(nodeExePath), `Missing bundled node.exe at ${winSpec.binaryPathInBundle}`);
    const nodeSha = sha256File(nodeExePath);
    assert.equal(nodeSha, winSpec.binarySha256, 'Staged node.exe SHA-256 mismatch against runtime pin');
    verifyWindowsAuthenticode(nodeExePath, winSpec.authenticodeSubject);

    // The only added files: the launcher shim for PATH and shortcuts, and the icon. `wx` refuses to replace a verified file.
    const binDir = join(stageDir, 'bin');
    mkdirSync(binDir, { recursive: true });
    const shimBody = [
      '@echo off',
      'setlocal DisableDelayedExpansion',
      '"%~dp0..\\backthought.cmd" %* & exit /b',
      '',
    ].join('\r\n');

    scanTextForIdentifiers('bin/backthought.cmd', shimBody);
    scanTextForIdentifiers('packaging/windows/backthought.iss', readFileSync(ISS_TEMPLATE, 'utf8'));

    writeFileSync(join(binDir, 'backthought.cmd'), shimBody, { encoding: 'utf8', flag: 'wx' });
    writeFileSync(join(binDir, 'backthought.ico'), readFileSync(ICON), { flag: 'wx' });

    const compileOut = join(work, 'out');
    mkdirSync(compileOut, { recursive: true });
    execFileSync(
      isccPath,
      [
        '/Qp',
        `/DMyAppVersion=${opts.version}`,
        `/DMyNumericVersion=${numericVersion}`,
        `/DMySourceDir=${stageDir}`,
        `/DMyOutputDir=${compileOut}`,
        `/DMyOutputBaseFilename=${outputBaseFilename}`,
        ISS_TEMPLATE,
      ],
      { cwd: REPO_ROOT, stdio: 'inherit', windowsHide: true },
    );

    const compiledExe = join(compileOut, `${outputBaseFilename}.exe`);
    assert(existsSync(compiledExe), `ISCC did not produce ${compiledExe}`);

    const forbiddenStrings = [
      work,
      stageDir,
      process.env.GITHUB_WORKSPACE ?? '',
      process.env.USERPROFILE ?? '',
      process.env.RUNNER_TEMP ?? '',
    ].filter(Boolean);
    scanCompiledExeForBuildPaths(compiledExe, forbiddenStrings);

    const exeBytes = readFileSync(compiledExe);
    const exeSha = createHash('sha256').update(exeBytes).digest('hex');
    const finalExe = join(outDir, `${outputBaseFilename}.exe`);
    const tmpOut = join(outDir, `.${outputBaseFilename}.exe.tmp-${process.pid}`);
    writeFileSync(tmpOut, exeBytes);
    renameSync(tmpOut, finalExe);
    const sizeBytes = statSync(finalExe).size;

    console.log(JSON.stringify({
      ok: true,
      installer: `${outputBaseFilename}.exe`,
      sha256: exeSha,
      sizeBytes,
      version: opts.version,
      numericVersion,
      nodeSha256: nodeSha,
    }));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

main();
