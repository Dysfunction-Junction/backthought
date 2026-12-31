// TEST ONLY: the real command line, but `import` waits first while the file named by TEST_IMPORT_HOLD exists. So a test
// can lock, close or stop while an import runs, without guessing at times. A leaked process ends by itself.
import { existsSync } from 'node:fs';
import process from 'node:process';

const hold = process.env.TEST_IMPORT_HOLD;
if (process.argv[2] === 'import' && hold) {
  const view = new Int32Array(new SharedArrayBuffer(4));
  for (const end = Date.now() + 120_000; existsSync(hold) && Date.now() < end;) Atomics.wait(view, 0, 0, 50);
}
await import('../../../cli/dist/main.js');
