// Parsing logic adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// Claude Code transcripts: `$CLAUDE_CONFIG_DIR/projects/<slug>/<session-uuid>.jsonl`. Records form
// a tree through `parentUuid`; the active branch is followed back from the last record, with the
// parallel-tool siblings Claude Code writes off the main path folded back in. Sub-agent logs
// (`<uuid>/subagents/agent-*.jsonl`, `isSidechain`) are not listed on their own: the Task call
// that started them shows their result.

import path from 'node:path';
import type { UsageInfo } from '../../../shared/types.ts';
import { diffsFor, resultText } from '../../engines/claude/mapper.ts';
import { oneLine } from '../../util.ts';
import { ConvBuilder } from '../builder.ts';
import { describeClaude, parseTodos } from '../describe.ts';
import type { Candidate, ImportEnv, Importer, NImage, NUser, ParsedConversation, SessionMeta } from '../types.ts';
import { envDir, headLines, isWrappedInTag, parseJson, readLines, str, stripReminders, tailLines, titleLine, toMs, walkFiles } from '../util.ts';

const NO_CHAIN = new Set(['api-request-blob', 'api-request', 'api-request-shape', 'file-history-snapshot', 'file-history-delta', 'atis-latch', 'queue-operation', 'cost-state', 'tools-used', 'mode', 'agent-name', 'last-prompt', 'session-owner', 'permission-mode', 'fork-context-ref', 'summary']);
const SHELL_NOTE = /\n?Shell cwd was reset to [^\n]*/g;

export function claudeHome(env: ImportEnv): string {
  return envDir(env.env, 'CLAUDE_CONFIG_DIR') ?? path.join(env.home, '.claude');
}

const tag = (text: string, name: string): string | undefined => text.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1];

