/**
 * @file importers/claude.ts
 * The chats of a Claude export (A-80). The messages stand in the order of the chat.
 */
import type { Buffer } from 'node:buffer';
import type { Importer } from '../types.js';
import { normalizeTimestamp } from '../defaults.js';
import { cutLine } from '../describe.js';
import { arrayElements } from '../json-scan.js';
import type { JsonSpan } from '../json-scan.js';
import { chatBody, chatImporter, describeChat, fieldsAt, MAX_CHAT_MESSAGES, pieces, shortText } from './chats.js';
import type { ChatHead, ChatMessage } from './chats.js';

export const CLAUDE_SOURCE_ID = 'claude/chats';
export const CLAUDE_MIME = 'application/vnd.backthought.claude-chat+json';
const APP = 'Claude';

const instantAt = (bytes: Buffer, span: JsonSpan | undefined): string | undefined => normalizeTimestamp(shortText(bytes, span, 40));

interface Head extends ChatHead {
  readonly messages: JsonSpan;
}

function headOf(bytes: Buffer): Head | undefined {
  const spans = fieldsAt(bytes, { start: 0, end: bytes.length }, ['chat_messages', 'uuid', 'name', 'created_at', 'updated_at']);
  if (spans.chat_messages === undefined || bytes[spans.chat_messages.start] !== 0x5b) return undefined;
  const started = instantAt(bytes, spans.created_at);
  const changed = instantAt(bytes, spans.updated_at);
  return {
    id: shortText(bytes, spans.uuid),
    title: shortText(bytes, spans.name),
    ...(started !== undefined ? { started } : {}),
    ...(changed !== undefined ? { changed } : {}),
    messages: spans.chat_messages,
  };
}

const elements = (bytes: Buffer, span: JsonSpan | undefined): Iterable<JsonSpan> => (span && arrayElements(bytes, span)) ?? [];

/** Blocks that the field `text` of the message can repeat or stand in for, and that are no part of the talk as such. */
const NOT_SAID = /thinking|tool/u;
/** Files with the same name are named once, as far as this many names go. */
const MAX_NAMES = 1_000;

/**
 * The parts of one message. What Claude thought and what a tool sent back are in the stored chat, and are not shown or
 * searched. What Claude wrote with a tool (a document, a file of code) is a part of the answer.
 */
function* partsOf(bytes: Buffer, span: JsonSpan): Generator<Iterable<string>> {
  const { text, content, attachments, files } = fieldsAt(bytes, span, ['text', 'content', 'attachments', 'files']);
  let blocks = false; // it has a text in blocks, or it has none at all
  for (const block of elements(bytes, content)) {
    const inner = fieldsAt(bytes, block, ['type', 'text', 'input']);
    const type = shortText(bytes, inner.type);
    if (type === 'text' || type === 'voice_note') {
      for (const piece of pieces(bytes, inner.text)) {
        if (!piece.trim()) continue;
        blocks = true;
        break;
      }
      yield pieces(bytes, inner.text);
      continue;
    }
    if (NOT_SAID.test(type)) blocks = true;
    if (type === 'tool_use') {
      const written = fieldsAt(bytes, inner.input, ['title', 'path', 'content', 'file_text', 'new_str']);
      const made = [written.content, written.file_text, written.new_str].filter(part => part !== undefined && bytes[part.start] === 0x22);
      if (made.length === 0) continue;
      const name = cutLine(shortText(bytes, written.title) || shortText(bytes, written.path), 300);
      if (name) yield [`[${name}]`];
      for (const part of made) yield pieces(bytes, part);
    }
  }
  // Older exports have only this field. In newer ones it can also hold what the other blocks stand for.
  if (!blocks) yield pieces(bytes, text);
  const names = new Set<string>();
  for (const list of [attachments, files]) {
    for (const file of elements(bytes, list)) {
      const inner = fieldsAt(bytes, file, ['file_name', 'extracted_content']);
      const name = cutLine(shortText(bytes, inner.file_name), 300);
      if (name && !names.has(name)) yield [`[file: ${name}]`];
      else if (!name && inner.extracted_content !== undefined) yield ['[pasted text]'];
      if (names.size < MAX_NAMES) names.add(name);
      yield pieces(bytes, inner.extracted_content);
    }
  }
}

function* messagesOf(bytes: Buffer, { messages: list }: Head): Generator<ChatMessage> {
  let count = 0;
  for (const span of arrayElements(bytes, list)!) {
    if (++count > MAX_CHAT_MESSAGES) return;
    const { sender, created_at: created } = fieldsAt(bytes, span, ['sender', 'created_at']);
    const who = shortText(bytes, sender);
    if (who !== 'human' && who !== 'assistant') continue;
    const time = instantAt(bytes, created);
    yield { who: who === 'human' ? 'You' : APP, ...(time !== undefined ? { time } : {}), parts: partsOf(bytes, span) };
  }
}

/** The searchable text of one stored chat. */
export function formatClaudeChat(bytes: Buffer): string {
  const head = headOf(bytes)!;
  return describeChat(APP, head, chatBody(messagesOf(bytes, head)));
}

export const claudeImporter: Importer = chatImporter(APP, CLAUDE_SOURCE_ID, CLAUDE_MIME, headOf, messagesOf);
