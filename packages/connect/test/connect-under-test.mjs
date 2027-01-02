// TEST ONLY: the real command with the fake Google instead of the real one. The shipped program has no such way in.
import { run } from '../dist/run.js';

const { CONNECT_TEST_PORT, CONNECT_TEST_TIME_MS, CONNECT_TEST_SIGN_IN_MS, CONNECT_TEST_IDLE_MS } = process.env;
process.exitCode = await run({
  testServer: {
    port: Number(CONNECT_TEST_PORT), wait: ms => new Promise(resolve => { setTimeout(resolve, Math.min(ms, 5)); }),
    ...(CONNECT_TEST_TIME_MS ? { timeMs: Number(CONNECT_TEST_TIME_MS) } : {}), ...(CONNECT_TEST_IDLE_MS ? { idleMs: Number(CONNECT_TEST_IDLE_MS) } : {}), ...(CONNECT_TEST_SIGN_IN_MS ? { signInMs: Number(CONNECT_TEST_SIGN_IN_MS) } : {}),
  },
});
