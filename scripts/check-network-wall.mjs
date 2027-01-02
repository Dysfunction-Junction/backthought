// CI check (A-82): only `packages/connect` may reach the network, and it loads nothing else of this repository.
//
// This is a guard against accidents, not a proof. It reads the source with the TypeScript parser and finds the plain ways
// to a network tool, also an alias or a computed name. Code that hides on purpose what it does gets past it, and so does
// a program that a listed file starts. The offline gate shows at run time that the commands send nothing.
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Every file that may name such a tool, with the reason. A line that is no longer needed is an error too. */
const ALLOWED = {
  'packages/connect/src/network.ts': ['http.Agent', 'http.request', 'http types', 'https.Agent', 'https.request'], // the one function that sends requests; http only for tests
  'packages/connect/src/sign-in.ts': ['http.createServer', 'http types'], // the listener on 127.0.0.1 for one answer of the browser
  'packages/connect/src/node.d.ts': ['http types', 'https types'],
  'packages/facts-ledger/src/query.ts': ['fetch', 'child_process'], // a development tool, not shipped: a model on this computer
  'packages/facts-ledger/src/node.d.ts': ['fetch', 'child_process'],
  'packages/facts-ledger/src/git.ts': ['child_process'], // git
  'packages/facts-ledger/src/eval/fixture.ts': ['child_process'], // git
  'packages/facts-ledger/src/eval/runner.ts': ['child_process'], // the model that a developer names
  'packages/cli/src/check.ts': ['child_process'], // tools of the system that look at disks
  'packages/cli/src/commands.ts': ['child_process'],
  'packages/cli/src/node.d.ts': ['child_process'],
  'packages/index/src/driver.ts': ['createRequire', 'package better-sqlite3-multiple-ciphers'], // the database addon
  'packages/index/src/node.d.ts': ['createRequire'],
  'packages/vault/codec/src/second-copy.ts': ['child_process'], // tools of the system that look at disks
  'packages/vault/codec/src/windows-volume.ts': ['child_process'],
  'packages/vault/codec/src/node.d.ts': ['child_process'],
  'packages/wizard/src/server.ts': ['http.createServer', 'http types'], // the page server on 127.0.0.1
  'packages/wizard/src/body.ts': ['http types'],
  'packages/wizard/src/child.ts': ['child_process'], // the `backthought` command
  'packages/wizard/src/open.ts': ['child_process'], // opens the browser
  'packages/wizard/src/node.d.ts': ['http types', 'child_process'],
  'packages/wizard/static/app-session.js': ['fetch', 'sendBeacon'], // the page to its own server
  'packages/wizard/static/wizard.js': ['fetch', 'sendBeacon'], // the page to its own server
};
const OWN_PACKAGES = ['vault', 'importers', 'foundry-index', 'foundry-profiles', 'foundry-wizard', 'foundry-cli', 'facts-ledger', 'foundry-connect'];

const NETWORK_MODULES = new Set(['http', 'https', 'http2', 'net', 'tls', 'dgram', 'dns', 'dns/promises', 'inspector', 'inspector/promises', 'quic', '_http_client', '_tls_wrap']);
const GLOBALS = new Set(['fetch', 'WebSocket', 'WebSocketStream', 'EventSource', 'XMLHttpRequest', 'WebTransport', 'RTCPeerConnection', 'Image', 'importScripts', 'eval', 'Function']);
/** Found under any object: nothing else here has these names. */
const ANYWHERE = new Set(['sendBeacon', 'getBuiltinModule', 'createRequire', '_linkedBinding', 'dlopen']);
/** An object that holds the tools above. Its field must be written out. */
const HOLDERS = new Set(['globalThis', 'window', 'self', 'global']);

const bare = name => name.replace(/^node:/u, '');
const textOf = node => (node !== undefined && ts.isStringLiteralLike(node) ? node.text : undefined);

