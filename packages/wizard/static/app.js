// The app page (D-28 part B), arranged as the owner chose it: menu and sources, list, reader, side by side.
// The parts are in app-parts.js, the connection in app-session.js. Nothing of the vault goes into the address, the
// title, the browser's history or its storage.
import {
  createBusy, createDateRange, createDay, createEntry, createMessage, createOrder, createReader, createSearchBox,
  createSourceFilter, dayProblem, dayRange, groupByDay,
} from './app-parts.js';
import { createSession, plainError } from './app-session.js';

const IMPORT_POLL_MS = 1000;
const DROP_POLL_MS = 3000;
const $ = id => document.getElementById(id);
const narrow = window.matchMedia('(max-width: 820px)');

let view = 'search';
/** The last search: its words, its hits (best first) and whether there are more. Null before the first one. */
let found = null;
let searchRun = 0;
let timeline = newTimeline();
let openId = null;
/** The open item as the list had it, and whether its text is still on its way. */
let openListed = null;
let opening = false;
let openRun = 0;
/** The way back from the reader on a narrow screen has started: a second press must not go further back. */
let leaving = false;
let listScroll = 0;
let importJob = null;
let importTimer;
let importWarnings = '';
/** One request for the import status at a time: the running one, and whether to ask again after it. */
let polling = null;
let pollAgain = false;
let pollRun = 0;
let starting = false;
/** The drop folder (A-81) as the last answer had it, and the number of the last question. */
let drop = null;
let dropRun = 0;
let dropTimer;
/** What an automatic import refused, to ask again when it ends; and whether the timeline misses what it added. */
let searchWaits = false;
let timelineWaits = null;
let timelineOld = false;
/** The source table (A-73), as the server gives it. */
let importSources = [];
/** Views whose list a new search or filter changed: the open item closes if the list does not hold it. */
const changed = new Set();

const session = createSession({ onLock: showGate, onStop: showStopped, onStatus: showStatus });
const reader = createReader($('reader'), { onBack: leaveReader });
const box = createSearchBox({ onSearch: () => { void search(); } });
const dates = createDateRange({ onChange: searchAgain });
const order = createOrder(searchAgain);
const sources = createSourceFilter(newLists);

/** Another filter: both lists start again. */
function newLists() {
  timeline = newTimeline();
  changed.add('timeline');
  if (view === 'timeline') void loadTimeline();
  searchAgain();
}

/** A-76: on after every unlock. It is about what other people can see on the screen, and protects nothing. */
const hidesSensitive = () => $('hide-sensitive').getAttribute('aria-checked') === 'true';
const hideSensitive = on => $('hide-sensitive').setAttribute('aria-checked', String(on));

function newTimeline() {
  return { items: [], next: null, loaded: false, ready: false, undated: [], undatedNext: null, undatedLoaded: false, loading: null };
}

// ---------------------------------------------------------------------------------------------------------------------
// Locked and unlocked
// ---------------------------------------------------------------------------------------------------------------------

/** Remove everything that came from the vault, and everything the person typed. */
function clearContent() {
  searchRun++;
  found = null;
  forgetOpen();
  leaving = false;
  listScroll = 0;
  timeline = newTimeline();
  for (const id of ['search-status', 'search-results', 'timeline-status', 'timeline-days', 'undated-items', 'reader', 'import-profile',
    'import-state', 'import-note', 'import-summary', 'drop-path', 'drop-state', 'drop-files', 'drop-error']) $(id).replaceChildren();
  for (const id of ['undated', 'timeline-more', 'import-result', 'search-hidden', 'timeline-hidden', 'drop-on', 'drop-cloud', 'drop-look', 'drop-stop'])
    $(id).hidden = true;
  $('shell').classList.remove('reading');
  $('import-form').reset();
  showSource();
  box.clear();
  dates.clear();
  sources.set('');
  hideSensitive(true);
  order.set('match');
  stopPolling();
  starting = false;
  importWarnings = '';
  dropRun++;
  clearTimeout(dropTimer);
  drop = timelineWaits = null;
  searchWaits = timelineOld = false;
  $('drop-cloud-ok').checked = false;
  $('drop-switch').disabled = true;
  changed.clear();
}

