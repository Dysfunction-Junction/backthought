/**
 * @file importers/chatgpt.ts
 * The chats of a ChatGPT export (A-80).
 *
 * A chat is a tree: an edited question or a second answer starts a new branch, and `current_node` is the end of the
 * branch that the app shows. The text holds that branch first, and then the messages that stand only in other branches.
 */
import type { Buffer } from 'node:buffer';
import type { Importer } from '../types.js';
import { cutLine } from '../describe.js';
import { instantOf } from '../json-list.js';
import { arrayElements, numberOf, objectEntries, parseSpan } from '../json-scan.js';
import type { JsonSpan } from '../json-scan.js';
import { chatBody, chatImporter, describeChat, fieldsAt, MAX_CHAT_MESSAGES, pieces, shortText } from './chats.js';
import type { ChatHead, ChatMessage } from './chats.js';

export const CHATGPT_SOURCE_ID = 'chatgpt/chats';
export const CHATGPT_MIME = 'application/vnd.backthought.chatgpt-chat+json';
const APP = 'ChatGPT';
const ATTACHED: ReadonlyMap<string, string> = new Map([
  ['image_asset_pointer', '[picture]'], ['audio_asset_pointer', '[audio]'], ['real_time_user_audio_video_asset_pointer', '[audio]'], ['video_container_asset_pointer', '[video]'],
]);

const whole = (bytes: Buffer): JsonSpan => ({ start: 0, end: bytes.length });

function instantAt(bytes: Buffer, span: JsonSpan | undefined): string | undefined {
  const seconds = numberOf(bytes, span);
  return seconds === undefined ? undefined : instantOf(seconds * 1000);
}

function headOf(bytes: Buffer): (ChatHead & { mapping: JsonSpan; current: string }) | undefined {
  const spans = fieldsAt(bytes, whole(bytes), ['mapping', 'current_node', 'title', 'create_time', 'update_time', 'conversation_id', 'id']);
  if (spans.mapping === undefined || bytes[spans.mapping.start] !== 0x7b) return undefined;
  const started = instantAt(bytes, spans.create_time);
  const changed = instantAt(bytes, spans.update_time);
  return {
    id: shortText(bytes, spans.conversation_id) || shortText(bytes, spans.id),
    title: shortText(bytes, spans.title),
    ...(started !== undefined ? { started } : {}),
    ...(changed !== undefined ? { changed } : {}),
    mapping: spans.mapping,
    current: shortText(bytes, spans.current_node),
  };
}

/** Marks that ChatGPT puts in an answer for its own page. One of them stands for a word of the sentence, which stays. */
const MARK = /\ue200([a-z_]{1,40})\ue202([^\ue200\ue201]{0,2000})\ue201/gu;
const withoutMarks = (text: string): string => (text.includes('\ue200')
  ? text.replace(MARK, (_all, kind: string, rest: string) => (kind === 'entity' ? /^\["[^"]*","([^"]*)"/u.exec(rest)?.[1] ?? '' : '')) : text);

function* clean(texts: Iterable<string>): Generator<string> {
  for (const text of texts) yield withoutMarks(text);
}

function* partsOf(bytes: Buffer, content: JsonSpan | undefined, attachments: JsonSpan | undefined, tool: boolean): Generator<Iterable<string>> {
  const { parts, text } = fieldsAt(bytes, content, ['parts', 'text']);
  for (const part of (parts && arrayElements(bytes, parts)) ?? []) {
    if (bytes[part.start] !== 0x7b) {
      if (!tool) yield clean(pieces(bytes, part));
      continue;
    }
    const inner = fieldsAt(bytes, part, ['content_type', 'text']);
    const mark = ATTACHED.get(shortText(bytes, inner.content_type));
    if (mark !== undefined) yield [mark];
    else if (!tool) yield clean(pieces(bytes, inner.text)); // the words of a voice message
  }
  if (!tool) yield clean(pieces(bytes, text)); // code, and what the app was asked to do
  for (const file of (attachments && arrayElements(bytes, attachments)) ?? []) {
    const name = cutLine(shortText(bytes, fieldsAt(bytes, file, ['name']).name), 300);
    if (name) yield [`[file: ${name}]`];
  }
}

/**
 * Undefined: not a part of the talk. The results that tools sent back (web pages, output of code) and the app's notes to
 * itself are in the stored chat, and are not shown or searched. Only the pictures of a tool are marked.
 */
function messageOf(bytes: Buffer, span: JsonSpan): ChatMessage | undefined {
  const spans = fieldsAt(bytes, span, ['author', 'create_time', 'content', 'metadata', 'recipient']);
  const role = shortText(bytes, fieldsAt(bytes, spans.author, ['role']).role);
  if (role !== 'user' && role !== 'assistant' && role !== 'tool') return undefined;
  const { is_visually_hidden_from_conversation: hidden, attachments } = fieldsAt(bytes, spans.metadata, ['is_visually_hidden_from_conversation', 'attachments']);
  if (hidden !== undefined && hidden.end - hidden.start === 4 && parseSpan(bytes, hidden) === true) return undefined;
  const time = instantAt(bytes, spans.create_time);
  const to = cutLine(shortText(bytes, spans.recipient), 100);
  return {
    who: role === 'user' ? 'You' : to && to !== 'all' && role === 'assistant' ? `${APP} to ${to}` : APP,
    ...(time !== undefined ? { time } : {}),
    parts: partsOf(bytes, spans.content, attachments, role === 'tool'),
  };
}

function* messagesOf(bytes: Buffer, mapping: JsonSpan, current: string): Generator<ChatMessage> {
  const nodes = new Map<string, { parent: string; message?: JsonSpan }>();
  for (const [name, node] of objectEntries(bytes, mapping)!) {
    if (nodes.size === MAX_CHAT_MESSAGES) break;
    const { parent, message } = fieldsAt(bytes, node, ['parent', 'message']);
    nodes.set(shortText(bytes, name, 200), { parent: shortText(bytes, parent, 200), ...(message !== undefined ? { message } : {}) });
  }
  const shown: JsonSpan[] = [];
  for (let id = current, node = nodes.get(id); node !== undefined; id = node.parent, node = nodes.get(id)) {
    nodes.delete(id); // a circle ends here
    if (node.message !== undefined) shown.push(node.message);
  }
  for (const span of shown.reverse()) {
    const message = messageOf(bytes, span);
    if (message !== undefined) yield message;
  }
  for (const { message: span } of nodes.values()) {
    const message = span && messageOf(bytes, span);
    // Without a shown branch the file's own order is all there is.
    if (message) yield shown.length > 0 ? { ...message, heading: '[Other versions of messages in this chat]' } : message;
  }
}

/** The searchable text of one stored chat. */
export function formatChatgptChat(bytes: Buffer): string {
  const head = headOf(bytes)!;
  return describeChat(APP, head, chatBody(messagesOf(bytes, head.mapping, head.current)));
}

export const chatgptImporter: Importer = chatImporter(APP, CHATGPT_SOURCE_ID, CHATGPT_MIME, headOf);
