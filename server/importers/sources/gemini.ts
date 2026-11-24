// Parsing logic adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// Gemini CLI: `~/.gemini/tmp/<project>/chats/session-*.json` (one JSON document) or `.jsonl`
// (metadata line, message lines replayed by id, `{"$set": …}` and `{"$rewindTo": id}` records);
// `<project>/.project_root` names the working folder. Qwen Code is a Gemini CLI fork: it uses the
// same layout under `~/.qwen/tmp`, and newer versions write one JSONL record per event under
// `~/.qwen/projects/<project>/chats/<session>.jsonl` (`type` user / assistant / tool_result /
// system, Gemini `parts` in `message`).

import fsp from 'node:fs/promises';
import path from 'node:path';
import type { ProviderType } from '../../../shared/types.ts';
import { ConvBuilder } from '../builder.ts';
import { describeGeneric, unifiedToDiff } from '../describe.ts';
import type { Candidate, ImportEnv, Importer, NImage, ParsedConversation, SessionMeta } from '../types.ts';
import { contentText, envDir, num, parseJson, readLines, str, titleLine, toMs, walkFiles } from '../util.ts';
import { genericResult } from './common.ts';

/** Rebuild the single-document shape of a Gemini session file. */
export function geminiDocument(text: string): any | undefined {
  const whole = parseJson<any>(text);
  if (whole && typeof whole === 'object' && !Array.isArray(whole)) {
    whole.messages ??= [];
    return whole;
  }
  const meta: Record<string, unknown> = {};
  let msgs: any[] = [];
  const index = new Map<string, number>();
  const upsert = (m: any): void => {
    if (typeof m?.id !== 'string') return;
    const i = index.get(m.id);
    if (i === undefined) {
      index.set(m.id, msgs.length);
      msgs.push(m);
    } else msgs[i] = m;
  };
  let any = false;
  for (const line of text.split('\n')) {
    const r = parseJson<any>(line.trim());
    if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
    any = true;
    if (typeof r.$rewindTo === 'string') {
      const len = index.get(r.$rewindTo) ?? 0;
      msgs = msgs.slice(0, len);
      for (const [k, v] of index) if (v >= len) index.delete(k);
    } else if (typeof r.id === 'string' && !r.sessionId) upsert(r);
    else if (r.$set && typeof r.$set === 'object') {
      const { messages, ...rest } = r.$set;
      if (Array.isArray(messages)) {
        msgs = [];
        index.clear();
        messages.forEach(upsert);
      }
      Object.assign(meta, rest);
    } else if (typeof r.sessionId === 'string') {
      const { messages, ...rest } = r;
      if (Array.isArray(messages)) messages.forEach(upsert);
      Object.assign(meta, rest);
    }
  }
  return any ? { ...meta, messages: msgs } : undefined;
}

const ignoredUser = (t: string): boolean => {
  const s = t.trim();
  return !s || s.startsWith('/') || s.startsWith('?') || s.startsWith('<session_context>') || s.startsWith('<hook_context>');
};

function geminiImages(content: unknown): NImage[] {
  const out: NImage[] = [];
  for (const p of Array.isArray(content) ? content : []) if (p?.inlineData?.data) out.push({ mediaType: p.inlineData.mimeType ?? 'image/png', data: p.inlineData.data });
  return out;
}

function thoughtsText(v: unknown): string {
  if (!Array.isArray(v)) return '';
  return v
    .map((t: any) => {
      const s = String(t?.subject ?? '').trim();
      const d = String(t?.description ?? '').trim();
      return s && d ? `**${s}**\n\n${d}` : s ? `**${s}**` : d;
    })
    .filter(Boolean)
    .join('\n\n');
}