const GATE_TEXT = {
  now: 'Enter your passphrase to open it again.',
  idle: 'It locked itself because it was not used for a while. Enter your passphrase to go on.',
  tab: 'It was locked, or closed, in another tab. Enter your passphrase to go on.',
};

function showGate(reason) {
  clearContent();
  $('shell').hidden = true;
  $('gate').hidden = false;
  $('gate-error').textContent = '';
  $('gate-text').textContent = GATE_TEXT[reason] ?? 'Enter your passphrase to open it.';
  $('gate-import').hidden = true;
  $('passphrase').value = '';
  closeOther();
  $('unlock').disabled = false;
  $('unlock').textContent = 'Unlock';
  $('passphrase').focus();
  if (reason !== 'stopped' && reason !== 'closed') void session.status();
}

function showStopped() {
  $('gate-title').textContent = 'BackThought has stopped';
  $('gate-text').textContent = 'You can close this tab. To go on, open BackThought again.';
  $('unlock-form').hidden = $('other-vault').hidden = true;
  $('gate-import').hidden = true;
}

/** The lock screen says that an import goes on after the lock (A-71), and nothing about what it imports. */
function showStatus(status) {
  if ($('gate').hidden) return;
  const box = $('gate-import');
  if (!status.importing && box.hidden) return;
  box.hidden = false;
  importJob = status.importJob;
  $('gate-import-stop').hidden = !importJob;
  const text = !status.importing ? 'The import has ended. You can unlock now.'
    : importJob ? 'An import is still running. It stops by itself when it is done, and you can unlock then.' : 'The import is ending. You can unlock in a moment.';
  if ($('gate-import-text').textContent !== text) $('gate-import-text').textContent = text;
}

async function unlock(event) {
  event.preventDefault();
  const input = $('passphrase');
  const button = $('unlock');
  const passphrase = input.value;
  input.value = '';
  button.disabled = true;
  button.textContent = 'Unlocking...';
  $('gate-error').textContent = '';
  const result = await session.unlock(passphrase);
  if (result.ignore) return;
  button.disabled = false;
  button.textContent = 'Unlock';
  if (!result.ok) {
    $('gate-error').textContent = result.code === 'busy' || result.code === 'vault_busy'
      ? 'BackThought is still working, for example on an import. Wait for it to finish, then try again.'
      : plainError(result.error, 'BackThought could not open your vault.');
    input.focus();
    return;
  }
  openShell(result);
}

/** From the setup (A-79). Without a handover the lock screen stays as it is. */
async function arrive() {
  const button = $('unlock');
  const text = $('gate-text').textContent;
  button.disabled = true;
  // `showGate` enables the button: after a lock its own text stays.
  const slow = setTimeout(() => { if (button.disabled) $('gate-text').textContent = 'Opening your vault...'; }, 300);
  const result = await session.arrive();
  clearTimeout(slow);
  if (result.ignore) return; // a lock came first, and the lock screen is up to date
  button.disabled = false;
  $('gate-text').textContent = text;
  if (!result.ok) return;
  $('passphrase').value = '';
  openShell(result);
}

function openShell(result) {
  const names = { me: 'Mine', partner: "My partner's", child: "My child's", other: "Another person's" };
  const people = ['me', ...(result.profiles ?? []).filter(p => p.profile !== 'me' && p.consentRecorded).map(p => p.profile)];
  $('import-profile').replaceChildren(...people.map(name => new Option(names[name] ?? name, name)));
  importSources = result.state?.importSources ?? [];
  $('import-source').replaceChildren($('import-source').options[0], ...importSources.map(source => new Option(source.label, source.id)));
  showSource();
  $('gate').hidden = true;
  $('shell').hidden = false;
  reader.empty();
  renderResults();
  show('search');
  box.focus();
  void askDrop();
}

