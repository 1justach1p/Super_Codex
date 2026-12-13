// `POST /api/import/file`: recognise one uploaded log or export and parse every conversation in it.
//
// Recognised: Codex rollouts (`.jsonl`, `.jsonl.zst`), Claude Code transcripts, ChatGPT and
// Claude.ai data exports (`conversations.json`), a plain JSON array of `{role, content}` messages
// (OpenAI or Anthropic shaped), and the session files of Gemini CLI, Qwen Code, Kimi Code, dsh,
// Pi and Copilot CLI.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ConvBuilder } from './builder.ts';
import { describeGeneric } from './describe.ts';
import { parseClaudeLines } from './sources/claude.ts';
import { parseCodexLines } from './sources/codex.ts';
import { contentParts, genericCall, genericResult } from './sources/common.ts';
import { parseCopilotLines } from './sources/copilot.ts';
import { parseDshLines } from './sources/dsh.ts';
import { geminiDocument, parseGeminiDocument, parseQwenRecords } from './sources/gemini.ts';
import { parseKimiLines } from './sources/kimi.ts';
import { parsePiLines } from './sources/pi.ts';
import { HttpError } from '../util.ts';
import type { ParsedConversation } from './types.ts';
import { unpackUpload } from './upload.ts';
import { DecompressedTooLargeError, MAX_DECOMPRESSED, hashText, isZstd, parseArgs, parseJson, str, toMs, zstdDecompressAll } from './util.ts';

export interface UploadedConversation {
  /** Parser that recognised it (an importer id, or `chatgpt` / `claude-ai` / `messages`). */
  format: string;
  /** `Session.origin` of the imported session. */
  source: string;
  id: string;
  label: string;
  conv(): Promise<ParsedConversation>;
}

const LABELS: Record<string, string> = { chatgpt: 'ChatGPT', 'claude-ai': 'Claude.ai', messages: 'Imported chat' };

async function* arrayLines(lines: string[]): AsyncGenerator<string> {
  for (const l of lines) yield l;
}

function finishConv(b: ConvBuilder, source: string, extra: Partial<ParsedConversation> & { title?: string; createdAt?: number; updatedAt?: number }): ParsedConversation {
  const turns = b.finish();
  return {
    session: { source, id: '', title: extra.title ?? '', createdAt: extra.createdAt, updatedAt: extra.updatedAt ?? extra.createdAt ?? Date.now(), model: b.model },
    model: b.model,
    protocol: extra.protocol ?? 'openai-chat',
    kind: extra.kind,
    nativeId: extra.nativeId,
    turns,
  };
}

// ───────────── ChatGPT export ─────────────

export function parseChatGpt(c: any): ParsedConversation {
  const mapping = c?.mapping && typeof c.mapping === 'object' ? c.mapping : {};
  const chain: any[] = [];
  const seen = new Set<string>();
  let node: string | undefined = c?.current_node;
  if (!node || !mapping[node]) {
    // No pointer to the active leaf: take the most recent message.
    node = Object.values<any>(mapping).filter((n) => n?.message).sort((a, b) => (a.message.create_time ?? 0) - (b.message.create_time ?? 0)).pop()?.id;
  }
  while (node && mapping[node] && !seen.has(node)) {
    seen.add(node);
    chain.push(mapping[node]);
    node = mapping[node].parent;
  }
  chain.reverse();
  const b = new ConvBuilder();
  let lastCall: string | undefined;
  for (const n of chain) {
    const m = n?.message;
    if (!m || m.metadata?.is_visually_hidden_from_conversation) continue;
    const role = m.author?.role;
    const ts = toMs(m.create_time);
    const ct = m.content?.content_type;
    const parts: unknown[] = Array.isArray(m.content?.parts) ? m.content.parts : [];
    const text = ct === 'code' || ct === 'execution_output' ? String(m.content?.text ?? '') : parts.filter((p): p is string => typeof p === 'string').join('\n');
    if (str(m.metadata?.model_slug)) b.noteModel(m.metadata.model_slug);
    if (role === 'user') {
      b.user({ ts, text: text.trim() });
    } else if (role === 'assistant') {
      if (ct === 'thoughts' && Array.isArray(m.content?.thoughts)) {
        b.reasoning(m.content.thoughts.map((t: any) => [t?.summary, t?.content].filter(Boolean).join('\n\n')).join('\n\n'), ts);
      } else if (m.recipient && m.recipient !== 'all') {
        const name = String(m.recipient);
        lastCall = `cg_${String(n.id ?? b.calls.size).replace(/[^\w-]/g, '_')}`;
        const args = ct === 'code' ? { code: text } : parseArgs(text);
        const d = describeGeneric(name, args, undefined);
        b.call({ callId: lastCall, name, args, kind: name === 'python' ? 'shell' : d.kind, title: name === 'python' ? (text.split('\n').find((l) => l.trim()) ?? 'python').trim().slice(0, 200) : d.title || name, ts });
      } else if (ct !== 'reasoning_recap' && ct !== 'model_editable_context') b.assistant(text, ts);
    } else if (role === 'tool') {
      if (lastCall && b.open.has(lastCall)) genericResult(b, lastCall, text || String(m.content?.text ?? ''), m.metadata?.aggregate_result?.status === 'failed_with_in_kernel_exception', ts);
      lastCall = undefined;
    }
    if (m.status === 'in_progress' || m.metadata?.finish_details?.type === 'interrupted') b.mark('interrupted');
  }
  return finishConv(b, 'chatgpt', { title: str(c?.title), createdAt: toMs(c?.create_time), updatedAt: toMs(c?.update_time), kind: 'chat', nativeId: str(c?.conversation_id) ?? str(c?.id) });
}