/** What a source text names: `found` for every file, `loads` for what it loads. */
export function readSource(source, name = 'x.ts') {
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
  const found = new Set();
  // `window` and `self` are also names of ordinary variables here.
  const holders = new Set(HOLDERS);
  const declared = node => {
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)) && ts.isIdentifier(node.name) && node.name.text !== 'globalThis') holders.delete(node.name.text);
    ts.forEachChild(node, declared);
  };
  declared(file);
  const loads = [];
  const load = (specifier, names, isType = false) => {
    if (specifier === undefined) return void found.add('computed import');
    loads.push(specifier);
    const module = bare(specifier);
    if (NETWORK_MODULES.has(module)) for (const one of isType ? ['types'] : names) found.add(one === 'types' ? `${module} types` : `${module}.${one}`);
    else if (module === 'child_process') found.add('child_process');
    else if (!/^(?:node:|\.{1,2}\/)/u.test(specifier) && !OWN_PACKAGES.includes(specifier.split('/')[0])) found.add(`package ${specifier}`);
  };
  const namesOf = clause => {
    if (clause === undefined) return [['*', false]];
    const names = clause.name === undefined ? [] : [['*', clause.isTypeOnly]];
    const bindings = clause.namedBindings;
    if (bindings !== undefined && ts.isNamespaceImport(bindings)) names.push(['*', clause.isTypeOnly]);
    else for (const one of bindings?.elements ?? []) names.push([(one.propertyName ?? one.name).text, clause.isTypeOnly || one.isTypeOnly]);
    return names;
  };
  const visit = node => {
    if (ts.isImportDeclaration(node)) {
      const names = namesOf(node.importClause).map(([one, isType]) => (isType ? 'types' : one));
      for (const one of names) if (ANYWHERE.has(one)) found.add(one);
      load(textOf(node.moduleSpecifier), names.length > 0 ? names : ['*']);
      return;
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) return void load(textOf(node.moduleSpecifier), ['*']);
    if (ts.isImportTypeNode(node)) load(textOf(node.argument.literal), [], true);
    else if (ts.isExternalModuleReference(node)) load(textOf(node.expression), ['*']);
    else if (ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name)) load(node.name.text, [], true);
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) load(textOf(node.arguments[0]), ['*']);
    else if (ts.isStringLiteralLike(node) && node.text.startsWith('node:') && NETWORK_MODULES.has(bare(node.text)) && !ts.isCallExpression(node.parent) && !ts.isLiteralTypeNode(node.parent) && !ts.isModuleDeclaration(node.parent)) found.add(`${bare(node.text)}.*`);
    else if (ts.isElementAccessExpression(node)) {
      const field = textOf(node.argumentExpression);
      const holder = ts.isIdentifier(node.expression) ? node.expression.text : '';
      if (holders.has(holder) || holder === 'process' || holder === 'navigator') {
        if (field === undefined) found.add(`${holder}[...]`);
        else if (GLOBALS.has(field)) found.add(field);
      }
      if (ANYWHERE.has(field) || (holder === 'process' && field === 'binding')) found.add(field);
    } else if (ts.isIdentifier(node)) {
      const { text, parent } = node;
      const isField = ts.isPropertyAccessExpression(parent) && parent.name === node;
      const owner = isField ? parent.expression : undefined;
      const ownerName = owner === undefined ? undefined : ts.isIdentifier(owner) ? owner.text : ts.isPropertyAccessExpression(owner) ? owner.name.text : '';
      // `{ fetch: 1 }` and `{ fetch(): void }` are names of something else; `{ fetch: f } = globalThis` is not.
      const isOwnName = (ts.isPropertyAssignment(parent) && parent.name === node) || ts.isMethodDeclaration(parent) || ts.isMethodSignature(parent) || ts.isPropertySignature(parent) || ts.isPropertyDeclaration(parent);
      if (ANYWHERE.has(text) || (text === 'binding' && ownerName === 'process')) found.add(text);
      else if (GLOBALS.has(text) && !isOwnName && (!isField || holders.has(ownerName))) found.add(text);
      // The holder under another name: then its fields can no longer be seen.
      else if (holders.has(text) && !isField && !isOwnName && !((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === node)
        && !ts.isTypeOfExpression(parent)) found.add(`alias of ${text}`);
    }
    // A picture or a script that a page makes loads its address at once.
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left) && ['src', 'srcset', 'srcdoc'].includes(node.left.name.text)) found.add(`.${node.left.name.text} =`);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return { found: [...found].sort(), loads };
}

