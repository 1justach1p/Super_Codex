// Parsing logic adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// Kimi Code: `$KIMI_CODE_HOME/sessions/<workspace>/<session>/state.json` + `agents/main/wire.jsonl`.
// The wire log carries the human projection (`agent.message.appended`, older files only
// `context.append_message`), turn boundaries, usage and compactions; `agent.switched` records
// fork the log into branches, and only the active branch is imported.

import fsp from 'node:fs/promises';
import path from 'node:path';
import { ConvBuilder } from '../builder.ts';
import type { Candidate, ImportEnv, Importer, ParsedConversation, SessionMeta } from '../types.ts';
import { envDir, num, parseArgs, parseJson, readLines, statOrNull, str, titleLine, toMs } from '../util.ts';
import { contentParts, genericCall, genericResult, outcomeStatus } from './common.ts';

export function kimiHome(env: ImportEnv): string {
  return envDir(env.env, 'KIMI_CODE_HOME') ?? path.join(env.home, '.kimi-code');
}

/** Indexes of the records on the active branch. */
export function activeRecords(records: any[]): number[] {
  const segments = new Map<string, { start: number; end: number; base?: { branch: string; line: number } }>();
  let branch = 'main';
  let start = 0;
  let base: { branch: string; line: number } | undefined;
  records.forEach((r, i) => {
    if (r?.type !== 'agent.switched' || typeof r.branch !== 'string') return;
    segments.set(branch, { start, end: i, base });
    branch = r.branch;
    base = typeof r.base?.branch === 'string' && typeof r.base?.line === 'number' ? { branch: r.base.branch, line: r.base.line } : undefined;
    start = i + 1;
  });
  segments.set(branch, { start, end: records.length, base });
  const chain: [number, number][] = [];
  let limit = records.length;
  const seen = new Set<string>();
  let cur: string | undefined = branch;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const seg = segments.get(cur);
    if (!seg) break;
    chain.push([seg.start, Math.min(seg.end, limit)]);
    if (!seg.base) break;
    limit = seg.base.line;
    cur = seg.base.branch;
  }
  const out: number[] = [];
  for (const [a, z] of chain.reverse()) for (let i = a; i < z; i++) out.push(i);
  return out;
}

export async function parseKimiLines(lines: AsyncIterable<string>, cwd?: string): Promise<ParsedConversation> {
  const records: any[] = [];
  for await (const l of lines) records.push(l.trim() ? (parseJson(l) ?? null) : null);
  const active = activeRecords(records);
  const hasHuman = active.some((i) => records[i]?.type === 'agent.message.appended' || records[i]?.type === 'human.agent.message.appended');
  // Per call id, in log order: ids such as `Bash:0` can repeat across messages.
  const toolInfo = new Map<string, { isError?: boolean; durationMs?: number }[]>();
  for (const i of active) {
    const r = records[i];
    if (r?.type === 'context.append_loop_event' && r.event?.type === 'tool.result' && r.event.toolCallId) {
      const list = toolInfo.get(r.event.toolCallId) ?? [];
      list.push({ isError: !!r.event.result?.isError, durationMs: num(r.event.result?.durationMs) });
      toolInfo.set(r.event.toolCallId, list);
    }
  }
  const b = new ConvBuilder();
  let inTurn = false;
  let createdAt: number | undefined;
  let lastTs: number | undefined;
  for (const i of active) {
    const r = records[i];
    if (!r || typeof r !== 'object') continue;
    const ts = toMs(r.time);
    if (ts) {
      createdAt ??= ts;
      lastTs = ts;
    }
    switch (r.type) {
      case 'llm.request':
        if (r.kind !== 'compaction' && str(r.model)) b.noteModel(r.model);
        continue;
      case 'agent.turn.started':
        inTurn = true;
        continue;
      case 'agent.turn.ended':
        inTurn = false;
        b.endTurn({ status: outcomeStatus(r.outcome), ts });
        continue;
      case 'turn.ended': {
        const t = b.turns[b.turns.length - 1];
        if (t && typeof r.durationMs === 'number') t.durationMs = r.durationMs;
        if (t && r.reason && !t.status) t.status = outcomeStatus(r.reason);
        continue;
      }
      case 'usage.record': {
        const u = r.usage ?? {};
        const read = num(u.inputCacheRead) ?? 0;
        const write = num(u.inputCacheCreation) ?? 0;
        b.addUsage({ inputTokens: (num(u.inputOther) ?? 0) + read + write, outputTokens: num(u.output) ?? 0, cachedTokens: read || undefined, cacheWriteTokens: write || undefined });
        continue;
      }
      case 'context.apply_compaction':
        b.compaction(str(r.summary) ?? str(r.contextSummary), ts);
        continue;
      default:
        break;
    }
    let raw: any;
    let meta: any = {};
    if (hasHuman && (r.type === 'agent.message.appended' || r.type === 'human.agent.message.appended')) {
      raw = r.message?.message;
      meta = r.message?.meta ?? {};
    } else if (!hasHuman && r.type === 'context.append_message') raw = r.message;
    if (!raw || typeof raw !== 'object') continue;
    const origin = meta.origin?.kind ?? raw.origin?.kind;
    if (raw.role === 'user') {
      if ((meta.source && meta.source !== 'input') || (origin && origin !== 'user')) continue;
      const c = contentParts(raw.content);
      if (!c.text.trim() && !c.images.length) continue;
      b.user({ ts, text: c.text.trim(), images: c.images.length ? c.images : undefined }, { steer: inTurn });
    } else if (raw.role === 'assistant') {
      if (str(meta.model?.model) && meta.model.model !== 'agent-loop' && !b.model) b.noteModel(meta.model.model);
      for (const p of Array.isArray(raw.content) ? raw.content : []) {
        if (p?.type === 'think' && typeof p.think === 'string') b.reasoning(p.think, ts);
        else if (p?.type === 'text' && typeof p.text === 'string') b.assistant(p.text, ts);
      }
      for (const call of Array.isArray(raw.toolCalls) ? raw.toolCalls : []) {
        if (!call?.id) continue;
        genericCall(b, cwd, { callId: String(call.id), name: String(call.name ?? call.function?.name ?? 'tool'), args: parseArgs(call.arguments ?? call.function?.arguments), ts });
      }
    } else if (raw.role === 'tool' && raw.toolCallId) {
      const info = toolInfo.get(raw.toolCallId)?.shift() ?? {};
      genericResult(b, String(raw.toolCallId), contentParts(raw.content).text, !!info.isError, ts, { durationMs: info.durationMs });
    }
  }
  const turns = b.finish();
  return { session: { source: 'kimi-code', id: '', title: '', cwd, createdAt, updatedAt: lastTs ?? createdAt ?? Date.now(), model: b.model }, cwd, model: b.model, protocol: 'openai-chat', turns };
}

