// The building blocks of the app page (D-28 part B). They know nothing about the page's columns or about the server.
// Imported text is hostile: it is only ever inserted as text nodes, never as HTML, and links stay plain text.

const SVG = 'http://www.w3.org/2000/svg';

export const SOURCES = {
  mail: 'Mail', calendar: 'Calendar', contacts: 'Contacts', messages: 'Messages', chats: 'AI chats', calls: 'Calls', notes: 'Notes',
  browsing: 'Browsing', documents: 'Documents', other: 'Other',
};
/** What an item is. A calendar file is one item with all its events, so it never reads as a single event. */
const KINDS = {
  mail: 'Mail', calendar: 'Whole calendar', contacts: 'Contact', messages: 'Messages', chats: 'AI chat', calls: 'Call', notes: 'Note',
  browsing: 'Browsing', documents: 'Document',
};
const kindOf = item => KINDS[item.source] ?? 'Item';
const UNTITLED = { mail: 'Mail without a subject', calendar: 'Calendar without a name', contacts: 'Contact without a name' };
const titleOf = item => item.title || (UNTITLED[item.source] ?? 'Item without a title');

/** `attributes`: `class`, `text`, `on` (listeners) or any attribute. */
export function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value === undefined || value === false) continue;
    if (name === 'text') node.textContent = value;
    else if (name === 'on') for (const [type, listener] of Object.entries(value)) node.addEventListener(type, listener);
    else node.setAttribute(name, value === true ? '' : value);
  }
  node.append(...children.filter(child => child !== undefined));
  return node;
}

export function icon(name) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