// ───────────── Claude.ai export ─────────────

export function parseClaudeAi(c: any): ParsedConversation {
  const b = new ConvBuilder();
  let lastCall: string | undefined;
  for (const m of Array.isArray(c?.chat_messages) ? c.chat_messages : []) {
    const ts = toMs(m?.created_at);
    const blocks: any[] = Array.isArray(m?.content) && m.content.length ? m.content : [{ type: 'text', text: String(m?.text ?? '') }];
    if (m?.sender === 'human' || m?.sender === 'user') {
      let text = blocks.filter((x) => x?.type === 'text' && typeof x.text === 'string').map((x) => x.text).join('\n');
      for (const a of Array.isArray(m.attachments) ? m.attachments : []) {
        if (typeof a?.extracted_content === 'string' && a.extracted_content.trim()) text += `\n\n[Attachment: ${a.file_name ?? 'file'}]\n${a.extracted_content.slice(0, 20_000)}`;
      }
      b.user({ ts, text: text.trim() });
      continue;
    }
    for (const x of blocks) {
      if (x?.type === 'text' && typeof x.text === 'string') b.assistant(x.text, ts);
      else if (x?.type === 'thinking' && typeof x.thinking === 'string') b.reasoning(x.thinking, ts);
      else if (x?.type === 'tool_use') {
        lastCall = String(x.id ?? `ca_${b.calls.size + 1}`);
        genericCall(b, undefined, { callId: lastCall, name: String(x.name ?? 'tool'), args: x.input && typeof x.input === 'object' ? x.input : {}, ts });
      } else if (x?.type === 'tool_result') {
        const id = String(x.tool_use_id ?? lastCall ?? '');
        if (id && b.open.has(id)) genericResult(b, id, contentParts(x.content).text, x.is_error === true, ts);
      }
    }
  }
  return finishConv(b, 'claude-ai', { title: str(c?.name), createdAt: toMs(c?.created_at), updatedAt: toMs(c?.updated_at), kind: 'chat', nativeId: str(c?.uuid), protocol: 'openai-chat' });
}

// ───────────── plain message arrays ─────────────