/** Gemini CLI document → neutral form. */
export function parseGeminiDocument(doc: any, cwd: string | undefined, source: string, protocol: ProviderType = 'gemini'): ParsedConversation {
  const b = new ConvBuilder();
  for (const m of Array.isArray(doc?.messages) ? doc.messages : []) {
    const ts = toMs(m?.timestamp);
    switch (m?.type) {
      case 'user': {
        const text = contentText(m.content);
        if (ignoredUser(text)) break;
        const images = geminiImages(m.content);
        b.user({ ts, text: text.trim(), images: images.length ? images : undefined });
        break;
      }
      case 'gemini':
      case 'model': {
        if (str(m.model)) b.noteModel(m.model);
        const th = thoughtsText(m.thoughts);
        if (th) b.reasoning(th, ts);
        b.assistant(contentText(m.content), ts);
        for (const [j, call] of (Array.isArray(m.toolCalls) ? m.toolCalls : []).entries()) {
          if (!call?.name) continue;
          const args = call.args && typeof call.args === 'object' ? call.args : {};
          const d = describeGeneric(String(call.name), args, cwd);
          const rd = call.resultDisplay;
          let diffs = d.diffs;
          if (rd && typeof rd === 'object' && typeof rd.fileDiff === 'string') {
            const file = String(rd.filePath ?? rd.fileName ?? args.file_path ?? args.path ?? 'file');
            diffs = [unifiedToDiff(file, rd.fileDiff, rd.originalContent === '' || rd.originalContent === null ? 'add' : 'update')];
          }
          const tool = b.call({ callId: String(call.id ?? `${call.name}-${j}`), name: String(call.name), args, kind: d.kind, title: d.title || String(call.displayName ?? call.name), source: d.source, diffs, todos: d.todos, ts: toMs(call.timestamp) ?? ts });
          const status = String(call.status ?? '');
          if (/executing|scheduled|validating|awaiting/.test(status)) continue;
          let output = '';
          for (const r of Array.isArray(call.result) ? call.result : []) {
            const resp = r?.functionResponse?.response;
            if (resp) output = typeof resp.output === 'string' ? resp.output : typeof resp.error === 'string' ? resp.error : JSON.stringify(resp);
          }
          if (!output && typeof call.result === 'string') output = call.result;
          const display = typeof rd === 'string' ? rd : rd && typeof rd === 'object' && typeof rd.fileDiff === 'string' ? undefined : undefined;
          const failed = status === 'error';
          genericResult(b, tool.callId, output || display || '', failed, ts, { display: display ?? output, status: /cancel/.test(status) ? 'cancelled' : undefined });
        }
        const t = m.tokens;
        if (t) b.addUsage({ inputTokens: num(t.input) ?? 0, outputTokens: num(t.output) ?? 0, cachedTokens: num(t.cached) || undefined, reasoningTokens: num(t.thoughts) || undefined });
        break;
      }
      case 'info':
        if (contentText(m.content).trim()) b.notice('info', contentText(m.content).trim(), ts);
        break;
      case 'error':
        if (contentText(m.content).trim()) {
          b.notice('error', contentText(m.content).trim(), ts);
          b.mark('failed', contentText(m.content).trim());
        }
        break;
      default:
        break;
    }
  }
  const turns = b.finish();
  const createdAt = toMs(doc?.startTime);
  return { session: { source, id: '', title: str(doc?.summary) ?? '', cwd, createdAt, updatedAt: toMs(doc?.lastUpdated) ?? createdAt ?? Date.now(), model: b.model }, nativeId: str(doc?.sessionId), cwd, model: b.model, protocol, turns };
}

/** Qwen Code ChatRecord JSONL → neutral form. */
export async function parseQwenRecords(lines: AsyncIterable<string>): Promise<ParsedConversation> {
  const b = new ConvBuilder();
  let cwd: string | undefined;
  let id: string | undefined;
  let createdAt: number | undefined;
  let lastTs: number | undefined;
  for await (const line of lines) {
    const r = parseJson<any>(line);
    if (!r || typeof r !== 'object') continue;
    const ts = toMs(r.timestamp);
    if (ts) {
      createdAt ??= ts;
      lastTs = ts;
    }
    cwd ??= str(r.cwd);
    id ??= str(r.sessionId);
    const parts: any[] = Array.isArray(r.message?.parts) ? r.message.parts : [];
    if (r.type === 'user') {
      const text = parts.filter((p) => typeof p?.text === 'string' && !p.thought).map((p) => p.text).join('\n');
      if (ignoredUser(text)) continue;
      const images = geminiImages(parts);
      b.user({ ts, text: text.trim(), images: images.length ? images : undefined });
    } else if (r.type === 'assistant') {
      if (str(r.model)) b.noteModel(r.model);
      for (const p of parts) {
        if (typeof p?.text === 'string') {
          if (p.thought) b.reasoning(p.text, ts);
          else b.assistant(p.text, ts);
        } else if (p?.functionCall?.name) {
          const args = p.functionCall.args && typeof p.functionCall.args === 'object' ? p.functionCall.args : {};
          const d = describeGeneric(String(p.functionCall.name), args, cwd);
          b.call({ callId: String(p.functionCall.id ?? `${p.functionCall.name}-${b.calls.size}`), name: String(p.functionCall.name), args, kind: d.kind, title: d.title, source: d.source, diffs: d.diffs, todos: d.todos, ts });
        }
      }
      const u = r.usageMetadata;
      if (u) b.addUsage({ inputTokens: num(u.promptTokenCount) ?? 0, outputTokens: num(u.candidatesTokenCount) ?? 0, cachedTokens: num(u.cachedContentTokenCount) || undefined, reasoningTokens: num(u.thoughtsTokenCount) || undefined });
    } else if (r.type === 'tool_result') {
      const res = r.toolCallResult ?? {};
      for (const p of parts) {
        const fr = p?.functionResponse;
        if (!fr) continue;
        const callId = String(fr.id ?? res.callId ?? '');
        if (!b.calls.has(callId)) continue;
        const resp = fr.response ?? {};
        const output = typeof resp.output === 'string' ? resp.output : typeof resp.error === 'string' ? resp.error : JSON.stringify(resp);
        const rd = res.resultDisplay;
        const failed = res.status === 'error' || !!res.error || typeof resp.error === 'string';
        genericResult(b, callId, output, failed, ts, { display: typeof rd === 'string' ? rd : output });
      }
    } else if (r.type === 'system' && /compress|compact/.test(String(r.subtype ?? ''))) b.compaction(str(r.systemPayload?.summary), ts);
  }
  const turns = b.finish();
  return { session: { source: 'qwen-code', id: '', title: '', cwd, createdAt, updatedAt: lastTs ?? createdAt ?? Date.now(), model: b.model }, nativeId: id, cwd, model: b.model, protocol: 'gemini', turns };
}

