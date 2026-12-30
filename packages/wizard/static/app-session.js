// The app page's connection to BackThought (D-28 part B): requests, unlock, lock and the idle limit. No screen code.
// Whenever the vault locks, `generation` grows, and every answer that belongs to an earlier generation is dropped.

const STATUS_MS = 30000; // = DEFAULT_HEARTBEAT_INTERVAL_MS in server.ts (a page is live for twice this)

/** The answer that a caller must ignore: the vault was locked, or a newer request took its place. */
export const IGNORE = Object.freeze({ ok: false, ignore: true });

const newPageId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');

/** A CLI error line as a sentence: without the program name and the code. */
export function plainError(text, fallback) {
  const line = String(text ?? '').replace(/^backthought:\s*/u, '').replace(/\s*\[[A-Z0-9_]+\]\s*$/u, '').trim();
  if (!line) return fallback;
  return line[0].toUpperCase() + line.slice(1) + (/[.!?]$/u.test(line) ? '' : '.');
}

/**
 * `onLock(reason)`: 'now' (the person locked it), 'idle' (the idle limit or another tab) or 'closed'.
 * `onStop()`: BackThought does not answer any more. `onStatus(status)`: each status answer.
 */
export function createSession({ onLock, onStop, onStatus }) {
  let pageId = newPageId();
  let generation = 0;
  let unlocked = false;
  let stopped = false;
  let idleMs = 0;
  let idleTimer;

  const post = (path, payload) => fetch(path, {
    method: 'POST', credentials: 'same-origin', cache: 'no-store',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...payload, pageId }),
  });

  function locked(reason) {
    generation++;
    unlocked = false;
    clearTimeout(idleTimer);
    onLock(reason);
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    locked('stopped');
    onStop();
  }

  async function answer(request) {
    const from = generation;
    try {
      const response = await request;
      const body = await response.json();
      if (from !== generation) return IGNORE;
      if (response.status === 401 && body.code !== 'wrong_passphrase') {
        locked('idle');
        return IGNORE;
      }
      return body.code === 'replaced' ? IGNORE : body;
    } catch {
      // No connection, or an answer that is not JSON: this page's session is over.
      if (from === generation) stop();
      return IGNORE;
    }
  }

  async function status() {
    if (stopped) return;
    const result = await answer(post('/api/status'));
    if (!result.ok) return;
    idleMs = result.idleMs;
    if (unlocked && !result.unlocked) locked('idle');
    onStatus(result);
  }

  /** A step of the person: the server restarts its idle limit, so look again when that limit ends. */
  function call(path, payload) {
    clearTimeout(idleTimer);
    if (idleMs > 0) idleTimer = setTimeout(() => { void status(); }, idleMs + 500);
    return answer(post(path, payload));
  }

  async function unlock(passphrase) {
    const result = await call('/api/unlock', { passphrase });
    if (result.ok) unlocked = true;
    return result;
  }

  function lock() {
    locked('now');
    post('/api/lock').then(response => { if (!response.ok) stop(); }, stop);
  }

  setInterval(() => { void status(); }, STATUS_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void status(); });
  window.addEventListener('pagehide', () => {
    if (stopped) return;
    locked('closed');
    navigator.sendBeacon('/api/close', pageId);
  });
  window.addEventListener('pageshow', event => {
    if (!event.persisted || stopped) return;
    pageId = newPageId();
    void status();
  });

  return {
    unlock,
    lock,
    status,
    isUnlocked: () => unlocked,
    search: request => call('/api/search', request),
    timeline: request => call('/api/timeline', request),
    show: itemId => call('/api/show', { itemId }),
    startImport: request => call('/api/import', request),
    cancelImport: jobId => call('/api/import/cancel', { jobId }),
    importStatus: () => answer(fetch('/api/import/status', { credentials: 'same-origin', cache: 'no-store' })),
  };
}