const pad = number => String(number).padStart(2, '0');
export const localDay = date => `${String(date.getFullYear()).padStart(4, '0')}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

/** The day an item belongs to on this computer (`YYYY-MM-DD`), or '' without a date. */
export function dayOf(item) {
  if (!item.date) return '';
  return item.wholeDay ? item.date.slice(0, 10) : localDay(new Date(item.date));
}

export function dayText(day, options = { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }) {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString(undefined, { ...options, timeZone: 'UTC' });
}
const shortDay = day => dayText(day, { year: 'numeric', month: 'short', day: 'numeric' });
const timeText = item => timeOf(new Date(item.date));

const timeOf = (date, timeZone) => date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', timeZone });
const EVENT_LINE = /^(Start|End): (\d{4}-\d\d-\d\d)(?:T(\d\d:\d\d)(?::\d\d(?:\.\d+)?)?(?:(Z)|( \(.{1,200}\)))?)?$/gmu;
/**
 * The text of a calendar item with its event times in words. The command writes three forms: with `Z` it is an instant,
 * shown in the person's own time; without it is the clock time at the event, with its zone if known, which is never
 * converted; a bare date is an all-day event.
 */
export function eventTimes(text) {
  return text.replace(EVENT_LINE, (line, label, day, time, instant, zone = '') => {
    const date = new Date(`${day}T${time ?? '00:00'}Z`);
    if (Number.isNaN(date.getTime())) return line;
    if (!time) return `${label}: ${dayText(day)} (all day)`;
    return `${label}: ${instant ? `${dayText(localDay(date))}, ${timeOf(date)}` : `${dayText(day)}, ${timeOf(date, 'UTC')}${zone}`}`;
  });
}

/** `[day, items]` for each day, newest day first. A calendar that starts with an all-day event can arrive between the items of another day. */
export function groupByDay(items) {
  const days = new Map();
  for (const item of items) {
    const day = dayOf(item);
    if (days.has(day)) days.get(day).push(item);
    else days.set(day, [item]);
  }
  return [...days].sort(([a], [b]) => (a < b ? 1 : -1));
}

/** The text as nodes, with each word of `query` marked where a word starts with it. */
export function marked(text, query = '') {
  const words = [...new Set(query.split(/[^\p{L}\p{N}]+/u).filter(Boolean))].slice(0, 20).sort((a, b) => b.length - a.length);
  if (words.length === 0) return [document.createTextNode(text)];
  // Every word holds letters and digits only, so nothing needs escaping.
  return text.split(new RegExp(`(?<![\\p{L}\\p{N}])(${words.join('|')})`, 'giu'))
    .map((part, i) => (i % 2 ? el('mark', { text: part }) : document.createTextNode(part)));
}

const dot = source => el('span', { class: `dot ${Object.hasOwn(SOURCES, source) ? source : 'other'}`, 'aria-hidden': 'true' });

let entries = 0;
/** One item in a list. `when`: show its 'day' or its 'time'. */
export function createEntry(item, { onOpen, query, when }) {
  const id = `e${++entries}`;
  const calendar = item.source === 'calendar';
  const date = !item.date ? 'No date'
    : when === 'time' ? (calendar ? 'First event' : item.wholeDay ? '' : timeText(item)) : `${calendar ? 'From ' : ''}${shortDay(dayOf(item))}`;
  return el('li', {}, el('button', {
    type: 'button', class: 'entry', 'data-item': item.itemId,
    'aria-labelledby': `${id}t ${id}s ${id}d`, 'aria-describedby': `${id}x`, on: { click: () => onOpen(item) },
  },
  el('span', { class: 'entry-top' }, dot(item.source),
    el('bdi', { class: 'entry-title', id: `${id}t` }, ...marked(titleOf(item), item.title ? query : '')),
    el('span', { class: 'entry-date', id: `${id}d`, text: date })),
  el('span', { class: 'entry-text' },
    el('span', { class: `source ${item.source}`, id: `${id}s`, text: kindOf(item) }), ' ',
    el('bdi', { id: `${id}x` }, ...marked(item.snippet, query)))));
}

export function createDay(day, items, options) {
  const heading = el('h2', { class: 'day', text: dayText(day) });
  return el('section', {}, heading, el('ul', { class: 'entries' }, ...items.map(item => createEntry(item, { ...options, when: 'time' }))));
}

/** The search box. `onSearch()` runs on Enter or the button only: each search unlocks the vault once. */
export function createSearchBox({ onSearch }) {
  const input = el('input', {
    type: 'search', id: 'query', 'aria-label': 'Search what you imported', placeholder: 'Search what you imported',
    autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', maxlength: '1000', enterkeyhint: 'search',
  });
  const element = el('form', {
    class: 'box', role: 'search', autocomplete: 'off',
    on: { submit: event => { event.preventDefault(); onSearch(); } },
  }, icon('search'), input, el('button', { type: 'submit', class: 'primary', text: 'Search' }));
  return { element, words: () => input.value.trim(), focus: () => input.focus(), clear: () => { input.value = ''; } };
}

/** The last `count` days, today included. They are calendar days, so a day of 23 or 25 hours counts as one. */
function pastDays(count) {
  const today = new Date();
  return { first: localDay(new Date(today.getFullYear(), today.getMonth(), today.getDate() - count + 1)), last: localDay(today) };
}

/** What is wrong with the chosen days, as a sentence, or undefined. A date field also takes years after 9999. */
export function dayProblem({ first, last }) {
  if ([first, last].some(day => day && !/^\d{4}-/u.test(day))) return 'Use a year up to 9999.';
  return first && last && first > last ? 'The first day is after the last day.' : undefined;
}

/** The date range. `value()`: the first and last day (`YYYY-MM-DD`), each optional. */
export function createDateRange({ onChange }) {
  const preset = el('select', { 'aria-label': 'Dates' },
    ...[['', 'Any date'], ['30', 'Past 30 days'], ['365', 'Past year'], ['own', 'Choose dates...']]
      .map(([value, text]) => el('option', { value, text })));
  const first = el('input', { type: 'date', id: 'first-day', autocomplete: 'off', max: '9999-12-31' });
  const last = el('input', { type: 'date', id: 'last-day', autocomplete: 'off', max: '9999-12-31' });
  const own = el('div', { class: 'dates', hidden: true },
    el('div', {}, el('label', { for: 'first-day', text: 'From' }), first),
    el('div', {}, el('label', { for: 'last-day', text: 'To' }), last));
  preset.addEventListener('change', () => {
    own.hidden = preset.value !== 'own';
    if (preset.value === 'own') first.focus();
    changed();
  });
  for (const input of [first, last]) input.addEventListener('change', () => changed());
  const value = () => {
    if (preset.value === 'own') return { ...(first.value ? { first: first.value } : {}), ...(last.value ? { last: last.value } : {}) };
    return preset.value ? pastDays(Number(preset.value)) : {};
  };
  let before = '';
  /** Report only a real change of the range: a search unlocks the vault each time. */
  function changed() {
    const now = JSON.stringify(value());
    if (now === before) return;
    before = now;
    onChange();
  }
  before = JSON.stringify(value());
  return { select: preset, own, value, clear: () => {
    preset.value = first.value = last.value = '';
    own.hidden = true;
    before = JSON.stringify(value());
  } };
}

/**
 * The instants to ask for: local midnight at the start of the first day, and local midnight after the last day (that
 * end is exclusive, so the whole last day counts). Item dates are stored in UTC; the days are the person's own.
 */
export function dayRange({ first, last }) {
  const midnight = (day, days) => {
    const [year, month, date] = day.split('-').map(Number);
    const local = new Date(2000, 0, 1);
    local.setFullYear(year, month - 1, date + days); // calendar days, so a 23 or 25 hour day is right too
    return local.toISOString();
  };
  return { ...(first ? { from: midnight(first, 0) } : {}), ...(last && last < '9999-12-31' ? { until: midnight(last, 1) } : {}) };
}

/** A group of buttons with one pressed: the order switch and "Show only". */
export function createChoice(choices, { className, onChange, content = text => [text] }) {
  let current = choices[0][0];
  const buttons = choices.map(([value, text]) => el('button', {
    type: 'button', class: className, on: { click: () => { if (current !== value) { set(value); onChange(value); } } },
  }, ...content(text, value)));
  function set(value) {
    current = value;
    choices.forEach(([each], i) => buttons[i].setAttribute('aria-pressed', String(each === value)));
  }
  set(current);
  return { buttons, value: () => current, set };
}

export const createOrder = onChange => createChoice([['match', 'Best match'], ['date', 'Newest first']], { className: 'segment', onChange });
export const createSourceFilter = onChange => createChoice([['', 'Everything'], ...Object.entries(SOURCES)],
  { className: 'menu-item', onChange, content: (text, value) => [dot(value), text] });

export const createMessage = (title, text) => el('div', { class: 'message' }, el('p', { class: 'message-title', text: title }),
  text ? el('p', { class: 'hint', text }) : undefined);
const SLOW_MS = 10000;
/** `text` while something loads. The first read after an update of BackThought can build the index again (A-78). */
export function createBusy(text) {
  const words = el('span', { text });
  setTimeout(() => {
    words.textContent = `${text} This takes longer than usual. After an update, BackThought prepares your vault once. That can take a few minutes.`;
  }, SLOW_MS);
  return el('p', { class: 'busy', role: 'status' }, el('span', { class: 'pulse', 'aria-hidden': 'true' }), words);
}

/** The reader's content. `onBack` returns to the list. */
export function createReader(host, { onBack }) {
  const back = () => el('button', { type: 'button', class: 'secondary back', on: { click: onBack } }, icon('back'), 'Back to the list');
  const put = (...nodes) => { host.replaceChildren(...nodes); host.scrollTop = 0; };
  return {
    empty: () => put(el('div', { class: 'reader-empty' }, icon('item'), el('p', { text: 'Choose an item to read it here.' }))),
    busy: () => put(back(), createBusy('Opening...')),
    error: text => put(back(), createMessage('This item could not be opened', text)),
    show(item) {
      const heading = el('h1', { tabindex: '-1', dir: 'auto', text: titleOf(item) });
      const day = item.date ? dayText(dayOf(item)) : 'No date';
      const when = !item.date ? day : item.source === 'calendar' ? `First event: ${day}` : item.wholeDay ? day : `${day}, ${timeText(item)}`;
      put(back(), el('article', {},
        el('p', { class: 'reader-top' }, el('span', { class: `badge ${item.source}`, text: kindOf(item) }), el('span', { text: when })),
        heading,
        item.importedAt ? el('p', { class: 'hint', text: `Imported ${shortDay(localDay(new Date(item.importedAt)))}` }) : undefined,
        item.truncated ? el('p', { class: 'cut', text: 'This item is very long. Only the first part is shown here. Your vault holds all of it.' }) : undefined,
        el('div', { class: 'reader-text', dir: 'auto', text: (item.source === 'calendar' ? eventTimes(item.text) : item.text) || 'This item has no text to show.' }),
        item.truncated ? el('p', { class: 'cut', text: 'The text was cut here because this item is very long.' }) : undefined));
      return heading;
    },
  };
}