async function projectRoot(chatsDir: string): Promise<string | undefined> {
  try {
    return (await fsp.readFile(path.join(path.dirname(chatsDir), '.project_root'), 'utf8')).trim() || undefined;
  } catch {
    return undefined;
  }
}

async function chatFiles(root: string): Promise<Candidate[]> {
  const files = await walkFiles(root, (n, depth) => depth === 2 && /\.jsonl?$/.test(n), { maxDepth: 2, skipDir: (n, depth) => depth === 1 && n !== 'chats' });
  const set = new Set(files.map((f) => f.path));
  return files
    .filter((f) => !(f.path.endsWith('.json') && set.has(`${f.path}l`)))
    .map((f) => ({ ref: f.path, path: f.path, stamp: `${f.size}:${Math.floor(f.mtimeMs)}`, size: f.size, mtimeMs: f.mtimeMs }));
}

async function docMeta(cand: Candidate, label: string): Promise<SessionMeta | null> {
  const doc = geminiDocument(await fsp.readFile(cand.path, 'utf8'));
  if (!doc || !Array.isArray(doc.messages)) return null;
  const cwd = await projectRoot(path.dirname(cand.path));
  const first = doc.messages.filter((m: any) => m?.type === 'user').map((m: any) => contentText(m.content)).find((t: string) => !ignoredUser(t));
  const model = doc.messages.find((m: any) => (m?.type === 'gemini' || m?.type === 'model') && str(m.model))?.model;
  const users = doc.messages.filter((m: any) => m?.type === 'user' || m?.type === 'gemini').length;
  return { title: titleLine(str(doc.summary), 200) || titleLine(first, 80) || (cwd ? path.basename(cwd) : `${label} conversation`), preview: first?.slice(0, 240), cwd, createdAt: toMs(doc.startTime), updatedAt: toMs(doc.lastUpdated) ?? cand.mtimeMs ?? 0, messages: users, model, sizeBytes: cand.size, nativeId: str(doc.sessionId) };
}

async function loadDoc(cand: Candidate, source: string): Promise<ParsedConversation> {
  const doc = geminiDocument(await fsp.readFile(cand.path, 'utf8'));
  if (!doc) throw new Error('The session file could not be parsed.');
  return { ...parseGeminiDocument(doc, await projectRoot(path.dirname(cand.path)), source), path: cand.path };
}

export function geminiHome(env: ImportEnv): string {
  return path.join(envDir(env.env, 'GEMINI_CLI_HOME') ?? env.home, '.gemini');
}

export function qwenHome(env: ImportEnv): string {
  return envDir(env.env, 'QWEN_HOME') ?? path.join(env.home, '.qwen');
}

export const geminiImporter: Importer = {
  id: 'gemini-cli',
  label: 'Gemini CLI',
  icon: 'gemini',
  protocol: 'gemini',
  version: 1,
  locate: (env) => path.join(geminiHome(env), 'tmp'),
  discover: (env) => chatFiles(path.join(geminiHome(env), 'tmp')),
  meta: (_env, cand) => docMeta(cand, 'Gemini CLI'),
  load: (_env, cand) => loadDoc(cand, 'gemini-cli'),
};

export const qwenImporter: Importer = {
  id: 'qwen-code',
  label: 'Qwen Code',
  icon: 'qwen',
  protocol: 'gemini',
  version: 1,
  locate: (env) => qwenHome(env),
  async discover(env) {
    const home = qwenHome(env);
    const legacy = await chatFiles(path.join(home, 'tmp'));
    const records = (await walkFiles(path.join(home, 'projects'), (n, depth) => depth === 2 && n.endsWith('.jsonl'), { maxDepth: 2, skipDir: (n, depth) => depth === 1 && n !== 'chats' })).map(
      (f): Candidate => ({ ref: f.path, path: f.path, stamp: `${f.size}:${Math.floor(f.mtimeMs)}`, size: f.size, mtimeMs: f.mtimeMs, extra: { records: true } }),
    );
    return [...legacy, ...records];
  },
  async meta(_env, cand) {
    if (!cand.extra?.records) return docMeta(cand, 'Qwen Code');
    const conv = await parseQwenRecords(readLines(cand.path));
    if (!conv.turns.length) return null;
    const first = conv.turns.find((t) => t.user)?.user?.text;
    return { title: titleLine(first, 80) || 'Qwen Code conversation', preview: first?.slice(0, 240), cwd: conv.cwd, createdAt: conv.session.createdAt, updatedAt: conv.session.updatedAt, model: conv.model, sizeBytes: cand.size, nativeId: conv.nativeId };
  },
  async load(_env, cand) {
    if (!cand.extra?.records) return loadDoc(cand, 'qwen-code');
    return { ...(await parseQwenRecords(readLines(cand.path))), path: cand.path };
  },
};
