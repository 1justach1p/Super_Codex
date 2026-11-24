// `POST /api/import/file`: recognise one uploaded log or export and parse every conversation in it.
//
// Recognised: Codex rollouts (`.jsonl`, `.jsonl.zst`), Claude Code transcripts, ChatGPT and
// Claude.ai data exports (`conversations.json`), a plain JSON array of `{role, content}` messages
// (OpenAI or Anthropic shaped), and the session files of Gemini CLI, Qwen Code, Kimi Code, dsh,
// Pi and Copilot CLI.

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

function fromJsonl(lines: string[], raw: string, name: string): UploadedConversation[] | null {
  const head = lines.slice(0, 200).map((l) => parseJson<any>(l)).filter((o) => o && typeof o === 'object');
  if (!head.length) return null;
  const types = new Set(head.map((o) => String(o.type ?? '')));
  const stem = path.basename(name).replace(/\.(jsonl|json|zst|zstd)$/gi, '').replace(/\.jsonl$/i, '');
  const lazy = <T>(fn: () => Promise<T>) => fn;
  if (types.has('session_meta') || types.has('response_item') || (types.has('event_msg') && types.has('turn_context'))) {
    const id = head.find((o) => o.type === 'session_meta')?.payload?.id ?? hashText(raw.slice(0, 100_000));
    return [one('codex', String(id), lazy(async () => parseCodexLines(arrayLines(lines))), 'Codex')];
  }
  // Qwen Code records look alike but carry Gemini `parts` instead of `content`.
  if (head.some((o) => (o.type === 'user' || o.type === 'assistant') && o.message && typeof o.sessionId === 'string' && !Array.isArray(o.message.parts))) {
    const id = head.find((o) => typeof o.sessionId === 'string')?.sessionId ?? stem;
    return [one('claude-code', String(id), lazy(async () => parseClaudeLines(arrayLines(lines))), 'Claude Code')];
  }
  if (types.has('agent.message.appended') || types.has('context.append_message') || (types.has('metadata') && head.some((o) => typeof o.protocol_version === 'string'))) {
    return [one('kimi-code', hashText(raw.slice(0, 100_000)), lazy(async () => parseKimiLines(arrayLines(lines))), 'Kimi Code')];
  }
  if (head[0]?.type === 'session' && (types.has('user/message') || types.has('assistant/message') || types.has('turn/start'))) {
    return [one('dsh', String(head[0].id ?? hashText(raw.slice(0, 100_000))), lazy(async () => parseDshLines(arrayLines(lines))), 'DeepSeek Harness')];
  }
  if (head[0]?.type === 'session' && types.has('message')) {
    return [one('pi', String(head[0].id ?? hashText(raw.slice(0, 100_000))), lazy(async () => parsePiLines(arrayLines(lines))), 'Pi')];
  }
  if (types.has('session.start') || types.has('user.message') || types.has('assistant.message')) {
    const id = head.find((o) => o.type === 'session.start')?.data?.sessionId ?? hashText(raw.slice(0, 100_000));
    return [one('copilot-cli', String(id), lazy(async () => parseCopilotLines(arrayLines(lines))), 'Copilot CLI')];
  }
  if (head.some((o) => (o.type === 'user' || o.type === 'assistant') && Array.isArray(o.message?.parts))) {
    const id = head.find((o) => typeof o.sessionId === 'string')?.sessionId ?? hashText(raw.slice(0, 100_000));
    return [one('qwen-code', String(id), lazy(async () => parseQwenRecords(arrayLines(lines))), 'Qwen Code')];
  }
  if (head.some((o) => o.$set || typeof o.$rewindTo === 'string') || (typeof head[0]?.sessionId === 'string' && head.slice(1).some((o) => o.type === 'user' || o.type === 'gemini'))) {
    const doc = geminiDocument(raw);
    if (doc) return [one('gemini-cli', String(doc.sessionId ?? hashText(raw.slice(0, 100_000))), async () => parseGeminiDocument(doc, undefined, 'gemini-cli'), 'Gemini CLI')];
  }
  if (head.every(isMessage)) return [one('messages', hashText(raw), async () => parseMessages(head.length === lines.length ? head : lines.map((l) => parseJson(l)).filter(Boolean)))];
  return null;
}

/** UTF-8 text, or UTF-16 (BOM, or JSON starting with an ASCII character), as Windows tools often save it. */
function decodeText(buf: Buffer): string {
  const le = (buf[0] === 0xff && buf[1] === 0xfe) || (buf.length >= 2 && buf[1] === 0 && (buf[0] === 0x7b || buf[0] === 0x5b));
  const be = (buf[0] === 0xfe && buf[1] === 0xff) || (buf.length >= 2 && buf[0] === 0 && (buf[1] === 0x7b || buf[1] === 0x5b));
  if (le) return buf.subarray(0, buf.length & ~1).toString('utf16le');
  if (be) return Buffer.from(buf.subarray(0, buf.length & ~1)).swap16().toString('utf16le');
  return buf.toString('utf8');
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
  let text = decodeText(buf);
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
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
