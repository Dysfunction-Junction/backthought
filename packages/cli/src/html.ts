/**
 * Remove HTML from derived text for display. Calendar descriptions, contact notes and some plain mail parts hold
 * markup, and the index keeps their text as it is. A tag is a known element name, a name with a prefix (`<o:p>`), any
 * name with an attribute, or any closing tag, so `Name <address>`, `List<String>` and `a < b` stay. No such tag start is
 * left in the result. The result is plain text, not HTML that is safe to insert: a page must show it as text
 * (`textContent`).
 *
 * The text can be hostile and up to 1 MiB, so every step must be linear: a pattern stops at the next `<`, has a fixed
 * bound, or cannot start again inside a run that it has already read.
 */
const NAMES = 'a|acronym|applet|abbr|address|article|aside|audio|b|base|big|blockquote|body|br|button|canvas|caption|center|cite|code|col|colgroup|dd|del|datalist|details|dfn|dialog|dir|div|dl|dt|em|embed|fieldset|figcaption|figure|font|footer|form|frame|frameset|h[1-6]|head|header|hr|html|i|iframe|img|input|ins|kbd|label|legend|li|link|main|map|mark|marquee|math|menu|meta|meter|nav|noscript|object|ol|optgroup|option|output|p|param|picture|pre|progress|q|s|samp|script|search|section|select|slot|small|source|span|strike|strong|style|sub|summary|sup|svg|table|tbody|td|template|textarea|tfoot|th|thead|title|tr|track|tt|u|ul|var|video|wbr';
const NAME = '[a-z][a-z0-9_-]*';
const TAG_START = new RegExp(`<(?=/?(?:${NAMES}|${NAME}:${NAME})(?:[\\s/>]|$)|/${NAME}\\s*>|${NAME}[\\s/][^<>=]{0,1024}=|!--|!doctype|!\\[|\\?[a-z])`, 'iu');
const EVERY_TAG_START = new RegExp(TAG_START.source, 'giu');
const LINE_TAG = /<(?:br|\/(?:p|div|li|tr|h[1-6]|ul|ol|table|blockquote))(?:\s[^<>]{0,2048})?\/?>/giu;
const TAG = new RegExp(`${TAG_START.source}[^<>]{0,4096}>`, 'giu');

/**
 * Replace every `open ... close` block with a space. `open` counts only when `after` matches the character that follows
 * it (`<style` does not open `<stylesheet>`). An open block that is never closed stays as it is.
 */
function withoutBlocks(text: string, open: string, close: string, after?: RegExp): string {
  // ASCII-only folding keeps every index the same in both strings.
  const lower = text.replace(/[A-Z]/gu, letter => letter.toLowerCase());
  let out = '';
  let from = 0;
  for (;;) {
    let start = lower.indexOf(open, from);
    while (after && start !== -1 && !after.test(lower.charAt(start + open.length))) start = lower.indexOf(open, start + open.length);
    const end = start === -1 ? -1 : lower.indexOf(close, start + open.length);
    if (end === -1) return out + text.slice(from);
    out += text.slice(from, start) + ' ';
    from = end + close.length;
  }
}

const NAME_END = /[\s/>]/u;

export function withoutHtml(text: string): string {
  if (!TAG_START.test(text)) return text;
  let out = withoutBlocks(text, '<!--', '-->');
  out = withoutBlocks(out, '<style', '</style>', NAME_END);
  out = withoutBlocks(out, '<script', '</script>', NAME_END);
  return out
    .replace(LINE_TAG, '\n')
    // A space, never nothing: removing a tag must not join its neighbours into a new one.
    .replace(TAG, ' ')
    .replace(EVERY_TAG_START, '< ')
    .replace(/&nbsp;/giu, ' ').replace(/&quot;/giu, '"').replace(/&#39;/gu, "'").replace(/&amp;/giu, '&')
    // The lookbehind lets a run be read once; without it, every space in the run starts a new scan.
    .replace(/(?<![ \t])[ \t]+$/gmu, '')
    .replace(/\n{3,}/gu, '\n\n');
}

/** Text for a terminal: no control characters except line breaks and tabs (stored text could steer the terminal). */
export function printable(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, '');
}

/** One line: every run of white space becomes one space. At most `limit` characters (never half a character). */
export function oneLine(text: string, limit = Number.POSITIVE_INFINITY): string {
  const line = text.replace(/\s+/gu, ' ').trim();
  if (line.length <= limit) return line;
  return [...line.slice(0, limit * 2)].slice(0, limit).join('');
}
