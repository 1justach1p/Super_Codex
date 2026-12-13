// Parsing logic adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// GitHub Copilot CLI: `$COPILOT_HOME/session-state/<id>/events.jsonl` (+ `workspace.yaml`).
// Events: session.start, user.message, assistant.message (with toolRequests),
// tool.execution_complete, session.compaction_complete, session.usage_record. Sub-agent activity
// carries `parentToolCallId` and stays out of the main transcript.

import fsp from 'node:fs/promises';
import path from 'node:path';
import { ConvBuilder } from '../builder.ts';
import type { Candidate, ImportEnv, Importer, ParsedConversation, SessionMeta } from '../types.ts';
import { contentText, envDir, headLines, num, parseArgs, parseJson, readLines, statOrNull, str, titleLine, toMs } from '../util.ts';
import { flatYaml, genericCall, genericResult } from './common.ts';

export function copilotHome(env: ImportEnv): string {
  return envDir(env.env, 'COPILOT_HOME') ?? path.join(env.home, '.copilot');
}

export async function parseCopilotLines(lines: AsyncIterable<string>, cwd?: string): Promise<ParsedConversation> {
  const b = new ConvBuilder();
  let createdAt: number | undefined;
  let lastTs: number | undefined;
  let id: string | undefined;
  for await (const line of lines) {
    const e = parseJson<any>(line);
    if (!e || typeof e !== 'object') continue;
    const d = e.data ?? {};
    if (d.parentToolCallId) continue;
    const ts = toMs(e.timestamp);
    if (ts) {
      createdAt ??= ts;
      lastTs = ts;
    }
    switch (e.type) {
      case 'session.start':
        id ??= str(d.sessionId);
        cwd ??= str(d.context?.cwd);
        createdAt = toMs(d.startTime) ?? createdAt;
        break;
      case 'user.message': {
        const text = typeof d.content === 'string' ? d.content : contentText(d.content);
        b.user({ ts, text: text.trim() });
        break;
      }
      case 'session.usage_record': {
        const u = d.usage ?? {};
        b.addUsage({ inputTokens: num(u.inputTokens) ?? 0, outputTokens: num(u.outputTokens) ?? 0, cachedTokens: num(u.cacheReadTokens) || undefined, cacheWriteTokens: num(u.cacheWriteTokens) || undefined });
        if (str(u.model)) b.noteModel(u.model);
        break;
      }
      case 'assistant.message':
        if (str(d.model)) b.noteModel(d.model);
        if (str(d.reasoningText)) b.reasoning(d.reasoningText, ts);
        if (typeof d.content === 'string') b.assistant(d.content, ts);
        for (const call of Array.isArray(d.toolRequests) ? d.toolRequests : []) {
          if (!call?.toolCallId || call.name === 'report_intent') continue;
          genericCall(b, cwd, { callId: String(call.toolCallId), name: String(call.name ?? 'tool'), args: parseArgs(call.arguments), ts });
        }
        break;
      case 'tool.execution_complete': {
        const callId = str(d.toolCallId);
        if (!callId || !b.calls.has(callId)) break;
        const ok = d.success !== false;
        const text = ok ? contentText(d.result?.content ?? d.result?.detailedContent ?? '') : String(d.error?.message ?? 'The tool failed.');
        genericResult(b, callId, text, !ok, ts);
        break;
      }
      case 'session.compaction_complete':
        b.compaction(str(d.summaryContent), ts);
        break;
      case 'abort':
      case 'session.abort':
        b.mark('interrupted');
        break;
      default:
        break;
    }
  }
  const turns = b.finish();
  return { session: { source: 'copilot-cli', id: '', title: '', cwd, createdAt, updatedAt: lastTs ?? createdAt ?? Date.now(), model: b.model }, nativeId: id, cwd, model: b.model, protocol: 'openai-chat', turns };
}

async function workspace(dir: string): Promise<Record<string, string>> {
  try {
    return flatYaml(await fsp.readFile(path.join(dir, 'workspace.yaml'), 'utf8'));
  } catch {
    return {};
  }
}

export const copilotImporter: Importer = {
  id: 'copilot-cli',
  label: 'Copilot CLI',
  icon: 'github',
  protocol: 'openai-chat',
  version: 2,
  locate: (env) => path.join(copilotHome(env), 'session-state'),
  async discover(env) {
    const root = path.join(copilotHome(env), 'session-state');
    const out: Candidate[] = [];
    for (const e of await fsp.readdir(root, { withFileTypes: true }).catch(() => [])) {
      if (!e.isDirectory()) continue;
      const file = path.join(root, e.name, 'events.jsonl');
      const st = await statOrNull(file);
      if (!st?.isFile()) continue;
      const yaml = await statOrNull(path.join(root, e.name, 'workspace.yaml'));
      const stamp = `${st.size}:${st.mtimeMs}|${yaml ? `${yaml.size}:${yaml.mtimeMs}:${yaml.ctimeMs}` : '-'}`;
      out.push({ ref: file, path: file, stamp, size: st.size, mtimeMs: st.mtimeMs });
    }
    return out;
  },
  async meta(_env, cand): Promise<SessionMeta | null> {
    const dir = path.dirname(cand.path);
    const ws = await workspace(dir);
    let id: string | undefined = ws.id;
    let cwd: string | undefined = ws.cwd;
    let createdAt = toMs(ws.created_at);
    let first: string | undefined;
    for (const line of await headLines(cand.path, 80)) {
      const e = parseJson<any>(line);
      if (!e) continue;
      if (e.type === 'session.start') {
        id ??= str(e.data?.sessionId);
        cwd ??= str(e.data?.context?.cwd);
        createdAt ??= toMs(e.data?.startTime);
      } else if (!first && e.type === 'user.message' && !e.data?.parentToolCallId && str(e.data?.content)) first = e.data.content.trim();
    }
    return { title: titleLine(ws.name, 200) || titleLine(first, 80) || (cwd ? path.basename(cwd) : 'Copilot CLI conversation'), preview: (ws.summary ?? first)?.slice(0, 240), cwd, createdAt, updatedAt: toMs(ws.updated_at) ?? cand.mtimeMs ?? 0, sizeBytes: cand.size, nativeId: id ?? path.basename(dir) };
  },
  async load(env, cand) {
    const meta = await copilotImporter.meta(env, cand);
    const conv = await parseCopilotLines(readLines(cand.path), meta?.cwd);
    return { ...conv, nativeId: conv.nativeId ?? meta?.nativeId, path: cand.path };
  },
};