async function readState(dir: string): Promise<any | undefined> {
  for (const f of ['state.json', path.join('session-meta', 'state.json')]) {
    try {
      return JSON.parse(await fsp.readFile(path.join(dir, f), 'utf8'));
    } catch {
      /* try the next layout */
    }
  }
  return undefined;
}

export const kimiImporter: Importer = {
  id: 'kimi-code',
  label: 'Kimi Code',
  icon: 'kimi',
  protocol: 'openai-chat',
  version: 1,
  locate: (env) => path.join(kimiHome(env), 'sessions'),
  async discover(env) {
    const root = path.join(kimiHome(env), 'sessions');
    const out: Candidate[] = [];
    for (const ws of await fsp.readdir(root, { withFileTypes: true }).catch(() => [])) {
      if (!ws.isDirectory()) continue;
      for (const s of await fsp.readdir(path.join(root, ws.name), { withFileTypes: true }).catch(() => [])) {
        if (!s.isDirectory()) continue;
        const dir = path.join(root, ws.name, s.name);
        const wire = path.join(dir, 'agents', 'main', 'wire.jsonl');
        const st = await statOrNull(wire);
        if (!st?.isFile()) continue;
        const state = (await statOrNull(path.join(dir, 'state.json'))) ?? (await statOrNull(path.join(dir, 'session-meta', 'state.json')));
        out.push({ ref: dir, path: wire, stamp: `${st.size}:${Math.floor(st.mtimeMs)}:${Math.floor(state?.mtimeMs ?? 0)}`, size: st.size, mtimeMs: Math.max(st.mtimeMs, state?.mtimeMs ?? 0), extra: { dir, id: s.name } });
      }
    }
    return out;
  },
  async meta(_env, cand): Promise<SessionMeta | null> {
    const state = await readState(String(cand.extra?.dir ?? path.dirname(path.dirname(path.dirname(cand.path)))));
    if (!state) return null;
    if (state.custom?.session_kind === 'child') return null;
    const cwd = str(state.cwd) ?? str(state.workDir) ?? str(state.custom?.cwd);
    const prompt = str(state.lastPrompt);
    return {
      title: titleLine(str(state.title), 200) || titleLine(prompt, 80) || (cwd ? path.basename(cwd) : 'Kimi Code conversation'),
      preview: prompt ? prompt.slice(0, 240) : undefined,
      cwd,
      createdAt: toMs(state.createdAt),
      updatedAt: toMs(state.updatedAt) ?? cand.mtimeMs ?? 0,
      archived: state.archived === true || undefined,
      sizeBytes: cand.size,
      nativeId: String(cand.extra?.id ?? state.id ?? ''),
    };
  },
  async load(env, cand) {
    const meta = await kimiImporter.meta(env, cand);
    const conv = await parseKimiLines(readLines(cand.path), meta?.cwd);
    return { ...conv, nativeId: meta?.nativeId, path: cand.path };
  },
};