export function parseMessages(list: any[]): ParsedConversation {
  const b = new ConvBuilder();
  let i = 0;
  for (const m of list) {
    if (!m || typeof m !== 'object') continue;
    const ts = toMs(m.timestamp ?? m.created_at ?? m.time);
    const role = m.role ?? m.author ?? m.sender;
    const blocks: any[] = Array.isArray(m.content) ? m.content : [];
    if (role === 'user' || role === 'human') {
      for (const x of blocks) if (x?.type === 'tool_result' && x.tool_use_id && b.open.has(x.tool_use_id)) genericResult(b, x.tool_use_id, contentParts(x.content).text, x.is_error === true, ts);
      const c = contentParts(typeof m.content === 'string' ? m.content : blocks.filter((x) => x?.type !== 'tool_result'));
      if (c.text.trim() || c.images.length) b.user({ ts, text: c.text.trim(), images: c.images.length ? c.images : undefined });
    } else if (role === 'assistant' || role === 'model' || role === 'ai' || role === 'bot') {
      if (str(m.model)) b.noteModel(m.model);
      if (typeof m.content === 'string') b.assistant(m.content, ts);
      if (typeof m.reasoning_content === 'string') b.reasoning(m.reasoning_content, ts);
      for (const x of blocks) {
        if ((x?.type === 'text' || x?.type === 'output_text') && typeof x.text === 'string') b.assistant(x.text, ts);
        else if (x?.type === 'thinking' && typeof x.thinking === 'string') b.reasoning(x.thinking, ts);
        else if (x?.type === 'tool_use') genericCall(b, undefined, { callId: String(x.id ?? `m_${++i}`), name: String(x.name ?? 'tool'), args: x.input && typeof x.input === 'object' ? x.input : {}, ts });
      }
      for (const c of Array.isArray(m.tool_calls) ? m.tool_calls : []) genericCall(b, undefined, { callId: String(c?.id ?? `m_${++i}`), name: String(c?.function?.name ?? c?.name ?? 'tool'), args: parseArgs(c?.function?.arguments ?? c?.arguments), ts });
    } else if (role === 'tool' || role === 'function') {
      const id = str(m.tool_call_id) ?? [...b.open.keys()][0];
      if (id) genericResult(b, id, contentParts(m.content).text, m.is_error === true, ts);
    }
  }
  return finishConv(b, 'messages', { kind: 'chat' });
}

// ───────────── detection ─────────────

const isMessage = (m: any): boolean => !!m && typeof m === 'object' && typeof m.role === 'string' && ('content' in m || 'tool_calls' in m);

function one(format: string, id: string, conv: () => Promise<ParsedConversation>, label?: string): UploadedConversation {
  return { format, source: format, id: `file:${id}`, label: label ?? LABELS[format] ?? format, conv };
}

function fromJson(value: any, raw: string): UploadedConversation[] | null {
  const list = Array.isArray(value) ? value : value && typeof value === 'object' ? (Array.isArray(value.conversations) ? value.conversations : [value]) : [];
  if (!list.length) return Array.isArray(value) ? [] : null;
  if (list.every((c: any) => c && typeof c === 'object' && c.mapping && typeof c.mapping === 'object')) {
    return list.map((c: any) => one('chatgpt', String(c.conversation_id ?? c.id ?? hashText(JSON.stringify([c.title, c.create_time]))), async () => parseChatGpt(c)));
  }
  if (list.every((c: any) => c && typeof c === 'object' && Array.isArray(c.chat_messages))) {
    return list.map((c: any) => one('claude-ai', String(c.uuid ?? hashText(JSON.stringify([c.name, c.created_at]))), async () => parseClaudeAi(c)));
  }
  if (!Array.isArray(value) && typeof value.sessionId === 'string' && Array.isArray(value.messages)) {
    return [one('gemini-cli', value.sessionId, async () => parseGeminiDocument(value, undefined, 'gemini-cli'), 'Gemini CLI')];
  }
  const msgs = Array.isArray(value) ? value : Array.isArray(value.messages) ? value.messages : null;
  if (msgs && msgs.length && msgs.filter(isMessage).length >= Math.max(1, msgs.length * 0.8)) return [one('messages', hashText(raw), async () => parseMessages(msgs))];
  return null;
}