/** The user-typed text of a user record ('' when it is harness plumbing). */
export function claudeUserText(text: string): string {
  const t = stripReminders(text);
  if (!t) return '';
  if (/^\[Request interrupted by user/.test(t)) return '';
  if (t.startsWith('<command-name>') || t.startsWith('<command-message>') || t.includes('<local-command-caveat>') || t.startsWith('<local-command-std')) return '';
  if (t.startsWith('<bash-') || isWrappedInTag(t)) return '';
  return t;
}

function usageOf(u: any): Partial<UsageInfo> & { context: number } {
  const cacheRead = u?.cache_read_input_tokens ?? 0;
  const cacheWrite = u?.cache_creation_input_tokens ?? 0;
  const input = (u?.input_tokens ?? 0) + cacheRead + cacheWrite;
  const output = u?.output_tokens ?? 0;
  return { inputTokens: input, outputTokens: output, cachedTokens: cacheRead || undefined, cacheWriteTokens: cacheWrite || undefined, context: input + output };
}

interface Rec {
  type?: string;
  uuid?: string;
  parentUuid?: string | null;
  logicalParentUuid?: string | null;
  [k: string]: any;
}

/** Records on the active branch (see the file comment). */
function activeSet(recs: Rec[]): Set<string> {
  const byId = new Map<string, Rec>();
  for (const r of recs) if (r.uuid) byId.set(r.uuid, r);
  // Older transcripts interleave sub-agent (sidechain) records: the leaf is the last main-chain record.
  const last = [...recs].reverse().find((r) => r.uuid && !r.isSidechain && (r.type === 'user' || r.type === 'assistant' || r.type === 'system'));
  const keep = new Set<string>();
  let cur = last;
  while (cur?.uuid && !keep.has(cur.uuid)) {
    keep.add(cur.uuid);
    const p = cur.parentUuid ?? cur.logicalParentUuid;
    cur = p ? byId.get(p) : undefined;
  }
  const msgIds = new Set<string>();
  for (const r of recs) if (r.type === 'assistant' && r.uuid && keep.has(r.uuid) && r.message?.id) msgIds.add(r.message.id);
  for (const r of recs) if (r.type === 'assistant' && r.uuid && !keep.has(r.uuid) && r.message?.id && msgIds.has(r.message.id)) keep.add(r.uuid);
  const uses = new Set<string>();
  for (const r of recs) if (r.type === 'assistant' && r.uuid && keep.has(r.uuid)) for (const b of r.message?.content ?? []) if (b?.type === 'tool_use') uses.add(b.id);
  for (const r of recs) {
    if (r.type !== 'user' || !r.uuid || keep.has(r.uuid)) continue;
    const c = r.message?.content;
    if (Array.isArray(c) && c.length && c.every((b: any) => b?.type === 'tool_result' && uses.has(b.tool_use_id))) keep.add(r.uuid);
  }
  return keep;
}

export async function parseClaudeLines(lines: AsyncIterable<string>): Promise<ParsedConversation & { customTitle?: string }> {
  const recs: Rec[] = [];
  let n = 0;
  for await (const line of lines) {
    if (!line || line.length < 2) continue;
    if (line.startsWith('{"type":"')) {
      const t = line.slice(9, line.indexOf('"', 9));
      if (NO_CHAIN.has(t)) continue;
    }
    const o = parseJson<Rec>(line);
    if (!o || typeof o !== 'object') continue;
    if (o.type === 'attachment' || o.type === 'progress') recs.push({ type: o.type, uuid: o.uuid, parentUuid: o.parentUuid, logicalParentUuid: o.logicalParentUuid });
    else if (o.type && NO_CHAIN.has(o.type)) continue;
    else recs.push(o);
    if (++n % 2000 === 0) await new Promise((r) => setImmediate(r));
  }
  const keep = activeSet(recs);
  const b = new ConvBuilder();
  let cwd: string | undefined;
  let relocated: string | undefined;
  let nativeId: string | undefined;
  let customTitle: string | undefined;
  let createdAt: number | undefined;
  let lastTs: number | undefined;
  let pendingFail: string | undefined;
  let bashRow: ReturnType<ConvBuilder['row']> | undefined;
  /** The slash command that opened the running turn, waiting for its expanded prompt. */
  let command: NUser | undefined;
  const usageSeen = new Set<string>();

  const newTurn = (): void => {
    if (pendingFail && b.cur) b.mark('failed', pendingFail);
    pendingFail = undefined;
  };

  const handleText = (raw: string, ts: number | undefined, steer: boolean, images: NImage[] = []): void => {
    const t = stripReminders(raw);
    if (/^\[Request interrupted by user/.test(t)) {
      if (b.cur) b.mark('interrupted');
      return;
    }
    if (t.startsWith('<command-name>') || t.startsWith('<command-message>')) {
      const name = (tag(t, 'command-name') ?? tag(t, 'command-message') ?? '').trim();
      const args = (tag(t, 'command-args') ?? '').trim();
      if (!name) return;
      const shown = `${name.startsWith('/') ? name : `/${name}`}${args ? ` ${args}` : ''}`;
      if (steer) {
        b.notice('info', shown, ts, 'SLASH_COMMAND');
        return;
      }
      // Typed by the user, so it starts a turn. A local command stays out of the model history; for a
      // prompt command the expanded text (the following `isMeta` record) is what the model saw.
      newTurn();
      command = { ts, text: shown, local: true };
      b.user(command);
      return;
    }
    const out = tag(t, 'local-command-stdout') ?? tag(t, 'local-command-stderr');
    if (out !== undefined) {
      if (out.trim()) b.notice('info', out.trim(), ts, 'LOCAL_COMMAND');
      return;
    }
    const bashIn = tag(t, 'bash-input');
    if (bashIn !== undefined) {
      bashRow = b.row({ name: 'Bash', kind: 'shell', title: oneLine(bashIn, 400), args: { command: bashIn }, status: 'completed', ts });
      return;
    }
    const so = tag(t, 'bash-stdout');
    const se = tag(t, 'bash-stderr');
    if (so !== undefined || se !== undefined) {
      if (bashRow) bashRow.display = [so, se].filter((x) => x && x.trim()).join('\n');
      return;
    }
    const text = claudeUserText(t);
    if (!text && !images.length) return;
    if (!steer) newTurn();
    b.user({ ts, text, images: images.length ? images : undefined }, { steer });
  };

  for (const r of recs) {
    if (r.type === 'custom-title') {
      if (str(r.customTitle)) customTitle = r.customTitle.trim();
      continue;
    }
    if (r.type === 'relocated') {
      if (str(r.relocatedCwd)) relocated = r.relocatedCwd.trim();
      continue;
    }
    if (r.type !== 'user' && r.type !== 'assistant' && r.type !== 'system') continue;
    if (!r.uuid || !keep.has(r.uuid) || r.isSidechain) continue;
    cwd ??= str(r.cwd);
    nativeId ??= str(r.sessionId);
    const ts = toMs(r.timestamp);
    if (ts) {
      createdAt ??= ts;
      lastTs = ts;
    }
    if (r.type === 'system') {
      switch (r.subtype) {
        case 'compact_boundary':
          b.compaction(undefined, ts, r.compactMetadata?.trigger !== 'manual');
          break;
        case 'local_command':
          if (typeof r.content === 'string') handleText(r.content, ts, false);
          break;
        case 'api_error':
          break; // retries are noise once the turn went on
        case 'informational':
          if (str(r.content)) b.notice(r.level === 'warning' ? 'warn' : 'info', stripReminders(r.content), ts);
          break;
        case 'model_refusal_fallback':
        case 'model_refusal_no_fallback':
          if (str(r.content)) b.notice('warn', r.content.trim(), ts, 'REFUSAL');
          break;
        case 'turn_duration':
          if (b.cur && typeof r.durationMs === 'number') b.cur.durationMs = r.durationMs;
          break;
        default:
          break;
      }
      continue;
    }
    const msg = r.message;
    if (!msg) continue;
    if (r.type === 'user') {
      if (r.isCompactSummary) {
        const summary = typeof msg.content === 'string' ? msg.content : resultText(msg.content);
        b.compaction(stripReminders(summary), ts);
        continue;
      }
      if (r.isMeta) {
        if (command && b.cur?.user === command && !b.cur.events.length) {
          const mc = msg.content;
          const text = claudeUserText(typeof mc === 'string' ? mc : Array.isArray(mc) ? mc.filter((x: any) => x?.type === 'text' && typeof x.text === 'string').map((x: any) => x.text).join('\n') : '');
          if (text && !/^Caveat: /.test(text)) {
            command.historyText = text;
            command.local = false;
          }
        }
        continue;
      }
      const c = msg.content;
      if (typeof c === 'string') {
        handleText(c, ts, false);
        continue;
      }
      if (!Array.isArray(c)) continue;
      let hadResult = false;
      const texts: string[] = [];
      const images: NImage[] = [];
      for (const blk of c) {
        if (!blk || typeof blk !== 'object') continue;
        if (blk.type === 'tool_result' && blk.tool_use_id) {
          hadResult = true;
          const callId = b.resolveId(blk.tool_use_id);
          const tool = callId === undefined ? undefined : b.calls.get(callId);
          if (!tool || callId === undefined) continue;
          const s = r.toolUseResult && typeof r.toolUseResult === 'object' ? r.toolUseResult : undefined;
          const failed = !!blk.is_error;
          const text = resultText(blk.content);
          let display = text;
          let exitCode: number | undefined;
          if (tool.name === 'Bash') {
            if (!failed && s && (typeof s.stdout === 'string' || typeof s.stderr === 'string')) display = [s.stdout, s.stderr].filter((x: unknown) => typeof x === 'string' && x.trim()).join('\n');
            display = display.replace(SHELL_NOTE, '').replace(/\s+$/, '');
            const m = failed ? text.match(/^Exit code (\d+)/) : null;
            exitCode = m ? Number(m[1]) : failed || s?.interrupted || s?.backgroundTaskId ? undefined : 0;
          }
          if (tool.name === 'ExitPlanMode' && typeof tool.args?.plan === 'string' && !failed) display = tool.args.plan as string;
          const declined = failed && /doesn't want to proceed|was rejected|declined|denied|not permitted/i.test(text);
          const diffs = failed ? undefined : diffsFor(tool.name, tool.args, s);
          const todos = tool.name === 'TodoWrite' && !failed ? parseTodos(s?.newTodos ?? tool.args?.todos) : [];
          b.result(callId, Object.fromEntries(Object.entries({ output: text, display, isError: failed, status: failed ? (declined ? 'declined' : 'failed') : 'completed', exitCode, diffs: diffs?.length ? diffs : undefined, todos: todos.length ? todos : undefined, error: failed ? oneLine(text, 300) || 'The tool failed.' : undefined, background: s?.backgroundTaskId ? true : undefined }).filter(([, v]) => v !== undefined)), ts);
        } else if (blk.type === 'text' && typeof blk.text === 'string') texts.push(blk.text);
        else if (blk.type === 'image' && blk.source?.type === 'base64' && typeof blk.source.data === 'string') images.push({ mediaType: blk.source.media_type ?? 'image/png', data: blk.source.data });
      }
      if (texts.length || images.length) handleText(texts.join('\n'), ts, hadResult, images);
      continue;
    }
    // assistant
    if (r.isApiErrorMessage) {
      const text = resultText(msg.content).trim() || String(r.error ?? 'API error');
      b.notice('warn', text, ts, 'API_ERROR');
      pendingFail = text;
      continue;
    }
    pendingFail = undefined;
    if (typeof msg.model === 'string' && msg.model && msg.model !== '<synthetic>') b.noteModel(msg.model);
    if (msg.usage && msg.id && !usageSeen.has(msg.id)) {
      usageSeen.add(msg.id);
      const u = usageOf(msg.usage);
      b.addUsage(u);
      b.turn().contextTokens = u.context;
    }
    for (const blk of Array.isArray(msg.content) ? msg.content : []) {
      if (!blk || typeof blk !== 'object') continue;
      if (blk.type === 'text' && typeof blk.text === 'string') {
        const t = blk.text.trim();
        if (t && t !== '(no content)') b.assistant(blk.text, ts);
      } else if (blk.type === 'thinking' && typeof blk.thinking === 'string') b.reasoning(blk.thinking, ts, typeof r.thinkingDurationMs === 'number' ? r.thinkingDurationMs : undefined);
      else if (blk.type === 'tool_use' && blk.id) {
        const name = String(blk.name ?? 'tool');
        const args = blk.input && typeof blk.input === 'object' ? blk.input : {};
        const d = describeClaude(name, args, cwd);
        b.call({ callId: blk.id, name, args, kind: d.kind, title: d.title, source: d.source, ts });
      } else if ((blk.type === 'server_tool_use' || blk.type === 'mcp_tool_use') && blk.id) {
        const name = String(blk.name ?? 'tool');
        const args = blk.input && typeof blk.input === 'object' ? blk.input : {};
        const kind = /search/.test(name) ? 'web_search' : /fetch/.test(name) ? 'fetch' : 'other';
        b.row({ callId: blk.id, name, args, kind, title: oneLine(String(args.query ?? args.url ?? name), 400), status: 'completed', ts });
      } else if (typeof blk.type === 'string' && blk.type.endsWith('_tool_result') && blk.tool_use_id) {
        const c = blk.content;
        const text = Array.isArray(c) ? c.map((x: any) => (x?.title && x?.url ? `${x.title}\n${x.url}` : typeof x?.text === 'string' ? x.text : '')).filter(Boolean).join('\n\n') : typeof c === 'string' ? c : '';
        const failed = !!c && !Array.isArray(c) && typeof c === 'object' && String(c.type ?? '').endsWith('_error');
        b.result(blk.tool_use_id, { display: text, status: failed ? 'failed' : 'completed' }, ts);
      }
    }
  }
  if (pendingFail && b.cur) b.mark('failed', pendingFail);
  const turns = b.finish();
  const model = [...turns].reverse().find((t) => t.model)?.model ?? b.model;
  const where = relocated ?? cwd;
  return {
    session: { source: 'claude-code', id: '', title: customTitle ?? '', cwd: where, createdAt, updatedAt: lastTs ?? createdAt ?? Date.now(), model },
    nativeId,
    cwd: where,
    model,
    protocol: 'anthropic',
    turns,
    customTitle,
  };
}

/** Listing metadata from the head and tail of a transcript. */
export async function claudeMeta(file: string, size?: number, mtimeMs?: number): Promise<SessionMeta | null> {
  const head = await headLines(file, 300, 4 * 1024 * 1024);
  let id: string | undefined;
  let cwd: string | undefined;
  let createdAt: number | undefined;
  let first: string | undefined;
  let model: string | undefined;
  let any = false;
  for (const line of head) {
    if (line.startsWith('{"type":"')) {
      const t = line.slice(9, line.indexOf('"', 9));
      if (NO_CHAIN.has(t) && t !== 'summary') continue;
    }
    const o = parseJson<Rec>(line);
    if (!o) continue;
    // Sub-agent records (interleaved in older transcripts); a file of nothing else is not listed.
    if (o.isSidechain) continue;
    if (o.type !== 'user' && o.type !== 'assistant') continue;
    any = true;
    id ??= str(o.sessionId);
    cwd ??= str(o.cwd);
    createdAt ??= toMs(o.timestamp);
    if (o.type === 'assistant' && !model && typeof o.message?.model === 'string' && o.message.model !== '<synthetic>') model = o.message.model;
    if (!first && o.type === 'user' && !o.isMeta && !o.isCompactSummary) {
      const c = o.message?.content;
      const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((x: any) => x?.type === 'text').map((x: any) => x.text).join('\n') : '';
      const t = claudeUserText(text);
      if (t) first = t;
    }
    if (id && cwd && first && model) break;
  }
  let title: string | undefined;
  let relocated: string | undefined;
  let lastTs: number | undefined;
  const tail = (size ?? 0) > 4 * 1024 * 1024 || head.length >= 300 ? await tailLines(file, 64 * 1024).catch(() => [] as string[]) : head;
  for (const line of [...tail].reverse()) {
    if (!line.includes('"custom-title"') && !line.includes('"relocated"') && !line.includes('"timestamp"')) continue;
    const o = parseJson<Rec>(line);
    if (!o) continue;
    if (!title && o.type === 'custom-title' && str(o.customTitle)) title = o.customTitle.trim();
    if (!relocated && o.type === 'relocated' && str(o.relocatedCwd)) relocated = o.relocatedCwd.trim();
    if (!lastTs && (o.type === 'user' || o.type === 'assistant')) lastTs = toMs(o.timestamp);
    if (title && relocated && lastTs) break;
  }
  if (!any && !title) return null;
  const where = relocated ?? cwd;
  return {
    title: titleLine(title, 200) || titleLine(first, 80) || (where ? path.basename(where) : 'Claude Code conversation'),
    preview: first ? oneLine(first, 240) : undefined,
    cwd: where,
    createdAt,
    updatedAt: lastTs ?? mtimeMs ?? createdAt ?? 0,
    model,
    sizeBytes: size,
    nativeId: id ?? path.basename(file, '.jsonl'),
  };
}

export const claudeImporter: Importer = {
  id: 'claude-code',
  label: 'Claude Code',
  icon: 'anthropic',
  protocol: 'anthropic',
  version: 2,
  locate: (env) => path.join(claudeHome(env), 'projects'),
  async discover(env) {
    const root = path.join(claudeHome(env), 'projects');
    const files = await walkFiles(root, (n, depth) => depth === 1 && n.endsWith('.jsonl') && !n.startsWith('agent-') && n !== 'journal.jsonl', { maxDepth: 1 });
    return files.map((f): Candidate => ({ ref: f.path, path: f.path, stamp: `${f.size}:${Math.floor(f.mtimeMs)}`, size: f.size, mtimeMs: f.mtimeMs }));
  },
  meta: (_env, cand) => claudeMeta(cand.path, cand.size, cand.mtimeMs),
  async load(_env, cand) {
    const conv = await parseClaudeLines(readLines(cand.path));
    const { customTitle: _t, ...rest } = conv;
    return { ...rest, nativeId: conv.nativeId ?? path.basename(cand.path, '.jsonl'), path: cand.path };
  },
};