/** Grows with each start, change and close of the panel: an answer from before is about another vault. */
let otherRun = 0;
const otherButtons = () => ['other-open', 'other-new', 'unlock'].map($);

/** Forget what was typed for another vault. */
function closeOther() {
  otherRun++;
  for (const button of otherButtons()) button.disabled = false;
  $('other-vault').open = false;
  $('other-form').reset();
  $('other-cloud').hidden = true;
  for (const id of ['other-current', 'other-error']) $(id).textContent = '';
}

async function openOther() {
  if (!$('other-vault').open) return;
  const run = ++otherRun;
  const state = await session.vaultFolder();
  if (!state.ok || run !== otherRun) return;
  for (const id of ['other-path', 'other-open', 'other-new']) $(id).disabled = state.explicitOverride;
  $('other-current').textContent = state.explicitOverride
    ? 'BackThought was started for one folder only. To use another vault, close it and open it the usual way.'
    : `Your vault now: ${state.home}. It stays as it is, and you can come back to it here.`;
}

async function useOther(event) {
  event.preventDefault();
  const mode = event.submitter?.value === 'new' ? 'new' : 'open';
  otherRun++;
  const buttons = otherButtons();
  for (const button of buttons) button.disabled = true;
  $('other-error').textContent = '';
  const result = await session.useVault({ mode, path: $('other-path').value, acknowledgeCloudSync: $('other-cloud-ok').checked });
  if (result.ignore) {
    closeOther(); // another tab changed the vault meanwhile
    return;
  }
  for (const button of buttons) button.disabled = false;
  if (!result.ok) {
    if (result.needsCloudAck) $('other-cloud').hidden = false;
    $('other-error').textContent = result.error;
    return;
  }
  if (result.setup) {
    location.assign('/setup'); // a new vault, or one whose recovery key was never confirmed
    return;
  }
  closeOther();
  $('gate-error').textContent = '';
  $('gate-text').textContent = `Enter the passphrase of the vault in ${result.home}.`;
  $('passphrase').value = '';
  $('passphrase').focus();
}

// ---------------------------------------------------------------------------------------------------------------------
// Moving around
// ---------------------------------------------------------------------------------------------------------------------