function fromJsonl(lines: string[], raw: string, name: string, stream?: () => AsyncIterable<string>): UploadedConversation[] | null {
  const head = lines.slice(0, 200).map((l) => parseJson<any>(l)).filter((o) => o && typeof o === 'object');
  if (!head.length) return null;
  const types = new Set(head.map((o) => String(o.type ?? '')));
  const stem = path.basename(name).replace(/\.(jsonl|json|zst|zstd)$/gi, '').replace(/\.jsonl$/i, '');
  const read = stream ?? (() => arrayLines(lines));
  if (types.has('session_meta') || types.has('response_item') || (types.has('event_msg') && types.has('turn_context'))) {
    const id = head.find((o) => o.type === 'session_meta')?.payload?.id ?? hashText(raw.slice(0, 100_000));
    return [one('codex', String(id), () => parseCodexLines(read()), 'Codex')];
  }
  // Qwen Code records look alike but carry Gemini `parts` instead of `content`.
  if (head.some((o) => (o.type === 'user' || o.type === 'assistant') && o.message && typeof o.sessionId === 'string' && !Array.isArray(o.message.parts))) {
    const id = head.find((o) => typeof o.sessionId === 'string')?.sessionId ?? stem;
    return [one('claude-code', String(id), () => parseClaudeLines(read()), 'Claude Code')];
  }
  if (types.has('agent.message.appended') || types.has('context.append_message') || (types.has('metadata') && head.some((o) => typeof o.protocol_version === 'string'))) {
    return [one('kimi-code', hashText(raw.slice(0, 100_000)), () => parseKimiLines(read()), 'Kimi Code')];
  }
  if (head[0]?.type === 'session' && (types.has('user/message') || types.has('assistant/message') || types.has('turn/start'))) {
    return [one('dsh', String(head[0].id ?? hashText(raw.slice(0, 100_000))), () => parseDshLines(read()), 'DeepSeek Harness')];
  }
  if (head[0]?.type === 'session' && types.has('message')) {
    return [one('pi', String(head[0].id ?? hashText(raw.slice(0, 100_000))), () => parsePiLines(read()), 'Pi')];
  }
  if (types.has('session.start') || types.has('user.message') || types.has('assistant.message')) {
    const id = head.find((o) => o.type === 'session.start')?.data?.sessionId ?? hashText(raw.slice(0, 100_000));
    return [one('copilot-cli', String(id), () => parseCopilotLines(read()), 'Copilot CLI')];
  }
  if (head.some((o) => (o.type === 'user' || o.type === 'assistant') && Array.isArray(o.message?.parts))) {
    const id = head.find((o) => typeof o.sessionId === 'string')?.sessionId ?? hashText(raw.slice(0, 100_000));
    return [one('qwen-code', String(id), () => parseQwenRecords(read()), 'Qwen Code')];
  }
  if (stream) return null; // the remaining formats need the entire document, not just the sample
  if (head.some((o) => o.$set || typeof o.$rewindTo === 'string') || (typeof head[0]?.sessionId === 'string' && head.slice(1).some((o) => o.type === 'user' || o.type === 'gemini'))) {
    const doc = geminiDocument(raw);
    if (doc) return [one('gemini-cli', String(doc.sessionId ?? hashText(raw.slice(0, 100_000))), async () => parseGeminiDocument(doc, undefined, 'gemini-cli'), 'Gemini CLI')];
  }
  if (head.every(isMessage)) return [one('messages', hashText(raw), async () => parseMessages(head.length === lines.length ? head : lines.map((l) => parseJson(l)).filter(Boolean)))];
  return null;
}

/** UTF-8 text, or UTF-16 (BOM, or JSON starting with an ASCII character), as Windows tools often save it. */
function encoding(buf: Buffer): string {
  const le = (buf[0] === 0xff && buf[1] === 0xfe) || (buf.length >= 2 && buf[1] === 0 && (buf[0] === 0x7b || buf[0] === 0x5b));
  const be = (buf[0] === 0xfe && buf[1] === 0xff) || (buf.length >= 2 && buf[0] === 0 && (buf[1] === 0x7b || buf[1] === 0x5b));
  return le ? 'utf-16le' : be ? 'utf-16be' : 'utf-8';
}

/** Recognise an uploaded file; `null` when it is not a conversation log or export. */
export async function parseUpload(name: string, input: Buffer, maxDecompressed = MAX_DECOMPRESSED): Promise<UploadedConversation[] | null> {
  let buf = input;
  if (isZstd(buf)) {
    try {
      buf = zstdDecompressAll(buf, maxDecompressed);
    } catch (e) {
      if (e instanceof DecompressedTooLargeError) throw new HttpError(413, e.message);
      return null;
    }
  }
  return parseText(name, new TextDecoder(encoding(buf)).decode(buf));
}

function parseText(name: string, text: string): UploadedConversation[] | null {
  const trimmed = text.trimStart();
  if (!trimmed) return null;
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    const whole = parseJson<any>(trimmed);
    if (whole !== undefined) {
      const r = fromJson(whole, trimmed);
      if (r) return r;
    }
  }
  const lines = text.split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l.trim());
  if (!lines.length || !lines[0].trimStart().startsWith('{')) return null;
  return fromJsonl(lines, text, name);
}

