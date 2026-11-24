// Parsing logic adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// DeepSeek Harness (dsh): `$DSH_HOME/sessions/<project>/<session>/session.vN.jsonl[.zstd]` (highest N
// wins; `.zstd` files are a series of independent zstd frames appended over time). The first line
// is the session header; sub-agent sessions (`origin: subagent`) are not listed on their own.

import fsp from 'node:fs/promises';
import path from 'node:path';
import { ConvBuilder } from '../builder.ts';
import type { Candidate, ImportEnv, Importer, ParsedConversation, SessionMeta } from '../types.ts';
import { envDir, num, parseArgs, parseJson, readLines, statOrNull, str, titleLine, toMs } from '../util.ts';
import { contentParts, genericCall, genericResult, outcomeStatus } from './common.ts';

export function dshHome(env: ImportEnv): string {
  return envDir(env.env, 'DSH_HOME') ?? path.join(env.home, '.dsh');
}

const generation = (name: string): number | undefined => {
  const m = name.match(/^session\.v(\d+)\.jsonl(\.zstd)?$/);
  return m ? Number(m[1]) : undefined;
};

const isSub = (h: any): boolean => h?.origin === 'subagent' || (typeof h?.delegationDepth === 'number' && h.delegationDepth > 0);

export async function parseDshLines(lines: AsyncIterable<string>): Promise<ParsedConversation & { header?: any; title?: string }> {
  const b = new ConvBuilder();
  let header: any;
  let title: string | undefined;
  let cwd: string | undefined;
  let createdAt: number | undefined;
  let lastTs: number | undefined;
  let inTurn = false;
  const seen = new Set<string>();
  for await (const line of lines) {
    const r = parseJson<any>(line);
    if (!r || typeof r !== 'object') continue;
    if (!header) {
      if (r.type === 'session' || r.type === 'header') {
        header = r;
        cwd = str(r.cwd);
        createdAt = toMs(r.createdAt);
      }
      continue;
    }
    if (r.surfaceOp?.op === 'replace') continue;
    const ts = toMs(r.time);
    if (ts) lastTs = ts;
    const d = r.data ?? {};
    switch (r.type) {
      case 'turn/start':
        inTurn = true;
        break;
      case 'turn/end':
        inTurn = false;
        b.endTurn({ status: outcomeStatus(d.reason?.kind ?? d.reason), ts });
        break;
      case 'session/title':
        if (str(d.title)) title = d.title.trim();
        break;
      case 'working-directory/change':
        cwd = str(d.cwd) ?? cwd;
        break;
      case 'request/context':
      case 'model/selection':
        b.noteModel(str(d.model));
        break;
      case 'compaction/summary':
        b.compaction(contentParts(d.summary).text, ts);
        break;
      case 'user/message': {
        if (d.id && seen.has(d.id)) break;
        if (d.id) seen.add(d.id);
        if (d.source?.kind && d.source.kind !== 'user') break;
        const c = contentParts(d.content);
        b.user({ ts, text: c.text.trim(), images: c.images.length ? c.images : undefined }, { steer: inTurn });
        break;
      }
      case 'assistant/message': {
        const m = d.message ?? {};
        if (m.id && seen.has(m.id)) break;
        if (m.id) seen.add(m.id);
        if (str(m.source?.model)) b.noteModel(m.source.model);
        for (const p of Array.isArray(m.content) ? m.content : []) {
          if ((p?.type === 'reasoning' || p?.type === 'thinking') && typeof (p.text ?? p.thinking) === 'string') b.reasoning(p.text ?? p.thinking, ts);
          else if (p?.type === 'text' && typeof p.text === 'string') b.assistant(p.text, ts);
          else if (p?.type === 'tool-call' && p.id) genericCall(b, cwd, { callId: String(p.id), name: String(p.name ?? 'tool'), args: parseArgs(p.arguments), ts });
        }
        const u = d.usage;
        if (u) {
          const read = num(u.cacheReadTokens) ?? 0;
          const write = num(u.cacheWriteTokens) ?? 0;
          b.addUsage({ inputTokens: num(u.inputTokens) ?? 0, outputTokens: num(u.outputTokens) ?? 0, cachedTokens: read || undefined, cacheWriteTokens: write || undefined });
        }
        break;
      }
      case 'tool/result': {
        const m = d.message ?? {};
        if (m.id && seen.has(m.id)) break;
        if (m.id) seen.add(m.id);
        if (m.toolCallId) genericResult(b, String(m.toolCallId), contentParts(m.content).text, m.isError === true, ts);
        break;
      }
      default:
        break;
    }
  }
  const turns = b.finish();
  return { session: { source: 'dsh', id: '', title: title ?? '', cwd, createdAt, updatedAt: lastTs ?? createdAt ?? Date.now(), model: b.model }, nativeId: str(header?.id), cwd, model: b.model, protocol: 'openai-chat', turns, header, title };
}

export const dshImporter: Importer = {
  id: 'dsh',
  label: 'DeepSeek Harness',
  icon: 'deepseek',
  protocol: 'openai-chat',
  version: 1,
  locate: (env) => path.join(dshHome(env), 'sessions'),
  async discover(env) {
    const root = path.join(dshHome(env), 'sessions');
    const out: Candidate[] = [];
    for (const proj of await fsp.readdir(root, { withFileTypes: true }).catch(() => [])) {
      if (!proj.isDirectory()) continue;
      for (const s of await fsp.readdir(path.join(root, proj.name), { withFileTypes: true }).catch(() => [])) {
        if (!s.isDirectory()) continue;
        const dir = path.join(root, proj.name, s.name);
        const files = (await fsp.readdir(dir).catch(() => [] as string[])).filter((n) => generation(n) !== undefined).sort((a, b) => generation(b)! - generation(a)! || b.length - a.length);
        if (!files.length) continue;
        const file = path.join(dir, files[0]);
        const st = await statOrNull(file);
        if (st?.isFile()) out.push({ ref: file, path: file, stamp: `${st.size}:${Math.floor(st.mtimeMs)}`, size: st.size, mtimeMs: st.mtimeMs });
      }
    }
    return out;
  },
  async meta(_env, cand): Promise<SessionMeta | null> {
    let header: any;
    let first: string | undefined;
    let title: string | undefined;
    let model: string | undefined;
    let n = 0;
    for await (const line of readLines(cand.path)) {
      const r = parseJson<any>(line);
      if (!r) continue;
      if (!header) {
        if (r.type !== 'session' && r.type !== 'header') return null;
        header = r;
        if (isSub(r)) return null;
        continue;
      }
      if (r.type === 'session/title' && str(r.data?.title)) title = r.data.title.trim();
      if (!model && (r.type === 'request/context' || r.type === 'model/selection')) model = str(r.data?.model);
      if (!first && r.type === 'user/message' && r.surfaceOp?.op !== 'replace' && (!r.data?.source?.kind || r.data.source.kind === 'user')) first = contentParts(r.data?.content).text.trim() || undefined;
      if ((first && title && model) || ++n > 4000) break;
    }
    if (!header) return null;
    const cwd = str(header.cwd);
    return { title: titleLine(title, 200) || titleLine(first, 80) || (cwd ? path.basename(cwd) : 'DeepSeek Harness conversation'), preview: first?.slice(0, 240), cwd, createdAt: toMs(header.createdAt), updatedAt: cand.mtimeMs ?? 0, model, sizeBytes: cand.size, nativeId: str(header.id) };
  },
  async load(_env, cand) {
    const conv = await parseDshLines(readLines(cand.path));
    const { header: _h, title: _t, ...rest } = conv;
    return { ...rest, path: cand.path };
  },
};