function show(next) {
  view = next;
  for (const button of document.querySelectorAll('[data-go]')) {
    if (button.dataset.go === next) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  $('search-view').hidden = next !== 'search';
  $('timeline-view').hidden = next !== 'timeline';
  $('reader').hidden = next === 'import';
  $('import-view').hidden = next !== 'import';
  $('sources').hidden = $('hide-sensitive').hidden = next === 'import';
  $('shell').classList.remove('reading');
  if (next === 'timeline' && timelineOld) timeline = newTimeline();
  if (next === 'timeline' && !timeline.loaded) void loadTimeline();
  if (next === 'import') void pollImport();
  closeReaderIfGone();
}

/** After a new search or filter: an item that the list does not hold any more must not stay open beside it. */
function closeReaderIfGone() {
  const holds = view === 'search' ? found?.items || !found ? listHolds(found?.items ?? []) : null
    : view === 'timeline' && timeline.ready ? timelineHolds() : null;
  if (holds === null || !changed.delete(view) || openId === null || holds) return;
  closeReader();
}

function closeReader() {
  forgetOpen();
  markOpen();
  reader.empty();
  if ($('shell').classList.contains('reading')) {
    listScroll = 0; // another list
    leaveReader();
  }
}

const listHolds = items => items.some(item => item.itemId === openId);
/** The items without a date are behind a button, so an open one counts when the source filter includes it. */
const timelineHolds = () => listHolds(timeline.items) || listHolds(timeline.undated)
  || (openListed?.date === null && (!sources.value() || openListed.source === sources.value()));

/** No item is open, and the answer for one that is on its way does not count. */
function forgetOpen() {
  openRun++;
  openId = openListed = null;
  opening = false;
}

const openEntry = () => [...document.querySelectorAll('.list:not([hidden]) .entry')].find(entry => entry.dataset.item === openId);

function markOpen() {
  for (const entry of document.querySelectorAll('.entry')) {
    if (entry.dataset.item === openId) entry.setAttribute('aria-current', 'true');
    else entry.removeAttribute('aria-current');
  }
}

/** Open one item. The list stays as it is; when the person picks another item meanwhile, only the last one shows. */
async function openItem(item) {
  const run = ++openRun;
  openId = item.itemId;
  openListed = item;
  opening = true;
  markOpen();
  reader.busy();
  const pressed = document.activeElement;
  if (narrow.matches && !$('shell').classList.contains('reading')) {
    listScroll = window.scrollY;
    $('shell').classList.add('reading');
    window.scrollTo(0, 0);
    // The browser's own Back button leads back to the list. The entry says nothing about the item.
    history.pushState({ reading: true }, '');
  }
  const from = document.activeElement;
  const result = await session.show(item.itemId);
  if (run !== openRun || result.ignore) return;
  opening = false;
  if (!result.ok) {
    reader.error(result.error);
    return;
  }
  const heading = reader.show(result.item);
  // Go to the item, unless the person moved on to something else while it opened.
  const now = document.activeElement;
  if (now === from || now === pressed || now === document.body) heading.focus({ preventScroll: true });
}

function leaveReader() {
  if (!$('shell').classList.contains('reading')) backToEntry();
  else if (!leaving) {
    leaving = true;
    history.back(); // `popstate` shows the list
  }
}

function showList() {
  leaving = false;
  if (!$('shell').classList.contains('reading')) return;
  $('shell').classList.remove('reading');
  window.scrollTo(0, listScroll);
  backToEntry();
}

/** To the entry in the list. An item that is still loading is given up: its late answer must not take the focus. */
function backToEntry() {
  openEntry()?.focus({ preventScroll: true });
  if (!opening) return;
  forgetOpen();
  markOpen();
  reader.empty();
}

// ---------------------------------------------------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------------------------------------------------

const only = () => ({ ...(sources.value() ? { source: sources.value() } : {}), ...(hidesSensitive() ? {} : { sensitive: true }) });

/** The same words with another source or other dates. */
function searchAgain() {
  if (found) void search(found.query);
}

async function search(query = box.words(), auto = false) {
  const run = ++searchRun;
  searchWaits = false;
  changed.add('search');
  $('search-hidden').hidden = true;
  if (!query) {
    found = null;
    renderResults();
    closeReaderIfGone();
    return;
  }
  const problem = dayProblem(dates.value());
  found = { query, items: null, more: false };
  if (problem) {
    $('search-status').textContent = '';
    $('search-results').replaceChildren(createMessage('Check the dates', problem));
    return;
  }
  $('search-status').textContent = '';
  $('search-results').replaceChildren(createBusy('Searching...'));
  const result = await session.search({ query, newest: order.value() === 'date', ...only(), ...dayRange(dates.value()) }, auto);
  if (run !== searchRun || result.ignore) return;
  if (!result.ok) {
    searchWaits = result.dropFolder === true;
    $('search-results').replaceChildren(createMessage(result.code === 'importing' ? 'Import running' : 'The search did not work', result.error));
    return;
  }
  found = { query, items: result.items, more: result.more };
  $('search-hidden').hidden = !result.hidden;
  renderResults();
  closeReaderIfGone();
}

const entryOptions = extra => ({ onOpen: item => { void openItem(item); }, ...extra });

function renderResults() {
  const host = $('search-results');
  const status = $('search-status');
  if (!found) {
    status.textContent = '';
    host.replaceChildren(createMessage('Find anything you imported', 'Type a word or two and press Enter. The start of a word is enough.'));
    return;
  }
  const { query, items, more } = found;
  if (items === null) return; // still searching, or the search failed: that message stays
  status.textContent = '';
  if (items.length === 0) {
    const limited = sources.value() || Object.keys(dates.value()).length > 0;
    host.replaceChildren(createMessage('Nothing found',
      limited ? 'Try fewer words, choose Everything, or choose Any date.' : 'Try fewer words, or another word.'));
    return;
  }
  const newest = order.value() === 'date';
  status.textContent = more ? `The ${items.length} ${newest ? 'newest' : 'best'} matches. Add a word to find others.`
    : `${items.length} ${items.length === 1 ? 'item' : 'items'} found`;
  const list = document.createElement('ul');
  list.className = 'entries';
  list.append(...items.map(item => createEntry(item, entryOptions({ query, when: 'day' }))));
  host.replaceChildren(list);
  markOpen();
}

// ---------------------------------------------------------------------------------------------------------------------
// Timeline
// ---------------------------------------------------------------------------------------------------------------------

/** Load the first or the next page: of the days, or (`undated`) of the items without a date. One at a time. */
async function loadTimeline(undated = false, auto = false) {
  const state = timeline;
  if (state.loading) return;
  timelineWaits = null;
  const first = !state.loaded;
  const before = undated ? state.undatedNext : state.next;
  state.loading = undated ? 'undated' : 'days';
  state.loaded = true;
  $('timeline-status').textContent = '';
  if (first) {
    $('undated').hidden = $('timeline-more').hidden = $('timeline-hidden').hidden = true;
    $('undated-items').replaceChildren();
    $('timeline-days').replaceChildren(createBusy('Loading...'));
  }
  if (first) timelineOld = false;
  renderTimelineButtons();
  const result = await session.timeline({ ...only(), ...(before ? { before } : {}), ...(undated ? { undated: true } : {}) }, auto);
  if (state !== timeline) return; // another filter, or locked: the view and its buttons belong to a newer list
  state.loading = null;
  renderTimelineButtons();
  if (!result.ok) {
    if (result.dropFolder) timelineWaits = { state, undated };
    const text = result.ignore ? 'Choose Timeline to try again.' : result.error;
    if (first) {
      state.loaded = false; // the next visit loads again
      $('timeline-days').replaceChildren(createMessage(result.code === 'importing' ? 'Import running' : 'The timeline did not load', text));
    } else if (!result.ignore) $('timeline-status').textContent = text;
    return;
  }
  $('timeline-hidden').hidden = !result.hidden;
  if (undated) {
    state.undatedLoaded = true;
    state.undatedNext = result.next;
    state.undated.push(...result.items);
  } else {
    state.next = result.next;
    state.items.push(...result.items);
    state.ready = true;
  }
  const focused = document.activeElement?.dataset.item;
  renderTimeline();
  closeReaderIfGone();
  // The pressed button moved down or went away: go on at the first new item. What came by itself leaves the focus where it was.
  const target = auto ? focused : result.items[0]?.itemId;
  if (!first) [...document.querySelectorAll('#timeline-view .entry')].find(entry => entry.dataset.item === target)?.focus({ preventScroll: auto });
}

/** Both buttons follow the current list, never an older answer. */
function renderTimelineButtons() {
  const { loading, undatedLoaded } = timeline;
  for (const [id, kind, text] of [['timeline-more', 'days', 'Load more'],
    ['undated-more', 'undated', undatedLoaded ? 'Load more without a date' : 'Show items without a date']]) {
    $(id).disabled = loading !== null;
    $(id).textContent = loading === kind ? 'Loading...' : text;
  }
}

/** All loaded items are grouped again each time, so a day that spans two pages stays one group. */
function renderTimeline() {
  const { items, next, undated, undatedNext, undatedLoaded } = timeline;
  $('timeline-days').replaceChildren(...(items.length > 0
    ? groupByDay(items).map(([day, group]) => createDay(day, group, entryOptions({})))
    : [createMessage('Nothing with a date here', sources.value() ? 'Choose Everything to see all sources.' : 'Import an export to fill your timeline.')]));
  $('timeline-more').hidden = next === null;
  $('undated').hidden = false;
  $('undated-items').replaceChildren(...undated.map(item => createEntry(item, entryOptions({ when: 'day' }))));
  $('undated-none').hidden = !(undatedLoaded && undated.length === 0);
  $('undated-more').hidden = undatedLoaded && undatedNext === null;
  renderTimelineButtons();
  markOpen();
}

// ---------------------------------------------------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------------------------------------------------

function elapsed(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

function importMessage(title, note = '') {
  $('import-result').hidden = false;
  if ($('import-state').textContent !== title) $('import-state').textContent = title;
  $('import-note').hidden = !note;
  $('import-note').textContent = note;
}

/** The steps and the files of the chosen source. */
function showSource() {
  const source = importSources.find(each => each.id === $('import-source').value);
  $('import-choose').hidden = source !== undefined;
  $('import-steps').replaceChildren(...(source?.steps ?? []).map(step => Object.assign(document.createElement('li'), { textContent: step })));
  $('import-files').hidden = source === undefined;
  $('import-files').textContent = source ? `BackThought reads: ${source.files}.` : '';
}

async function startImport(event) {
  event.preventDefault();
  stopPolling(); // an answer about an older import must not replace this one
  starting = true;
  $('import-start').disabled = true;
  $('import-summary').hidden = $('import-see').hidden = true;
  importMessage('Starting...');
  const result = await session.startImport({ source: $('import-source').value, path: $('import-path').value, profile: $('import-profile').value });
  if (result.ignore) return;
  starting = false;
  if (!result.ok) {
    $('import-start').disabled = false;
    importMessage('The import did not start', plainError(result.error, 'Check the path and try again.'));
    return;
  }
  timeline = newTimeline();
  importWarnings = (result.warnings ?? []).join(' ');
  await pollImport();
}

const IMPORT_STATE = {
  running: 'Importing...', cancelling: 'Stopping the import...', finalizing: 'Almost done...',
  succeeded: 'Import finished', cancelled: 'Import cancelled', failed: 'The import did not finish',
};

function stopPolling() {
  clearInterval(importTimer);
  importTimer = undefined;
  importJob = null;
  polling = null;
  pollAgain = false;
  pollRun++;
}

/** Ask for the state of the import. A call during a request asks once more after it, so answers never overtake. */
function pollImport() {
  if (starting) return undefined;
  if (polling) {
    pollAgain = true;
    return polling;
  }
  const run = pollRun;
  const ask = async () => {
    do {
      pollAgain = false;
      const result = await session.importStatus();
      if (run !== pollRun) return;
      // An import from the drop folder has its own card.
      if (result.ok) showImport(result.job?.dropFolder ? result.earlierJob ?? null : result.job);
      else keepAsking(); // no answer this time, also not to the first question: the import may well be running
    } while (pollAgain && run === pollRun);
    if (run === pollRun) polling = null;
  };
  polling = ask();
  return polling;
}

function keepAsking() {
  importTimer ??= setInterval(() => { if (!polling) void pollImport(); }, IMPORT_POLL_MS);
}

function showImport(job) {
  const active = job !== null && ['running', 'cancelling', 'finalizing'].includes(job.state);
  $('import-start').disabled = active || dropBusy();
  $('import-cancel').hidden = !active || job.state !== 'running';
  if (job === null) {
    if (importTimer !== undefined) $('import-result').hidden = true; // it said that an import is running
    clearInterval(importTimer);
    importTimer = undefined;
    importJob = null;
    return;
  }
  importJob = job.jobId;
  if (active) {
    importMessage(IMPORT_STATE[job.state], `${elapsed(job.elapsedMs)} so far. Search and Timeline work again when it is finished. ${importWarnings}`.trim());
    keepAsking();
    return;
  }
  clearInterval(importTimer);
  importTimer = undefined;
  if (job.state !== 'succeeded') {
    importMessage(IMPORT_STATE[job.state], job.state === 'cancelled' ? 'Your vault is fine. You can run the import again at any time.'
      : plainError(job.error, 'Try again.'));
    return;
  }
  const { itemsAdded: added, itemsAlreadyPresent: present, itemsSkipped: skipped, itemsRefusedRedacted: refused, skippedByReason: reasons } = job.summary ?? {};
  const nothing = [added, present, skipped, refused].every(value => value === 0);
  importMessage(IMPORT_STATE.succeeded, reasons?.ENTRY_OTHER_KIND ? 'Some of this file comes from another app. Choose the app that made the file, and import it again.'
    : nothing ? 'Nothing in this file could be imported. Check that you chose where it comes from, and that it is the right file.'
    : job.staleCopyWarning ? 'Your second copy does not hold these items yet. Bring it up to date soon.' : '');
  const rows = [['Added', added], ['Already in your vault', present], ['Could not be read', skipped], ['Refused, because you erased them before', refused || undefined]];
  $('import-summary').replaceChildren(...rows.filter(([, value]) => Number.isFinite(value)).map(([name, value]) => {
    const row = document.createElement('div');
    const term = document.createElement('dt');
    const number = document.createElement('dd');
    term.textContent = name;
    number.textContent = value.toLocaleString();
    row.append(term, number);
    return row;
  }));
  $('import-summary').hidden = false;
  $('import-see').hidden = nothing;
}

// ---------------------------------------------------------------------------------------------------------------------
// The drop folder (A-81)
// ---------------------------------------------------------------------------------------------------------------------

const dropBusy = () => drop?.current != null;
const setText = (id, text) => { if ($(id).textContent !== text) $(id).textContent = text; };
const files = (count, one, many) => (count === 0 ? [] : [count === 1 ? `1 ${one}` : `${count.toLocaleString()} ${many}`]);

/** Ask for the state, or do a step of the person, whose answer holds the state too. Only the answer to the last question counts. */
async function askDrop(step = session.drop) {
  const run = ++dropRun;
  clearTimeout(dropTimer);
  const result = await step();
  if (run !== dropRun) return;
  $('drop-switch').disabled = false;
  if (result.ok) showDrop(result, step !== session.drop);
  else if (result.error) {
    setText('drop-error', plainError(result.error, 'Try again.'));
    $('drop-cloud').hidden = !result.needsCloudAck;
  }
  dropTimer = setTimeout(() => { void askDrop(); }, DROP_POLL_MS);
}

function dropLine({ current, paused, waiting, otherFiles }) {
  if (current !== null) return `Importing ${current}... Search and Timeline work again when it is finished.`;
  const line = [...files(waiting, 'file waits to be imported.', 'files wait to be imported.'),
    ...files(otherFiles, 'other file is not a .zip file.', 'other files are not .zip files.')].join(' ');
  return paused === null ? line || 'No new files.' : `Paused. ${plainError(paused)} To go on, choose Look now. ${line}`.trim();
}

function dropResult({ result, added, present, skipped, erased, reason, note, at }) {
  const text = result !== 'imported' ? [result === 'refused' ? 'Not imported.' : 'Not finished.', plainError(reason, '')]
    : [`Imported: ${[`${added.toLocaleString()} added`, `${present.toLocaleString()} already there`, `${skipped.toLocaleString()} skipped`,
      ...(erased > 0 ? [`${erased.toLocaleString()} refused, because you erased them before`] : [])].join(', ')}.`];
  return [new Date(at).toLocaleTimeString([], { timeStyle: 'short' }), ...text, note ?? ''].filter(Boolean).join(' ');
}

function dropFile(name, text) {
  const row = document.createElement('li');
  row.append(Object.assign(document.createElement('strong'), { textContent: name }), text);
  return row;
}

function showDrop(state, step) {
  const before = drop;
  const isNew = JSON.stringify(state) !== JSON.stringify(before);
  drop = state;
  // Without a change nothing is drawn again, so a selection in the path stays.
  if (isNew) {
    const focused = document.activeElement;
    $('drop-on').hidden = $('drop-look').hidden = !state.on;
    $('drop-stop').hidden = !state.on || state.jobId === null;
    // The pressed button went away: the focus stays in the card.
    if (focused?.hidden && $('drop').contains(focused)) $(state.on ? 'drop-look' : 'drop-switch').focus({ preventScroll: true });
    setText('drop-switch', state.on ? 'Turn off' : 'Turn on');
    setText('drop-path', state.path);
    setText('drop-state', state.problem === null ? dropLine(state) : '');
    $('drop-files').replaceChildren(...state.heldFiles.map(({ name, reason }) => dropFile(name, reason)),
      ...state.results.map(result => dropFile(result.name, dropResult(result))));
  }
  if (isNew || step) {
    $('drop-cloud').hidden = true;
    $('drop-cloud-ok').checked = false;
    setText('drop-error', state.on ? [state.problem, state.cloudWarning].filter(Boolean).join(' ') : '');
  }
  if (importTimer === undefined && !starting) $('import-start').disabled = dropBusy();
  if (dropBusy()) return;
  if (before !== null && (before.current !== null || before.results[0]?.at !== state.results[0]?.at)) timelineOld = true;
  // What the import refused comes by itself now, without the focus and without counting as use.
  if (searchWaits && found) void search(found.query, true);
  if (timelineWaits?.state === timeline) void loadTimeline(timelineWaits.undated, true);
}

// ---------------------------------------------------------------------------------------------------------------------

const rangeRow = document.createElement('div');
rangeRow.className = 'tools';
const segments = document.createElement('div');
segments.className = 'segments';
segments.setAttribute('role', 'group');
segments.setAttribute('aria-label', 'Order');
segments.append(...order.buttons);
rangeRow.append(dates.select, segments);
$('search-tools').append(box.element, rangeRow, dates.own);
$('sources').append(...sources.buttons);

$('unlock-form').addEventListener('submit', event => { void unlock(event); });
$('lock').addEventListener('click', () => session.lock());
$('gate-import-stop').addEventListener('click', () => { void session.stopImport(importJob); });
for (const button of document.querySelectorAll('[data-go]')) button.addEventListener('click', () => show(button.dataset.go));
$('timeline-more').addEventListener('click', () => { void loadTimeline(); });
$('undated-more').addEventListener('click', () => { void loadTimeline(true); });
$('other-vault').addEventListener('toggle', () => { void openOther(); });
$('other-form').addEventListener('submit', event => { void useOther(event); });
$('import-source').addEventListener('change', showSource);
$('hide-sensitive').addEventListener('click', () => {
  hideSensitive(!hidesSensitive());
  // Nothing in the page says whether the open item is sensitive, so it closes at once, also when the lists fail to load.
  if (hidesSensitive()) closeReader();
  newLists();
});
$('import-form').addEventListener('submit', event => { void startImport(event); });
$('import-cancel').addEventListener('click', () => { void session.cancelImport(importJob).then(result => { if (!result.ignore) void pollImport(); }); });
$('import-see').addEventListener('click', () => show('timeline'));
$('drop-switch').addEventListener('click', () => { void askDrop(() => session.setDrop(!drop?.on, $('drop-cloud-ok').checked)); });
$('drop-look').addEventListener('click', () => { void askDrop(session.lookNow); });
$('drop-stop').addEventListener('click', () => { void askDrop(() => session.cancelImport(drop?.jobId).then(session.drop)); });
$('reader').addEventListener('keydown', event => { if (event.key === 'Escape') leaveReader(); });
window.addEventListener('popstate', showList);
history.scrollRestoration = 'manual'; // `showList` puts the list back where it was

void session.status();
$('passphrase').focus();
void arrive();
