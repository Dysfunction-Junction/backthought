// TEST ONLY helpers. Every name, address and token is made up.
import { spawn } from 'node:child_process';
import { mkdtempDisposableSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openZipFile } from '../../importers/dist/index.js';
import { shortHash } from '../dist/values.js';
import { FakeGoogle } from './fake-google.mjs';

export const UNDER_TEST = fileURLToPath(new URL('./connect-under-test.mjs', import.meta.url));
export const SHIPPED = fileURLToPath(new URL('../bin/connect.mjs', import.meta.url));

export async function fakeGoogle(t) {
  const google = await new FakeGoogle().start();
  t.after(() => google.stop());
  return google;
}

export function scratch(t) {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'bt-connect-'));
  t.after(() => dir.remove());
  return dir.path;
}

/** An environment without the variables that the command refuses, and that the command line refuses. */
export const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:NODE_|BACKTHOUGHT_|FOUNDRY_|VAULT_)/iu.test(name)));

/**
 * Run the command as a process of its own. `onAnswer` gets each line of the private pipe. Gives back everything that
 * came out of it.
 */
export function command(args, input, { google, env = {}, script = google ? UNDER_TEST : SHIPPED, nodeArgs = [], onAnswer, pipe = 'pipe' } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...nodeArgs, script, ...args], {
      stdio: ['pipe', 'pipe', 'pipe', pipe], windowsHide: true, env: { ...cleanEnv(), ...(google ? { CONNECT_TEST_PORT: String(google.port) } : {}), ...env },
    });
    const out = { stdout: '', stderr: '', pipe: '', answers: [] };
    child.stdout.on('data', chunk => { out.stdout += chunk; });
    child.stderr.on('data', chunk => { out.stderr += chunk; });
    let rest = '';
    child.stdio[3]?.on('data', chunk => {
      out.pipe += chunk;
      const lines = (rest + chunk).split('\n');
      rest = lines.pop();
      for (const line of lines) {
        const answer = JSON.parse(line);
        out.answers.push(answer);
        onAnswer?.(answer);
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
    child.on('error', reject);
    child.on('close', code => resolve({ ...out, code, done: out.answers.find(answer => answer.type === 'done'), error: out.answers.find(answer => answer.type === 'error') }));
  });
}

/** An account of the fake Google, as the page would keep it: its token, its positions and its folder. */
export function account(t, google) {
  const folder = scratch(t);
  const kept = { refreshToken: 'plumword-refresh-0', positions: {} };
  const id = shortHash('account', google.user.sub);
  const fetchOnce = async (options = {}) => {
    const result = await command(['fetch'], { client: google.client, account: id, refreshToken: kept.refreshToken, folder, positions: kept.positions, ...(kept.knownMail ? { knownMail: kept.knownMail } : {}) }, { google, ...options });
    for (const answer of result.answers) if (answer.type === 'token') kept.refreshToken = answer.refreshToken;
    return result;
  };
  const save = ({ done }) => {
    kept.positions = Object.fromEntries(Object.entries(done.sources).map(([name, source]) => [name, source.position]));
  };
  /** Run until nothing is left, and give back every file name. */
  const fetchAll = async () => {
    const files = [];
    for (let round = 0; round < 50; round++) {
      const result = await fetchOnce();
      if (result.code !== 0) throw new Error(result.stderr);
      if (result.done.file) files.push(result.done.file);
      save(result);
      if (!Object.values(result.done.sources).some(source => source.more)) return files;
    }
    throw new Error('the account never ends');
  };
  return { id, folder, kept, fetchOnce, fetchAll, save, files: () => readdirSync(folder) };
}

/** The files of a zip, read with the reader of the import. */
export async function unzip(path) {
  const archive = await openZipFile(path);
  const files = {};
  try {
    for (const entry of archive.entries) {
      const chunks = [];
      for await (const chunk of entry.open()) chunks.push(chunk);
      files[entry.path] = Buffer.concat(chunks);
    }
  } finally {
    await archive.close();
  }
  return files;
}
export const lines = buffer => buffer.toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line));
