// The app page's connection to BackThought (D-28 part B): requests, unlock, lock and the idle limit. No screen code.
// Whenever the vault locks, `generation` grows, and every answer that belongs to an earlier generation is dropped.

const ACTIVE_MS = 60000; // at most one sign of use per minute (A-71)
const IMPORT_STATUS_MS = 3000; // while the lock screen shows a running import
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
 * `onLock(reason)`: 'now' (the person locked it here), 'idle' (the idle limit), 'tab' (another tab) or 'closed'.
 * `onStop()`: BackThought does not answer any more. `onStatus(status)`: each status answer.
 */
export function createSession({ onLock, onStop, onStatus }) {
  let pageId = newPageId();
  let generation = 0;
  let unlocked = false;
  let unlocking = false;
  let stopped = false;
  let idleMs = 0;
  let idleTimer;
  let lastActive = -Infinity;
  let importTimer;
  // Tells the other tabs of this BackThought at once that the vault is locked. It carries no data.
  const tabs = new BroadcastChannel('backthought');
  tabs.addEventListener('message', event => {
    if (event.data !== 'locked' || stopped) return;
    if (unlocked || unlocking) locked('tab');
    else {
      generation++; // answers on their way are from before the lock
      void status();
    }
  });

  const post = (path, payload) => fetch(path, {
    method: 'POST', credentials: 'same-origin', cache: 'no-store',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...payload, pageId }),
  });

  function locked(reason) {
    generation++;
    unlocked = unlocking = false;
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
        locked(unlocked ? 'idle' : 'tab');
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
    if (unlocked && !result.unlocked) locked('idle');
    if (idleMs !== result.idleMs) {
      idleMs = result.idleMs;
      if (unlocked) watchIdle();
    }
    onStatus(result);
    clearTimeout(importTimer);
    if (!unlocked && result.importing) importTimer = setTimeout(() => { void status(); }, IMPORT_STATUS_MS);
  }

  /** A step of the person: the server restarts its idle limit, so look again when that limit ends. */
  function call(path, payload) {
    watchIdle();
    return answer(post(path, payload));
  }

  const read = (path, request, auto) => (auto ? answer(post(path, { ...request, auto })) : call(path, request));

  function watchIdle() {
    clearTimeout(idleTimer);
    if (idleMs > 0) idleTimer = setTimeout(() => { void status(); }, idleMs + 500);
  }

  /** Reading a long item is use too. Only the person's own input counts, never a timer or a script. */
  function active(event) {
    if (!unlocked || !event.isTrusted || performance.now() - lastActive < ACTIVE_MS) return;
    lastActive = performance.now();
    void call('/api/active');
  }
  for (const type of ['wheel', 'touchmove', 'pointerdown', 'keydown']) window.addEventListener(type, active, { passive: true, capture: true });

  async function enter(path, payload) {
    unlocking = true;
    const result = await call(path, payload);
    if (result.ignore) return result; // a lock came first, and `locked` has cleaned up
    unlocking = false;
    if (result.ok) {
      generation++; // a status answer that left before this still says "locked"
      unlocked = true;
      void status();
    }
    return result;
  }

  function lock() {
    locked('now');
    tabs.postMessage('locked');
    post('/api/lock').then(response => { if (!response.ok) stop(); }, stop);
  }

  setInterval(() => { void status(); }, STATUS_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void status(); });
  window.addEventListener('pagehide', () => {
    if (stopped) return;
    locked('closed');
    tabs.postMessage('locked'); // the close beacon wipes the passphrase for every tab (A-60)
    navigator.sendBeacon('/api/close', pageId);
  });
  window.addEventListener('pageshow', event => {
    if (!event.persisted || stopped) return;
    pageId = newPageId();
    void status();
  });

  return {
    unlock: passphrase => enter('/api/unlock', { passphrase }),
    /** Only right after "Open BackThought" in the setup: in without the passphrase (A-79). */
    arrive: () => enter('/api/arrive', {}),
    lock,
    status,
    isUnlocked: () => unlocked,
    /** `auto`: asked again by the page after an automatic import. That is no sign of use (A-81). */
    search: (request, auto) => read('/api/search', request, auto),
    timeline: (request, auto) => read('/api/timeline', request, auto),
    show: itemId => call('/api/show', { itemId }),
    startImport: request => call('/api/import', request),
    /** What the lock screen needs to change the vault: its folder, and whether BackThought was started for one folder only. */
    vaultFolder: () => answer(post('/api/state')),
    /** Open another vault, or start one (A-74). Every other tab locks, because the vault it showed is not the one in use. */
    useVault: request => answer(post('/api/vault/use', request)).then(result => {
      if (result.ok) {
        generation++; // answers on their way are about the earlier vault
        tabs.postMessage('locked');
      }
      return result;
    }),
    /** Works without the passphrase. */
    stopImport: jobId => answer(post('/api/import/cancel', { jobId })).then(status),
    cancelImport: jobId => call('/api/import/cancel', { jobId }),
    /** The drop folder (A-81): its state for a timer, and the two steps of the person. */
    drop: () => answer(post('/api/drop')),
    setDrop: (on, confirm) => call('/api/drop/set', { on, confirm }),
    lookNow: () => call('/api/drop/look'),
    importStatus: () => answer(fetch('/api/import/status', { credentials: 'same-origin', cache: 'no-store' })),
  };
}
