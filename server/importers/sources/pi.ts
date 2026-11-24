// Parsing logic adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// Pi coding agent: `$PI_CODING_AGENT_DIR/sessions/<project>/<ts>_<id>.jsonl` (default
// `~/.pi/agent`), or the flat folder named by `PI_CODING_AGENT_SESSION_DIR`. The first line is the
// session header; entries form a tree through `id` / `parentId` (version ≥ 2) and only the branch
// leading to the latest entry is imported. Child sessions live in `<session>/` subfolders.

import path from 'node:path';
import { ConvBuilder } from '../builder.ts';
import type { Candidate, ImportEnv, Importer, ParsedConversation, SessionMeta } from '../types.ts';
import { envDir, headLines, num, parseArgs, parseJson, readLines, str, titleLine, toMs, walkFiles } from '../util.ts';
import { contentParts, genericCall, genericResult } from './common.ts';

export function piRoot(env: ImportEnv): { root: string; flat: boolean } {
  const custom = envDir(env.env, 'PI_CODING_AGENT_SESSION_DIR');
  if (custom && path.isAbsolute(custom)) return { root: custom, flat: true };
  return { root: path.join(envDir(env.env, 'PI_CODING_AGENT_DIR') ?? path.join(env.home, '.pi', 'agent'), 'sessions'), flat: false };
}

export async function parsePiLines(lines: AsyncIterable<string>): Promise<ParsedConversation & { name?: string }> {
  let header: any;
  const entries: any[] = [];
  for await (const line of lines) {
    const v = parseJson<any>(line);
    if (!v || typeof v !== 'object') continue;
    if (!header) {
      if (v.type === 'session') header = v;
      continue;
    }
    entries.push(v);
  }
  const version = num(header?.version) ?? 1;
  let active: Set<any> | undefined;
  if (version >= 2) {
    const byId = new Map<string, any>();
    for (const e of entries) if (typeof e.id === 'string') byId.set(e.id, e);
    const last = [...entries].reverse().find((e) => typeof e.id === 'string');
    active = new Set();
    let cur = last;
    while (cur && !active.has(cur)) {
      active.add(cur);
      cur = typeof cur.parentId === 'string' ? byId.get(cur.parentId) : undefined;
    }
  }
  const b = new ConvBuilder();
  const cwd = str(header?.cwd);
  let name: string | undefined;
  let lastTs: number | undefined;
  for (const e of entries) {
    if (e.type === 'session_info' && str(e.name)) name = e.name.trim();
    if (active && !active.has(e)) continue;
    const ts = toMs(e.message?.timestamp) ?? toMs(e.timestamp);
    if (ts) lastTs = ts;
    switch (e.type) {
      case 'model_change':
        b.noteModel(str(e.modelId) ?? str(e.model));
        continue;
      case 'compaction':
      case 'branch_summary':
        b.compaction(str(e.summary), ts);
        continue;
      case 'message':
        break;
      default:
        continue;
    }
    const m = e.message ?? {};
    switch (m.role) {
      case 'user': {
        const c = contentParts(m.content);
        b.user({ ts, text: c.text.trim(), images: c.images.length ? c.images : undefined });
        break;
      }
      case 'assistant': {
        if (str(m.model)) b.noteModel(m.model);
        const content = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : Array.isArray(m.content) ? m.content : [];
        for (const p of content) {
          if (p?.type === 'thinking' && typeof p.thinking === 'string') b.reasoning(p.thinking, ts);
          else if (p?.type === 'text' && typeof p.text === 'string') b.assistant(p.text, ts);
          else if (p?.type === 'toolCall' && p.id) genericCall(b, cwd, { callId: String(p.id), name: String(p.name ?? 'tool'), args: parseArgs(p.arguments), ts });
        }
        const u = m.usage;
        if (u) {
          const read = num(u.cacheRead) ?? 0;
          const write = num(u.cacheWrite) ?? 0;
          b.addUsage({ inputTokens: (num(u.input) ?? 0) + read + write, outputTokens: num(u.output) ?? 0, cachedTokens: read || undefined, cacheWriteTokens: write || undefined, costUsd: num(u.cost?.total) || undefined });
        }
        if (m.stopReason === 'aborted') b.mark('interrupted');
        else if (m.stopReason === 'error') {
          if (str(m.errorMessage)) b.notice('error', m.errorMessage, ts);
          b.mark('failed', str(m.errorMessage));
        }
        break;
      }
      case 'toolResult':
        if (m.toolCallId) genericResult(b, String(m.toolCallId), contentParts(m.content).text, m.isError === true, ts);
        break;
      case 'bashExecution':
        b.row({ name: 'bash', kind: 'shell', title: String(m.command ?? ''), args: { command: m.command }, display: String(m.output ?? ''), exitCode: num(m.exitCode), status: num(m.exitCode) ? 'failed' : 'completed', ts });
        break;
      case 'branchSummary':
      case 'compactionSummary':
        b.compaction(str(m.summary), ts);
        break;
      default:
        break;
    }
  }
  const turns = b.finish();
  const createdAt = toMs(header?.timestamp);
  return { session: { source: 'pi', id: '', title: name ?? '', cwd, createdAt, updatedAt: lastTs ?? createdAt ?? Date.now(), model: b.model }, nativeId: str(header?.id), cwd, model: b.model, protocol: 'openai-chat', turns, name };
}

export const piImporter: Importer = {
  id: 'pi',
  label: 'Pi',
  icon: 'pi',
  protocol: 'openai-chat',
  version: 1,
  locate: (env) => piRoot(env).root,
  async discover(env) {
    const { root, flat } = piRoot(env);
    const files = await walkFiles(root, (n, depth) => n.endsWith('.jsonl') && depth === (flat ? 0 : 1), { maxDepth: flat ? 0 : 1 });
    return files.map((f): Candidate => ({ ref: f.path, path: f.path, stamp: `${f.size}:${Math.floor(f.mtimeMs)}`, size: f.size, mtimeMs: f.mtimeMs }));
  },
  async meta(_env, cand): Promise<SessionMeta | null> {
    const lines = await headLines(cand.path, 400);
    const header = parseJson<any>(lines[0] ?? '');
    if (header?.type !== 'session') return null;
    let name: string | undefined;
    let first: string | undefined;
    let model: string | undefined;
    for (const l of lines.slice(1)) {
      const v = parseJson<any>(l);
      if (!v) continue;
      if (v.type === 'session_info' && str(v.name)) name = v.name.trim();
      if (v.type === 'model_change') model ??= str(v.modelId);
      if (!first && v.type === 'message' && v.message?.role === 'user') first = contentParts(v.message.content).text.trim() || undefined;
    }
    const cwd = str(header.cwd);
    return { title: titleLine(name, 200) || titleLine(first, 80) || (cwd ? path.basename(cwd) : 'Pi conversation'), preview: first?.slice(0, 240), cwd, createdAt: toMs(header.timestamp), updatedAt: cand.mtimeMs ?? 0, model, sizeBytes: cand.size, nativeId: str(header.id) };
  },
  async load(_env, cand) {
    const conv = await parsePiLines(readLines(cand.path));
    const { name: _n, ...rest } = conv;
    return { ...rest, path: cand.path };
  },
};