// A single JSON document (or record) is still parsed by JSON.parse. Larger exports and
// logs need not fit in a single string, nor can they fill the worker with queued results.
const MAX_DOCUMENT = 32 * 1024 * 1024;
const tooLarge = () => new HttpError(413, 'A single conversation or record is too large. Split it into smaller files.');
const unknownFormat = () => new HttpError(400, 'This file is not a conversation log or export this importer understands.');

async function* textChunks(file: string): AsyncGenerator<string> {
  let decoder: TextDecoder | undefined;
  for await (const chunk of fs.createReadStream(file)) {
    decoder ??= new TextDecoder(encoding(chunk));
    yield decoder.decode(chunk, { stream: true });
  }
  if (decoder) yield decoder.decode();
}

async function* logLines(file: string): AsyncGenerator<string> {
  let rest = '';
  for await (const chunk of textChunks(file)) {
    const lines = chunk.split('\n');
    lines[0] = rest + lines[0];
    rest = lines.pop()!;
    if (rest.length > MAX_DOCUMENT) throw tooLarge();
    for (const line of lines) if (line.trim()) yield line.replace(/\r$/, '');
  }
  if (rest.trim()) yield rest;
}

/** Split a ChatGPT/Claude.ai export at top-level object boundaries only. JSON.parse still
 * validates each record. Quotes, backslashes and UTF-8 sequences may span read boundaries. */
async function* exportArray(file: string, prefix: string, wrapped: boolean): AsyncGenerator<UploadedConversation> {
  let skip = prefix.length;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  let record = '';
  let expect: 'first' | 'object' | 'separator' | 'brace' | 'end' = 'first';
  for await (const chunk of textChunks(file)) {
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      if (skip) { skip--; continue; }
      const ch = chunk[i];
      if (!depth) {
        if (/\s/.test(ch)) continue;
        if ((expect === 'first' || expect === 'object') && ch === '{') {
          depth = 1;
          start = i;
        } else if (expect === 'separator' && ch === ',') expect = 'object';
        else if ((expect === 'first' || expect === 'separator') && ch === ']') expect = wrapped ? 'brace' : 'end';
        else if (expect === 'brace' && ch === '}') expect = 'end';
        else throw unknownFormat();
      } else if (escaped) escaped = false;
      else if (quoted && ch === '\\') escaped = true;
      else if (ch === '"') quoted = !quoted;
      else if (!quoted && ch === '{') depth++;
      else if (!quoted && ch === '}' && --depth === 0) {
        record += chunk.slice(start, i + 1);
        if (record.length > MAX_DOCUMENT) throw tooLarge();
        const obj = parseJson<any>(record);
        if (isMessage(obj)) throw tooLarge(); // not a batch: these messages belong to a single document
        const item = fromJson([obj], record)?.[0];
        if (!item) throw unknownFormat();
        yield item;
        record = '';
        expect = 'separator';
      }
    }
    if (depth) record += chunk.slice(start);
    if (record.length > MAX_DOCUMENT) throw tooLarge();
  }
  if (expect !== 'end') throw unknownFormat();
}

/** File-backed entry point called by import-worker only. */
export async function* parseUploadFile(name: string, input: string): AsyncGenerator<UploadedConversation> {
  const file = await unpackUpload(input);
  const size = (await fsp.stat(file)).size;
  if (size > 1024 * 1024) {
    let sample = '';
    for await (const s of textChunks(file)) {
      sample += s;
      if (sample.length >= 256 * 1024) break;
    }
    const array = /^\s*(\{\s*"conversations"\s*:\s*)?\[/.exec(sample);
    if (array && (size > MAX_DOCUMENT || /"(?:mapping|chat_messages)"\s*:/.test(sample))) {
      yield* exportArray(file, array[0], !!array[1]);
      return;
    }
    if (!array && sample.trimStart().startsWith('{')) {
      const lines = sample.slice(0, sample.lastIndexOf('\n') + 1).split('\n').filter((s) => s.trim());
      const log = fromJsonl(lines, sample, name, () => logLines(file));
      if (log) {
        yield* log;
        return;
      }
    }
  }
  if (size > MAX_DOCUMENT) throw tooLarge();
  const bytes = await fsp.readFile(file);
  const parsed = parseText(name, new TextDecoder(encoding(bytes)).decode(bytes));
  if (!parsed) throw unknownFormat();
  yield* parsed;
}
