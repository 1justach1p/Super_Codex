// Parsing logic adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// Grok Build: `~/.grok/sessions/**/<session>/summary.json` + `chat_history.jsonl` (OpenAI-shaped
// records: `type` system / user / assistant / tool / reasoning, `tool_calls`, `tool_call_id`).

import fsp from 'node:fs/promises';
import path from 'node:path';
import { ConvBuilder } from '../builder.ts';
import type { Candidate, ImportEnv, Importer, ParsedConversation, SessionMeta } from '../types.ts';
import { contentText, envDir, parseArgs, parseJson, readLines, statOrNull, str, titleLine, toMs, walkFiles } from '../util.ts';
import { genericCall, genericResult } from './common.ts';

export function grokHome(env: ImportEnv): string {
  return envDir(env.env, 'GROK_HOME') ?? path.join(env.home, '.grok');
}

export async function parseOpenAiLog(lines: AsyncIterable<string>, cwd: string | undefined, source: string): Promise<ParsedConversation> {
  const b = new ConvBuilder();
  let createdAt: number | undefined;
  let lastTs: number | undefined;
  for await (const line of lines) {
    const r = parseJson<any>(line);
    if (!r || typeof r !== 'object') continue;
    const role = r.type ?? r.role;
    const ts = toMs(r.timestamp ?? r.ts);
    if (ts) {
      createdAt ??= ts;
      lastTs = ts;
    }
    const text = contentText(r.content);
    if (role === 'user') b.user({ ts, text: text.trim() });
    else if (role === 'assistant') {
      if (str(r.model)) b.noteModel(r.model);
      b.assistant(text, ts);
      for (const c of Array.isArray(r.tool_calls) ? r.tool_calls : []) {
        if (!c) continue;
        genericCall(b, cwd, { callId: String(c.id ?? ''), name: String(c.function?.name ?? c.name ?? 'tool'), args: parseArgs(c.function?.arguments ?? c.arguments), ts });
      }
    } else if (role === 'tool') {
      const id = str(r.tool_call_id) ?? str(r.call_id);
      if (id) genericResult(b, id, text, r.is_error === true, ts);
    }
  }
  const turns = b.finish();
  return { session: { source, id: '', title: '', cwd, createdAt, updatedAt: lastTs ?? createdAt ?? Date.now(), model: b.model }, cwd, model: b.model, protocol: 'openai-chat', turns };
}

export const grokImporter: Importer = {
  id: 'grok-build',
  label: 'Grok Build',
  icon: 'grok',
  protocol: 'openai-chat',
  version: 1,
  locate: (env) => path.join(grokHome(env), 'sessions'),
  async discover(env) {
    const out: Candidate[] = [];
    for (const [dir, archived] of [['sessions', false], ['archived_sessions', true]] as const) {
      for (const f of await walkFiles(path.join(grokHome(env), dir), (n) => n === 'summary.json', { maxDepth: 4 })) {
        const chat = path.join(path.dirname(f.path), 'chat_history.jsonl');
        const st = await statOrNull(chat);
        if (!st?.isFile()) continue;
        out.push({ ref: f.path, path: chat, stamp: `${st.size}:${Math.floor(st.mtimeMs)}:${Math.floor(f.mtimeMs)}`, size: st.size, mtimeMs: Math.max(st.mtimeMs, f.mtimeMs), archived, extra: { summary: f.path } });
      }
    }
    return out;
  },
  async meta(_env, cand): Promise<SessionMeta | null> {
    const s = parseJson<any>(await fsp.readFile(String(cand.extra?.summary), 'utf8'));
    if (!s?.info?.id) return null;
    const cwd = str(s.info.cwd);
    return { title: titleLine(str(s.generated_title) ?? str(s.session_summary), 200) || (cwd ? path.basename(cwd) : 'Grok Build conversation'), preview: str(s.session_summary)?.slice(0, 240), cwd, createdAt: toMs(s.created_at), updatedAt: toMs(s.last_active_at ?? s.updated_at) ?? cand.mtimeMs ?? 0, archived: cand.archived || undefined, sizeBytes: cand.size, nativeId: String(s.info.id) };
  },
  async load(env, cand) {
    const meta = await grokImporter.meta(env, cand);
    return { ...(await parseOpenAiLog(readLines(cand.path), meta?.cwd, 'grok-build')), nativeId: meta?.nativeId, path: cand.path };
  },
};