/** An address of another computer in a page file. */
const remoteInPage = html => /\b(?:src|srcset|action|data)\s*=\s*["']?\s*(?:https?:)?\/\//iu.test(html) || /<link\b[^>]*\bhref\s*=\s*["']?\s*(?:https?:)?\/\//iu.test(html) || /<script\b(?![^>]*\bsrc=)/iu.test(html);
const isOwnFile = name => /^\.\/[\w-]+\.ts$/u.test(name) || name === '../dist/run.js' || /^node:[a-z]+$/u.test(name);

function selfTest() {
  const uses = {
    "import { request } from 'node:https';": 'https.request', "import net from 'net';": 'net.*', "import * as h from 'http';": 'http.*', "import { createServer as c, request } from 'node:http';": 'http.createServer,http.request',
    "import type { Socket } from \"node:dgram\";": 'dgram types', "import 'node:tls';": 'tls.*', "export * from 'node:dns';": 'dns.*', "await import('node:http2')": 'http2.*', "require('dns/promises')": 'dns/promises.*',
    'await import(name)': 'computed import', 'await import(`node:${x}`)': 'computed import', 'require(name)': 'computed import', "await import('node:' + x)": 'computed import',
    "import { createRequire } from 'node:module';": 'createRequire', "import m from 'node:module'; m.createRequire(a)('x')": 'createRequire', "const n = 'node:net';": 'net.*',
    'await fetch(url)': 'fetch', 'const get = globalThis.fetch;': 'fetch', "globalThis['fetch'](a)": 'fetch', 'window[name](a)': 'window[...]', 'const { fetch: f } = globalThis;': 'alias of globalThis,fetch',
    'const { fetch } = window;': 'alias of window,fetch', 'const g = globalThis;': 'alias of globalThis', 'Reflect.get(self, a)': 'alias of self', 'window.self.fetch(a)': 'fetch', 'new WebSocket(a)': 'WebSocket', 'navigator.sendBeacon(a)': 'sendBeacon',
    "navigator['sendBeacon'](a)": 'sendBeacon', "process.getBuiltinModule('x')": 'getBuiltinModule', "process['binding']('x')": 'binding', "eval('x')": 'eval',
    "import { spawn } from 'node:child_process';": 'child_process', "import axios from 'axios';": 'package axios', "import { a } from 'vault/second-copy';": '', "typeof import('node:fs')": '',
    'new Image().src = a;': '.src =,Image', 'picture.src = a;': '.src =',
    "const a = '/*'; fetch(b); const c = '*/';": 'fetch', "const a = /['\"]/u; fetch(b); // '": 'fetch', 'x = 1; // node:https fetch(': '', "/* import 'node:net' */ const a = 'a network';": '',
    "link('https://example.com')": '', 'session.fetchAccount()': '', "task === 'fetch'": '', "['tls', 'net']": '', 'const a = { fetch: 1 };': '', 'typeof window': '', 'const window = text.slice(1); use(window, window[0]);': '', 'session.fetch()': '',
  };
  for (const [text, expected] of Object.entries(uses)) {
    const { found } = readSource(text);
    if (found.join() !== expected) throw new Error(`self-test failed for: ${text} -> ${found}`);
  }
  for (const [name, expected] of [['./session.ts', true], ['node:crypto', true], ['../dist/run.js', true], ['vault/codec', false], ['../../index/dist/index.js', false], ['importers', false]]) {
    if (isOwnFile(name) !== expected) throw new Error(`self-test failed for: ${name}`);
  }
  for (const [html, expected] of [['<img src="/icon.svg">', false], ['<img src="//example.com/x">', true], ['<script>fetch(1)</script>', true], ['<script src="/app.js"></script>', false], ['<link rel="stylesheet" href="https://example.com/x">', true]]) {
    if (remoteInPage(html) !== expected) throw new Error(`self-test failed for: ${html}`);
  }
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
  if (file.endsWith('.html')) {
    if (remoteInPage(source)) problems.push(`${file}: loads something from another computer, or has a script inside`);
    continue;
  }
  const { found, loads } = readSource(source, path);
  for (const name of found) {
    if (!unused.get(file)?.delete(name)) problems.push(`${file}: "${name}" is allowed only in a file that this check lists for it`);
  }
  const isConnect = file.startsWith('packages/connect/');
  for (const name of loads) {
    if (isConnect && !isOwnFile(name) && !file.endsWith('.d.ts')) problems.push(`${file}: may not import "${name}"`);
    if (!isConnect && /^foundry-connect|(?:^|\/)connect\//u.test(name)) problems.push(`${file}: may not load packages/connect; it runs as a process of its own`);
  }
}
for (const [file, names] of unused) for (const name of names) problems.push(`${file}: no longer uses "${name}"; take it out of the list in this check`);
const manifest = JSON.parse(readFileSync(join(REPO_ROOT, 'packages/connect/package.json'), 'utf8'));
for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) if (manifest[field] !== undefined) problems.push(`packages/connect/package.json: no ${field}`);

for (const problem of problems) console.error(problem);
if (problems.length > 0) process.exit(1);
console.log(`Network wall check passed (${files.length} source files; self-test passed).`);
