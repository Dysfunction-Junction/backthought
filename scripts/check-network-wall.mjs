// CI check (A-82): only `packages/connect` may reach the network, and it reaches nothing else of this repository.
// The offline gate shows at run time that the commands send nothing. This check also covers code that no test runs.
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Every file that may name a network tool, with the reason. A line that is no longer needed is an error too. */
const ALLOWED = {
  'packages/connect/src/network.ts': ['http', 'https'], // the one function that sends requests; http only for tests
  'packages/connect/src/sign-in.ts': ['http'], // the listener on 127.0.0.1 for one answer of the browser
  'packages/connect/src/node.d.ts': ['http', 'https'], // types
  'packages/facts-ledger/src/query.ts': ['fetch'], // a development tool, not shipped: a model on this computer
  'packages/facts-ledger/src/node.d.ts': ['fetch'], // types
  'packages/wizard/src/server.ts': ['http'], // the page server on 127.0.0.1
  'packages/wizard/src/body.ts': ['http'], // types of that server
  'packages/wizard/src/node.d.ts': ['http'], // types
  'packages/wizard/static/app-session.js': ['fetch', 'sendBeacon'], // the page to its own server
  'packages/wizard/static/wizard.js': ['fetch', 'sendBeacon'], // the page to its own server
};

const MODULES = 'https?|http2|net|tls|dgram|dns|dns\\/promises|inspector|inspector\\/promises|quic';
/** With `node:` anywhere, and without it where a module is loaded. */
const MODULE = new RegExp(`(['"\`])node:(${MODULES})\\1|(?:\\bfrom|\\bimport|\\bimport\\s*\\(|\\brequire\\s*\\()\\s*(['"\`])(${MODULES})\\3`, 'gu');
const GLOBAL = /(?<![\w$.#'"`-])(?:(?:globalThis|window|self)\s*\.\s*)?(fetch|WebSocket|WebSocketStream|EventSource|XMLHttpRequest|WebTransport|RTCPeerConnection)\b(?!['"`:-]|\.ts['"])|\b(sendBeacon|getBuiltinModule)\b|\bprocess\s*\.\s*(binding)\b/gu;
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(['"`])([^'"`\n]+)\1/gu;
const COMPUTED_IMPORT = /\bimport\s*\(\s*(?!['"])/gu;

/** Comments name these things to explain them. Strings stay, because a module name is a string. */
const withoutComments = text => text.replace(/\/\*[\s\S]*?\*\/|(^|[^:'"`\\])\/\/[^\n]*/gu, '$1');

/** The network tools that a source text names. */
export function networkUses(source) {
  const text = withoutComments(source);
  const found = new Set([...text.matchAll(MODULE)].map(match => match[2] ?? match[4]));
  for (const match of text.matchAll(GLOBAL)) found.add(match[1] ?? match[2] ?? match[3]);
  return [...found].sort();
}

/** What `packages/connect` may not import: anything but Node itself and its own files. */
export function foreignImports(source) {
  const text = withoutComments(source);
  const found = [...text.matchAll(SPECIFIER)].map(match => match[2]).filter(name => !/^node:[a-z]+$/u.test(name) && !/^\.\/[\w-]+\.ts$/u.test(name) && name !== '../dist/run.js');
  return [...found, ...[...text.matchAll(COMPUTED_IMPORT)].map(() => 'import(...)')];
}

function selfTest() {
  const uses = {
    "import { request } from 'node:https';": ['https'], "import net from 'net';": ['net'], "await import('node:http2')": ['http2'], "require('dns/promises')": ['dns/promises'],
    "import type { Socket } from \"node:dgram\";": ['dgram'], 'await fetch(url)': ['fetch'], 'const get = globalThis.fetch;': ['fetch'], 'new WebSocket(a)': ['WebSocket'], 'navigator.sendBeacon(a)': ['sendBeacon'],
    "process.getBuiltinModule('x')": ['getBuiltinModule'], 'x = 1; // node:https fetch(': [], "/* import 'node:net' */ const a = 'a network';": [], "link('https://example.com')": [], 'session.fetchAccount()': [], "task === 'fetch'": [], "['tls', 'net']": [],
  };
  const foreign = {
    "import { a } from './session.ts';": 0, "import { createHash } from 'node:crypto';": 0, "import { a } from 'vault/codec';": 1, "import a from '../../index/dist/index.js';": 1, "export * from 'foundry-cli';": 1,
    "import 'importers';": 1, 'await import(name)': 1, 'await import(`x`)': 2, "import { a } from '../dist/run.js';": 0,
  };
  for (const [text, expected] of Object.entries(uses)) if (networkUses(text).join() !== expected.join()) throw new Error(`self-test failed for: ${text} -> ${networkUses(text)}`);
  for (const [text, expected] of Object.entries(foreign)) if (foreignImports(text).length !== expected) throw new Error(`self-test failed for: ${text}`);
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (['node_modules', 'dist', 'test', 'bench', 'scripts'].includes(name)) continue;
    const full = join(dir, name);
    const stats = lstatSync(full);
    if (stats.isDirectory()) walk(full, out);
    else if (stats.isFile() && /\.(?:[cm]?ts|[cm]?js|html)$/u.test(name)) out.push(full);
  }
  return out;
}

selfTest();
const files = walk(join(REPO_ROOT, 'packages'));
const unused = new Map(Object.entries(ALLOWED).map(([file, names]) => [file, new Set(names)]));
const problems = [];
for (const path of files) {
  const file = relative(REPO_ROOT, path).split(sep).join('/');
  const source = readFileSync(path, 'utf8');
  for (const name of networkUses(source)) {
    if (!unused.get(file)?.delete(name)) problems.push(`${file}: the network tool "${name}" is allowed only in packages/connect, or in a file that this check lists`);
  }
  if (file.startsWith('packages/connect/')) for (const name of foreignImports(source)) problems.push(`${file}: may not import "${name}"`);
  else if (/foundry-connect|packages\/connect\/|\.\.\/connect\//u.test(withoutComments(source))) problems.push(`${file}: may not load packages/connect; it runs as a process of its own`);
}
for (const [file, names] of unused) for (const name of names) problems.push(`${file}: no longer uses "${name}"; take it out of the list in this check`);
const manifest = JSON.parse(readFileSync(join(REPO_ROOT, 'packages/connect/package.json'), 'utf8'));
for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) if (manifest[field] !== undefined) problems.push(`packages/connect/package.json: no ${field}`);

for (const problem of problems) console.error(problem);
if (problems.length > 0) process.exit(1);
console.log(`Network wall check passed (${files.length} source files; self-test passed).`);
