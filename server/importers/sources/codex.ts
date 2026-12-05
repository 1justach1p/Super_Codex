// Parsing logic adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// Codex CLI rollouts: `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl[.zst]` and `archived_sessions/`.
// Each line is `{timestamp, type, payload}`; `response_item` records are what the model saw,
// `event_msg` records carry turn boundaries, token counts and (in newer versions) structured
// `item_completed` records (CommandExecution, FileChange, McpToolCall…) that are attached to the
// call that produced them, so a code-mode `exec` call shows one row per command it ran.

import fsp from 'node:fs/promises';
import path from 'node:path';
import type { FileDiff, ToolKind, ToolStatus } from '../../../shared/types.ts';
import { oneLine } from '../../util.ts';
import { ConvBuilder } from '../builder.ts';
import { changeDiffs, commandText, describeGeneric, displayCommand, parseTodos, patchDiffs, patchTitle, stripOutputHeader } from '../describe.ts';
import type { Candidate, ImportEnv, Importer, NImage, NRow, NTool, ParsedConversation, SessionMeta } from '../types.ts';
import { envDir, existsSync, headLines, imageFromDataUrl, isCompressedName, isWrappedInTag, num, parseArgs, parseJson, readLines, sniffType, str, titleLine, toMs, walkFiles, zstdContentSize, zstdFrames } from '../util.ts';

const INJECTED_PREFIXES = ['# AGENTS.md instructions', '<environment_context>', '<user_instructions>', '<turn_aborted>', '<permissions instructions>', '<collaboration_mode>'];
const IDE_PREFIX = '# Context from my IDE setup:';
const REQUEST_MARKER = 'my request for codex';
const SKIP_TOP = new Set(['world_state', 'inter_agent_communication_metadata']);

export function codexHome(env: ImportEnv): string {
  return envDir(env.env, 'CODEX_HOME') ?? path.join(env.home, '.codex');
}

/** VS Code puts the real prompt in the last `## My request for Codex:` section. */
function ideRequest(text: string): string | undefined {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let prompt: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t.startsWith('#')) continue;
    const h = t.replace(/^#+\s*/, '');
    if (!h.toLowerCase().startsWith(REQUEST_MARKER)) continue;
    let suffix = h.slice(REQUEST_MARKER.length).trim();
    if (suffix && !/^[:：\-—]/.test(suffix)) continue;
    suffix = suffix.replace(/^[\s:：\-—]+/, '').trim();
    prompt = suffix || lines.slice(i + 1).join('\n').trim() || undefined;
  }
  return prompt;
}

const isImageWrapper = (t: string): boolean => t === '</image>' || (/^<image\b[^>]*>$/.test(t) && !t.includes('\n'));

/** The user-typed part of a user message (injected context, AGENTS.md… left out). */
export function codexUserContent(content: unknown): { text: string; images: NImage[]; injected: boolean } {
  const parts: any[] = Array.isArray(content) ? content : [{ type: 'input_text', text: typeof content === 'string' ? content : '' }];
  const texts: string[] = [];
  const images: NImage[] = [];
  let injected = false;
  for (const p of parts) {
    if (!p || typeof p !== 'object') continue;
    if (p.type === 'input_image' || p.type === 'image') {
      const img = imageFromDataUrl(p.image_url ?? p.url);
      if (img) images.push(img);
      continue;
    }
    if (typeof p.text !== 'string') continue;
    const t = p.text.trim();
    if (!t || isImageWrapper(t)) continue;
    if (INJECTED_PREFIXES.some((x) => t.startsWith(x)) || isWrappedInTag(t)) {
      injected = true;
      continue;
    }
    if (t.startsWith(IDE_PREFIX)) {
      const req = ideRequest(t);
      if (req) texts.push(req);
      else injected = true;
      continue;
    }
    texts.push(p.text);
  }
  return { text: texts.join('\n').trim(), images, injected };
}

function outputText(o: unknown): string {
  if (typeof o === 'string') return o;
  if (Array.isArray(o)) return o.map((c: any) => (typeof c?.text === 'string' ? c.text : c?.type === 'input_image' || c?.type === 'image' ? '[image]' : '')).filter(Boolean).join('\n');
  if (o && typeof o === 'object' && typeof (o as any).content === 'string') return (o as any).content;
  return o == null ? '' : JSON.stringify(o);
}

function durationMs(d: unknown): number | undefined {
  if (d && typeof d === 'object') {
    const secs = num((d as any).secs) ?? 0;
    const nanos = num((d as any).nanos) ?? 0;
    return Math.round(secs * 1000 + nanos / 1e6);
  }
  if (typeof d === 'number') return Math.round(d);
  if (typeof d === 'string') {
    const m = d.match(/^([\d.]+)\s*(ms|s)?$/);
    if (m) return Math.round(Number(m[1]) * (m[2] === 'ms' ? 1 : 1000));
  }
  return undefined;
}

function itemStatus(s: unknown, exitCode?: number | null): ToolStatus {
  const v = String(s ?? '').toLowerCase();
  if (/declin|reject|denied/.test(v)) return 'declined';
  if (/interrupt|cancel|abort/.test(v)) return 'cancelled';
  if (/fail|error/.test(v)) return 'failed';
  if (/progress|pending|running/.test(v)) return 'cancelled';
  if (typeof exitCode === 'number' && exitCode !== 0) return 'failed';
  return 'completed';
}

function webTitle(action: any, query?: unknown): string {
  if (action?.type === 'open_page' || action?.type === 'openPage') return String(action.url ?? '') || 'Web search';
  if (action?.type === 'find_in_page' || action?.type === 'findInPage') return [action.pattern, action.url].filter(Boolean).join(' · ') || 'Web search';
  const qs = Array.isArray(action?.queries) ? action.queries.filter((q: unknown) => typeof q === 'string' && q.trim()) : [];
  return oneLine(String(qs.length ? qs.join(' · ') : (action?.query ?? query ?? '')), 400) || 'Web search';
}

/** What a code-mode `exec` script visibly runs. */
function parseExecScript(input: string): { cmds: string[]; workdir?: string; mcp?: { server: string; tool: string } } {
  const decode = (lit: string): string => {
    try {
      return JSON.parse(lit) as string;
    } catch {
      try {
        return JSON.parse(lit.replace(/\\'/g, "'")) as string;
      } catch {
        return lit.replace(/^"|"$/g, '');
      }
    }
  };
  const cmds = [...input.matchAll(/exec_command\(\s*\{\s*"?cmd"?\s*:\s*("(?:[^"\\]|\\.)*")/g)].map((m) => decode(m[1])).filter((c) => c.trim());
  const wd = input.match(/"?workdir"?\s*:\s*("(?:[^"\\]|\\.)*")/);
  const mm = input.match(/tools\.mcp__([A-Za-z0-9_-]+?)__([A-Za-z0-9_-]+)\s*\(/);
  return { cmds, workdir: wd ? decode(wd[1]) : undefined, mcp: mm ? { server: mm[1], tool: mm[2] } : undefined };
}

const sameCommand = (a: string, b: string): boolean => {
  const n = (s: string) => s.split(/\s+/).filter(Boolean).join(' ');
  const x = n(a);
  const y = n(b);
  return !!x && !!y && (x === y || x.startsWith(y) || y.startsWith(x));
};

const defined = <T extends object>(o: T): Partial<T> => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;

type Rec =
  | { k: 'cmd'; id: string; command: string; cwd?: string; status: ToolStatus; exitCode?: number; durationMs?: number; output: string; byUser: boolean }
  | { k: 'file'; id: string; diffs: FileDiff[]; status: ToolStatus }
  | { k: 'mcp'; id: string; server: string; tool: string; args?: Record<string, unknown>; output: string; status: ToolStatus; durationMs?: number; error?: string }
  | { k: 'image'; id: string; path: string };

interface Pending {
  tool: NTool;
  flavor: 'exec' | 'shell' | 'patch' | 'mcp' | 'other';
  cmds: string[];
  recs: Rec[];
  /** `patch_apply_end` reported a failure (usually before the call's output). */
  failed?: boolean;
}

/** Add a structured record to a call; the same item reported twice (`exec_command_end` and `item_completed`) is merged. */
function addRec(pend: Pending, rec: Rec): void {
  const prev = rec.id ? pend.recs.find((r) => r.k === rec.k && r.id === rec.id) : undefined;
  if (!prev) {
    pend.recs.push(rec);
    return;
  }
  if (prev.k === 'cmd' && rec.k === 'cmd') {
    prev.exitCode ??= rec.exitCode;
    prev.durationMs ??= rec.durationMs;
    prev.cwd ??= rec.cwd;
    if (!prev.command && rec.command) prev.command = rec.command;
    if (!prev.output && rec.output) prev.output = rec.output;
    if (prev.status === 'completed' && rec.status !== 'completed') prev.status = rec.status;
  }
}

function mcpText(result: any): string {
  const c = result?.content;
  if (Array.isArray(c)) return c.map((b: any) => (typeof b?.text === 'string' ? b.text : b?.type ? `[${b.type}]` : '')).filter(Boolean).join('\n');
  if (result?.structuredContent != null) return JSON.stringify(result.structuredContent, null, 2);
  return typeof result === 'string' ? result : '';
}

/** Streaming parser for one rollout. */
export class CodexParser {
  readonly b = new ConvBuilder();
  nativeId?: string;
  cwd?: string;
  createdAt?: number;
  lastTs?: number;
  subagent = false;
  contextWindow?: number;
  private seenMeta = false;
  private taskKey?: string;
  private pending = new Map<string, Pending>();
  private finished = new Map<string, Pending>();
  private pool: Extract<Rec, { k: 'cmd' }>[] = [];
  private webSeen = new Set<string>();
  private usageByTurn = new Map<string, any>();
  private usageFromRecords = false;
  private lastTotal = -1;

  line(raw: string): void {
    if (!raw || raw.length < 2) return;
    const top = sniffType(raw);
    if (top && SKIP_TOP.has(top)) return;
    if (top === 'session_meta' && this.seenMeta) return;
    const o = parseJson<any>(raw);
    if (!o || typeof o !== 'object') return;
    const ts = toMs(o.timestamp);
    if (ts) this.lastTs = ts;
    const p = o.payload ?? {};
    switch (o.type) {
      case 'session_meta':
        if (this.seenMeta) return;
        this.seenMeta = true;
        this.nativeId = str(p.id) ?? str(p.session_id);
        this.cwd = str(p.cwd);
        this.createdAt = toMs(p.timestamp) ?? ts;
        this.subagent = !!(p.source && typeof p.source === 'object' && 'subagent' in p.source);
        if (num(p.context_window)) this.contextWindow = p.context_window;
        return;
      case 'turn_context':
        this.b.noteModel(str(p.model));
        this.cwd ??= str(p.cwd);
        if (str(p.turn_id)) this.taskKey = p.turn_id;
        return;
      case 'response_item':
        return this.responseItem(p, ts);
      case 'event_msg':
        return this.event(p, ts);
      case 'token_usage_record': {
        this.usageFromRecords = true;
        const key = str(p.turn_id) ?? this.b.cur?.key;
        if (key && p.turn_token_usage) this.usageByTurn.set(key, p.turn_token_usage);
        return;
      }
      case 'compacted':
        this.b.compaction(str(p.message), ts);
        return;
      default:
        return;
    }
  }

  private turnKeyOf(p: any): string | undefined {
    return str(p?.internal_chat_message_metadata_passthrough?.turn_id) ?? this.taskKey;
  }

  private responseItem(p: any, ts?: number): void {
    switch (p.type) {
      case 'message': {
        if (p.role === 'user') {
          const u = codexUserContent(p.content);
          if (!u.text && !u.images.length) return;
          this.flushPool();
          this.b.user({ ts, text: u.text, images: u.images.length ? u.images : undefined }, { key: this.turnKeyOf(p) });
        } else if (p.role === 'assistant') {
          const text = Array.isArray(p.content) ? p.content.map((c: any) => (typeof c?.text === 'string' ? c.text : '')).join('\n') : String(p.content ?? '');
          this.b.assistant(text.trim(), ts);
        }
        return; // developer / system prompts are harness plumbing
      }
      case 'reasoning': {
        const sum = Array.isArray(p.summary) ? p.summary.map((s: any) => s?.text).filter((x: unknown) => typeof x === 'string' && x.trim()).join('\n\n') : '';
        const content = Array.isArray(p.content) ? p.content.map((s: any) => s?.text).filter((x: unknown) => typeof x === 'string' && x.trim()).join('\n\n') : '';
        this.b.reasoning(sum || content, ts);
        return;
      }
      case 'function_call':
        return this.functionCall(p, ts);
      case 'custom_tool_call':
        return this.customCall(p, ts);
      case 'local_shell_call': {
        const a = p.action ?? {};
        const cmd = commandText(a.command);
        const callId = str(p.call_id) ?? str(p.id) ?? '';
        const tool = this.b.call({ callId, name: 'local_shell', args: a, kind: 'shell', title: displayCommand(cmd), ts });
        this.pending.set(tool.callId, { tool, flavor: 'shell', cmds: cmd ? [cmd] : [], recs: [] });
        return;
      }
      case 'function_call_output':
      case 'custom_tool_call_output':
      case 'local_shell_call_output':
        return this.output(str(p.call_id) ?? '', p.output, ts);
      case 'web_search_call': {
        const id = str(p.id);
        if (id && this.webSeen.has(id)) return;
        if (id) this.webSeen.add(id);
        this.b.row({ name: 'web_search', kind: 'web_search', title: webTitle(p.action), status: /fail/.test(String(p.status ?? '')) ? 'failed' : 'completed', args: p.action ?? undefined, ts });
        return;
      }
      case 'agent_message': {
        const author = str(p.author) ?? '';
        const recipient = str(p.recipient) ?? '';
        if (!author || author === '/root' || (recipient && recipient !== '/root')) return;
        const text = Array.isArray(p.content) ? p.content.map((c: any) => (typeof c?.text === 'string' ? c.text : '')).filter(Boolean).join('\n') : '';
        if (!text.trim()) return;
        this.b.row({ name: 'agent_message', kind: 'task', title: `${author}: ${titleLine(text, 120)}`, source: author, args: { author, recipient: recipient || '/root' }, display: text, status: 'completed', ts });
        return;
      }
      case 'compaction':
      case 'compaction_summary':
        this.b.compaction(undefined, ts);
        return;
      default:
        return;
    }
  }

  private functionCall(p: any, ts?: number): void {
    const name = str(p.name) ?? 'tool';
    const ns = str(p.namespace);
    const args = parseArgs(p.arguments);
    const callId = str(p.call_id) ?? str(p.id) ?? '';
    const cwd = this.cwd;
    let flavor: Pending['flavor'] = 'other';
    let cmds: string[] = [];
    let kind: ToolKind = 'other';
    let title = name;
    let source: string | undefined;
    let hidden = false;
    let todos: ReturnType<typeof parseTodos> | undefined;
    let explanation: string | undefined;
    let diffs: FileDiff[] | undefined;
    const mcpNs = ns?.startsWith('mcp__') ? ns.slice(5).replace(/_+$/, '') : undefined;
    const mcpName = name.match(/^mcp__(.+?)__(.+)$/);
    if (mcpNs || mcpName) {
      flavor = 'mcp';
      kind = 'mcp';
      source = mcpNs ?? mcpName![1];
      title = mcpNs ? name : mcpName![2];
    } else if (['exec_command', 'shell', 'container.exec', 'shell_command', 'local_shell'].includes(name)) {
      const raw = args.cmd ?? args.command;
      if (Array.isArray(raw) && raw[0] === 'apply_patch' && typeof raw[1] === 'string') {
        flavor = 'patch';
        kind = 'patch';
        diffs = patchDiffs(raw[1]);
        title = patchTitle(diffs, cwd ?? '') || 'apply_patch';
      } else {
        const cmd = commandText(raw);
        flavor = 'shell';
        kind = 'shell';
        title = displayCommand(cmd);
        if (cmd) cmds = [cmd];
      }
    } else if (name === 'write_stdin') {
      kind = 'shell';
      title = typeof args.chars === 'string' && args.chars.trim() ? oneLine(args.chars, 200) : `session ${String(args.session_id ?? '')}`.trim();
    } else if (name === 'update_plan') {
      kind = 'todo';
      hidden = true;
      todos = parseTodos(args.plan);
      explanation = str(args.explanation);
      title = '';
    } else if (name === 'apply_patch') {
      flavor = 'patch';
      kind = 'patch';
      diffs = patchDiffs(String(args.input ?? args.patch ?? ''));
      title = patchTitle(diffs, cwd ?? '') || 'apply_patch';
    } else if (name === 'view_image') {
      kind = 'image';
      title = String(args.path ?? '');
    } else if (/^request_user_input/.test(name)) {
      kind = 'question';
      const q: any = Array.isArray(args.questions) ? args.questions[0] : undefined;
      title = oneLine(String(q?.question ?? q?.header ?? args.question ?? 'Question'), 200);
    } else if (ns === 'collaboration' || /agent/.test(name) || ['send_message', 'followup_task'].includes(name)) {
      kind = 'task';
      const first = [args.task_name, args.description, args.message, args.prompt, args.agent_id, args.target, args.name].find((v) => typeof v === 'string' && v.trim());
      title = first ? oneLine(String(first), 200) : name;
    } else if (name === 'web_search') {
      kind = 'web_search';
      title = oneLine(String(args.query ?? ''), 400) || 'Web search';
    } else {
      const d = describeGeneric(name, args, cwd);
      kind = d.kind;
      title = d.title || name;
      source = d.source;
      diffs = d.diffs;
    }
    const tool = this.b.call({ callId, name, args, kind, title, source, hidden, todos: todos?.length ? todos : undefined, explanation, diffs: diffs?.length ? diffs : undefined, ts });
    this.pending.set(tool.callId, { tool, flavor, cmds, recs: [] });
  }

  private customCall(p: any, ts?: number): void {
    const name = str(p.name) ?? 'tool';
    const input = typeof p.input === 'string' ? p.input : JSON.stringify(p.input ?? '');
    const callId = str(p.call_id) ?? str(p.id) ?? '';
    let flavor: Pending['flavor'] = 'other';
    let cmds: string[] = [];
    let kind: ToolKind = 'other';
    let title = name;
    let source: string | undefined;
    let diffs: FileDiff[] | undefined;
    if (name === 'exec') {
      const s = parseExecScript(input);
      flavor = 'exec';
      cmds = s.cmds;
      if (s.cmds.length) {
        kind = 'shell';
        title = displayCommand(s.cmds[0]) + (s.cmds.length > 1 ? ' …' : '');
      } else if (s.mcp) {
        kind = 'mcp';
        title = s.mcp.tool;
        source = s.mcp.server;
      } else {
        kind = 'shell';
        title = titleLine(input, 200) || 'exec';
      }
    } else if (name === 'apply_patch') {
      flavor = 'patch';
      kind = 'patch';
      diffs = patchDiffs(input);
      title = patchTitle(diffs, this.cwd ?? '') || 'apply_patch';
    } else {
      const d = describeGeneric(name, { input }, this.cwd);
      kind = d.kind;
      title = d.title || name;
    }
    const tool = this.b.call({ callId, name, custom: true, input, kind, title, source, diffs: diffs?.length ? diffs : undefined, ts });
    this.pending.set(tool.callId, { tool, flavor, cmds, recs: [] });
  }

  private rowOf(r: Rec, ts?: number): NRow {
    switch (r.k) {
      case 'cmd':
        return { name: 'shell', kind: 'shell', title: displayCommand(r.command), args: defined({ command: r.command, cwd: r.cwd }), display: r.output, exitCode: r.exitCode, durationMs: r.durationMs, status: r.status, ts };
      case 'file':
        return { name: 'apply_patch', kind: 'patch', title: patchTitle(r.diffs, this.cwd ?? '') || 'apply_patch', args: { files: r.diffs.map((d) => d.path) }, diffs: r.diffs, status: r.status, ts };
      case 'mcp':
        return { name: r.tool, kind: 'mcp', title: r.tool, source: r.server, args: r.args, display: r.output, status: r.status, durationMs: r.durationMs, error: r.error, ts };
      case 'image':
        return { name: 'view_image', kind: 'image', title: r.path, args: { path: r.path }, status: 'completed', ts };
    }
  }

  private recOf(item: any): Rec | undefined {
    const id = str(item.id) ?? '';
    switch (item.type) {
      case 'CommandExecution': {
        const exitCode = num(item.exit_code);
        return { k: 'cmd', id, command: commandText(item.command), cwd: str(item.cwd), status: itemStatus(item.status, exitCode), exitCode, durationMs: durationMs(item.duration), output: String(item.aggregated_output ?? item.formatted_output ?? [item.stdout, item.stderr].filter(Boolean).join('\n') ?? ''), byUser: /user/i.test(String(item.source ?? '')) };
      }
      case 'FileChange':
        return { k: 'file', id, diffs: changeDiffs(item.changes), status: itemStatus(item.status) };
      case 'McpToolCall': {
        const failed = item.error || item.result?.isError;
        const err = typeof item.error === 'string' ? item.error : item.error?.message;
        return { k: 'mcp', id, server: String(item.server ?? 'mcp'), tool: String(item.tool ?? 'tool'), args: item.arguments && typeof item.arguments === 'object' ? item.arguments : undefined, output: err ?? mcpText(item.result), status: failed ? 'failed' : itemStatus(item.status), durationMs: durationMs(item.duration), error: err };
      }
      case 'ImageView':
        return item.path ? { k: 'image', id, path: String(item.path).replace(/^file:\/\//, '') } : undefined;
      default:
        return undefined;
    }
  }

  private openOf(flavors: Pending['flavor'][]): Pending | undefined {
    const list = [...this.pending.values()].reverse();
    return list.find((x) => flavors.includes(x.flavor));
  }

  private onItem(item: any, ts?: number): void {
    if (!item || typeof item !== 'object') return;
    switch (item.type) {
      case 'ContextCompaction':
        this.b.compaction(undefined, ts);
        return;
      case 'WebSearch': {
        const id = str(item.id);
        if (id && this.webSeen.has(id)) return;
        if (id) this.webSeen.add(id);
        this.b.row({ name: 'web_search', kind: 'web_search', title: webTitle(item.action, item.query), args: item.action ?? (item.query ? { query: item.query } : {}), status: 'completed', ts });
        return;
      }
      case 'Extension': {
        const kind = String(item.kind ?? '');
        if (kind.startsWith('image_gen')) {
          this.b.row({ name: 'image_generation', kind: 'image', title: titleLine(str(item.revisedPrompt), 120) || 'Image', args: { prompt: str(item.revisedPrompt) ?? '' }, display: str(item.savedPath), status: itemStatus(item.status), ts });
        }
        return;
      }
      default:
        break;
    }
    const rec = this.recOf(item);
    if (!rec) return;
    const direct = this.pending.get(rec.id);
    if (direct) {
      addRec(direct, rec);
      return;
    }
    const done = this.finished.get(rec.id);
    if (done) {
      if (rec.k === 'cmd' && !done.tool.rows) {
        const t = done.tool;
        t.exitCode ??= rec.exitCode;
        t.durationMs ??= rec.durationMs;
        if (t.status === 'completed' && rec.status !== 'completed') t.status = rec.status;
        if (rec.output && !t.display) t.display = rec.output;
      }
      return;
    }
    let target: Pending | undefined;
    if (rec.k === 'cmd') {
      const cands = [...this.pending.values()].reverse().filter((x) => x.flavor === 'exec' || x.flavor === 'shell');
      target = cands.find((x) => x.cmds.some((c) => sameCommand(c, rec.command)));
      if (!target && !rec.byUser) {
        const unknown = cands.filter((x) => !x.cmds.length);
        if (unknown.length === 1) target = unknown[0];
        else if (unknown.length > 1) {
          this.pool.push(rec);
          return;
        }
      }
    } else if (rec.k === 'file') target = this.openOf(['patch']) ?? this.openOf(['exec']);
    else if (rec.k === 'mcp') target = this.openOf(['exec']);
    else target = [...this.pending.values()].pop();
    if (target) addRec(target, rec);
    else this.b.row({ ...this.rowOf(rec, ts) });
  }

  private flushPool(): void {
    for (const r of this.pool) this.b.row({ ...this.rowOf(r, this.lastTs) });
    this.pool = [];
  }

  private output(callId: string, raw: unknown, ts?: number): void {
    const text = outputText(raw);
    // Repeated call ids are registered as `id_`…: the call still waiting for this id.
    const pend = this.pending.get(callId) ?? this.pending.get(this.b.resolveId(callId) ?? callId);
    if (!pend) {
      this.b.result(callId, { output: text }, ts);
      return;
    }
    this.pending.delete(pend.tool.callId);
    this.finished.set(callId, pend);
    this.finishCall(pend, text, ts);
  }

  private finishCall(pend: Pending, text: string | undefined, ts?: number): void {
    const tool = pend.tool;
    const hdr = text !== undefined ? stripOutputHeader(text) : { body: '' };
    const shellish = pend.flavor === 'exec' || pend.flavor === 'shell';
    let recs = pend.recs;
    if (shellish && text && !recs.some((r) => r.k === 'cmd') && this.pool.length) {
      const i = this.pool.findIndex((c) => c.output.trim() && text.includes(c.output.trim().slice(0, 200)));
      if (i >= 0) recs = [...recs, ...this.pool.splice(i, 1)];
    }
    const cmds = recs.filter((r): r is Extract<Rec, { k: 'cmd' }> => r.k === 'cmd');
    const files = recs.filter((r): r is Extract<Rec, { k: 'file' }> => r.k === 'file');
    const mcps = recs.filter((r): r is Extract<Rec, { k: 'mcp' }> => r.k === 'mcp');
    let status: ToolStatus = hdr.failed || (typeof hdr.exitCode === 'number' && hdr.exitCode !== 0) ? 'failed' : 'completed';
    const r: Partial<NTool> = { exitCode: hdr.exitCode, durationMs: hdr.durationMs, display: hdr.body };
    if (pend.flavor === 'exec') {
      if (recs.length) r.rows = recs.map((x) => this.rowOf(x, tool.ts));
    } else if (pend.flavor === 'shell') {
      if (cmds.length === 1 && recs.length === 1) {
        const c = cmds[0];
        r.display = c.output || hdr.body;
        r.exitCode = c.exitCode ?? hdr.exitCode;
        r.durationMs = c.durationMs ?? hdr.durationMs;
        status = c.status;
        if (!tool.title) r.title = displayCommand(c.command);
      } else if (recs.length) r.rows = recs.map((x) => this.rowOf(x, tool.ts));
    } else if (pend.flavor === 'patch') {
      const diffs = files.flatMap((f) => f.diffs);
      if (diffs.length) {
        r.diffs = diffs;
        r.title = patchTitle(diffs, this.cwd ?? '') || tool.title;
      }
      if (files.some((f) => f.status !== 'completed')) status = files.find((f) => f.status !== 'completed')!.status;
      if (pend.failed || /^\s*(apply_patch verification failed|patch rejected|Failed to apply patch)/i.test(text ?? '')) status = 'failed';
    } else if (pend.flavor === 'mcp') {
      const m = mcps[0];
      if (m) {
        r.display = m.output || hdr.body;
        r.durationMs = m.durationMs ?? hdr.durationMs;
        r.error = m.error;
        status = m.status;
      }
    }
    if (text === undefined) {
      if (r.rows) tool.rows = r.rows;
      return;
    }
    r.status = status;
    r.isError = status === 'failed' || status === 'declined';
    r.output = text;
    this.b.result(tool.callId, defined(r), ts);
  }

  private event(p: any, ts?: number): void {
    switch (p.type) {
      case 'item_completed':
        return this.onItem(p.item, ts);
      case 'task_started':
        this.flushPool();
        this.taskKey = str(p.turn_id) ?? this.taskKey;
        if (num(p.model_context_window)) this.contextWindow = p.model_context_window;
        return;
      case 'task_complete':
        this.flushPool();
        this.settleOpen();
        this.b.endTurn({ key: str(p.turn_id), status: p.error ? 'failed' : 'completed', error: p.error ? String(p.error.message ?? p.error) : undefined, durationMs: num(p.duration_ms), ts });
        return;
      case 'turn_aborted':
        this.flushPool();
        this.settleOpen();
        this.b.endTurn({ key: str(p.turn_id), status: 'interrupted', durationMs: num(p.duration_ms), ts });
        return;
      case 'thread_settings_applied':
        this.b.noteModel(str(p.thread_settings?.model));
        return;
      case 'token_count': {
        if (this.usageFromRecords) return;
        const info = p.info;
        const last = info?.last_token_usage;
        const total = num(info?.total_token_usage?.total_tokens);
        if (num(info?.model_context_window)) this.contextWindow = info.model_context_window;
        if (!last || (total !== undefined && total === this.lastTotal)) return;
        if (total !== undefined) this.lastTotal = total;
        this.b.addUsage(usageOf(last));
        const turn = this.b.turn();
        turn.contextTokens = num(last.total_tokens) ?? (num(last.input_tokens) ?? 0) + (num(last.output_tokens) ?? 0);
        return;
      }
      case 'exec_command_end': {
        const id = str(p.call_id) ?? '';
        const exitCode = num(p.exit_code);
        const rec: Rec = { k: 'cmd', id, command: commandText(p.command), cwd: str(p.cwd), status: itemStatus(p.status, exitCode), exitCode, durationMs: durationMs(p.duration), output: String(p.aggregated_output ?? p.formatted_output ?? [p.stdout, p.stderr].filter(Boolean).join('\n')), byUser: false };
        this.attach(rec);
        return;
      }
      case 'patch_apply_end': {
        const id = str(p.call_id) ?? '';
        const pend = this.pending.get(id) ?? this.finished.get(id);
        if (pend && p.success === false) {
          // Kept through `finishCall`, which otherwise derives the status from the output text alone.
          pend.failed = true;
          pend.tool.status = 'failed';
          pend.tool.isError = true;
        }
        return;
      }
      case 'error':
        if (str(p.message)) this.b.notice('error', p.message, ts, 'CODEX_ERROR');
        return;
      default:
        return;
    }
  }

  private attach(rec: Rec): void {
    const pend = this.pending.get(rec.id);
    if (pend) addRec(pend, rec);
    else {
      const done = this.finished.get(rec.id);
      if (done && rec.k === 'cmd' && !done.tool.rows) {
        done.tool.exitCode ??= rec.exitCode;
        done.tool.durationMs ??= rec.durationMs;
      }
    }
  }

  /** Calls still waiting when a turn ends: keep the rows of what they ran, then leave them unresolved. */
  private settleOpen(): void {
    for (const pend of this.pending.values()) {
      if (pend.recs.length && (pend.flavor === 'exec' || pend.flavor === 'shell')) pend.tool.rows = pend.recs.map((x) => this.rowOf(x, pend.tool.ts));
    }
    this.pending.clear();
  }

  result(): ParsedConversation {
    this.flushPool();
    this.settleOpen();
    const turns = this.b.finish();
    for (const t of turns) {
      const u = t.key ? this.usageByTurn.get(t.key) : undefined;
      if (u) t.usage = usageOf(u);
    }
    const model = [...turns].reverse().find((t) => t.model)?.model ?? this.b.model;
    return {
      session: { source: 'codex', id: '', title: '', cwd: this.cwd, createdAt: this.createdAt, updatedAt: this.lastTs ?? this.createdAt ?? Date.now(), model },
      nativeId: this.nativeId,
      cwd: this.cwd,
      model,
      contextWindow: this.contextWindow,
      protocol: 'openai-responses',
      turns,
    };
  }
}

function usageOf(u: any) {
  return {
    inputTokens: num(u?.input_tokens) ?? 0,
    outputTokens: num(u?.output_tokens) ?? 0,
    cachedTokens: num(u?.cached_input_tokens) || undefined,
    cacheWriteTokens: num(u?.cache_write_input_tokens) || undefined,
    reasoningTokens: num(u?.reasoning_output_tokens) || undefined,
  };
}

export async function parseCodexLines(lines: AsyncIterable<string>): Promise<ParsedConversation & { subagent: boolean }> {
  const p = new CodexParser();
  let n = 0;
  for await (const line of lines) {
    p.line(line);
    if (++n % 2000 === 0) await new Promise((r) => setImmediate(r));
  }
  return { ...p.result(), subagent: p.subagent };
}

/** Decompressed size of a rollout (zstd frame header when it records it). */
async function rawSize(file: string): Promise<number> {
  if (!isCompressedName(file)) return (await fsp.stat(file)).size;
  // Every frame's recorded size (a rollout may be many frames appended over time).
  const frames = zstdFrames(await fsp.readFile(file));
  let total = 0;
  for (const f of frames) {
    const n = zstdContentSize(f);
    if (n === undefined) {
      total = -1;
      break;
    }
    total += n;
  }
  if (frames.length && total >= 0) return total;
  let n = 0;
  for await (const line of readLines(file)) n += Buffer.byteLength(line) + 1;
  return n;
}

interface Segment {
  file: string;
  endOrdinal?: number;
  endByte?: number;
}

/**
 * A resumed Codex thread can continue in a new rollout whose `session_meta.history_base` points
 * at the earlier file (thread id + end offset): follow the chain back so the whole conversation
 * is imported, oldest part first.
 */
export async function codexSegments(file: string, all: string[]): Promise<Segment[]> {
  const segs: Segment[] = [{ file }];
  const seen = new Set([file]);
  let cur = file;
  for (let i = 0; i < 20; i++) {
    const first = parseJson<any>((await headLines(cur, 1, 16 * 1024 * 1024))[0] ?? '');
    const hb = first?.type === 'session_meta' ? first.payload?.history_base : undefined;
    const thread = str(hb?.thread_id);
    const endByte = num(hb?.end_byte_offset);
    if (!thread || endByte === undefined) break;
    let pick: { file: string; size: number } | undefined;
    for (const c of all) {
      if (seen.has(c) || !path.basename(c).includes(thread)) continue;
      const size = await rawSize(c).catch(() => -1);
      if (size >= endByte && (!pick || size < pick.size)) pick = { file: c, size };
    }
    if (!pick) break;
    seen.add(pick.file);
    segs.unshift({ file: pick.file, endByte, endOrdinal: num(hb.end_ordinal_exclusive) });
    cur = pick.file;
  }
  return segs;
}

async function* segmentLines(segs: Segment[]): AsyncGenerator<string> {
  for (const s of segs) {
    let bytes = 0;
    const bounded = s.endByte !== undefined || s.endOrdinal !== undefined;
    for await (const line of readLines(s.file)) {
      if (bounded) {
        const m = s.endOrdinal !== undefined ? line.slice(0, 200).match(/"ordinal"\s*:\s*(\d+)/) : null;
        if (m) {
          if (Number(m[1]) >= s.endOrdinal!) break;
        } else if (s.endByte !== undefined && bytes >= s.endByte) break;
        bytes += Buffer.byteLength(line) + 1;
      }
      yield line;
    }
  }
}

/** Listing metadata from the head of a rollout. */
export function codexMetaFromLines(lines: string[]): (SessionMeta & { subagent: boolean }) | null {
  let id: string | undefined;
  let cwd: string | undefined;
  let createdAt: number | undefined;
  let model: string | undefined;
  let first: string | undefined;
  let subagent = false;
  let any = false;
  for (const raw of lines) {
    const top = sniffType(raw);
    if (top && SKIP_TOP.has(top)) continue;
    if (top === 'session_meta' && id) continue;
    const o = parseJson<any>(raw);
    if (!o) continue;
    any = true;
    const p = o.payload ?? {};
    createdAt ??= toMs(o.timestamp);
    if (o.type === 'session_meta' && !id) {
      id = str(p.id) ?? str(p.session_id) ?? '';
      cwd = str(p.cwd);
      createdAt = toMs(p.timestamp) ?? createdAt;
      subagent = !!(p.source && typeof p.source === 'object' && 'subagent' in p.source);
    } else if (o.type === 'turn_context') {
      model ??= str(p.model);
      cwd ??= str(p.cwd);
    } else if (!first && o.type === 'response_item' && p.type === 'message' && p.role === 'user') {
      const u = codexUserContent(p.content);
      if (u.text) first = u.text;
    }
    if (id !== undefined && model && first) break;
  }
  if (!any) return null;
  return { title: titleLine(first, 80), preview: first ? oneLine(first, 240) : undefined, cwd, createdAt, updatedAt: createdAt ?? 0, model, nativeId: id || undefined, subagent };
}

function threadNames(home: string): Map<string, string> {
  const m = new Map<string, string>();
  try {
    const fs = process.getBuiltinModule('node:fs') as typeof import('node:fs');
    const text = fs.readFileSync(path.join(home, 'session_index.jsonl'), 'utf8');
    for (const line of text.split('\n')) {
      const o = parseJson<any>(line.trim());
      if (o && typeof o.id === 'string' && typeof o.thread_name === 'string' && o.thread_name.trim()) m.set(o.id, o.thread_name.trim());
    }
  } catch {
    /* no index */
  }
  try {
    const fs = process.getBuiltinModule('node:fs') as typeof import('node:fs');
    const dbs = fs.readdirSync(home).filter((n) => /^state_\d+\.sqlite$/.test(n)).sort((a, b) => Number(b.match(/\d+/)![0]) - Number(a.match(/\d+/)![0]));
    const sqlite = process.getBuiltinModule?.('node:sqlite') as typeof import('node:sqlite') | undefined;
    if (dbs.length && sqlite) {
      const db = new sqlite.DatabaseSync(path.join(home, dbs[0]), { readOnly: true });
      try {
        const rows = db.prepare("SELECT id, title FROM threads WHERE title <> '' AND (first_user_message IS NULL OR TRIM(title) <> TRIM(first_user_message))").all() as { id: string; title: string }[];
        for (const r of rows) if (r.id && r.title?.trim()) m.set(r.id, r.title.trim());
      } finally {
        db.close();
      }
    }
  } catch {
    /* locked or another schema */
  }
  return m;
}

/** The rollout files found by the last walk, reused by `load` for a short while. */
let rolloutList: { home: string; at: number; paths: Promise<string[]> } | undefined;

export const codexImporter: Importer = {
  id: 'codex',
  label: 'Codex',
  icon: 'openai',
  protocol: 'openai-responses',
  version: 2,
  locate: (env) => codexHome(env),
  async discover(env) {
    const home = codexHome(env);
    const out: Candidate[] = [];
    for (const [dir, archived] of [['sessions', false], ['archived_sessions', true]] as const) {
      const root = path.join(home, dir);
      if (!existsSync(root)) continue;
      const files = await walkFiles(root, (n) => /^rollout-.*\.jsonl(\.zst)?$/i.test(n), { maxDepth: 5 });
      const plain = new Set(files.filter((f) => !f.path.endsWith('.zst')).map((f) => f.path));
      for (const f of files) {
        if (f.path.endsWith('.zst') && plain.has(f.path.slice(0, -4))) continue;
        out.push({ ref: f.path, path: f.path, stamp: `${f.size}:${Math.floor(f.mtimeMs)}`, size: f.size, mtimeMs: f.mtimeMs, archived });
      }
    }
    return out;
  },
  async meta(_env, cand) {
    const m = codexMetaFromLines(await headLines(cand.path, 80, 8 * 1024 * 1024));
    if (!m || m.subagent) return null;
    const { subagent: _s, ...meta } = m;
    return { ...meta, updatedAt: cand.mtimeMs ?? meta.updatedAt, sizeBytes: cand.size, archived: cand.archived || undefined, title: meta.title || (meta.cwd ? path.basename(meta.cwd) : 'Codex conversation') };
  },
  async decorate(env, entries) {
    const names = threadNames(codexHome(env));
    if (!names.size) return;
    for (const e of entries) {
      const t = e.meta.nativeId ? names.get(e.meta.nativeId) : undefined;
      if (t) e.meta.title = titleLine(t, 200);
    }
  },
  async load(env, cand) {
    // Importing a batch loads conversation after conversation: walk the rollouts once for all of them.
    const home = codexHome(env);
    if (!rolloutList || rolloutList.home !== home || Date.now() - rolloutList.at > 30_000) {
      rolloutList = { home, at: Date.now(), paths: codexImporter.discover(env).then((list) => list.map((c) => c.path)) };
      rolloutList.paths.catch(() => (rolloutList = undefined));
    }
    const all = await rolloutList.paths;
    const segs = await codexSegments(cand.path, all);
    const own = codexMetaFromLines(await headLines(cand.path, 4, 16 * 1024 * 1024));
    const conv = await parseCodexLines(segs.length > 1 ? segmentLines(segs) : readLines(cand.path));
    const { subagent: _s, ...rest } = conv;
    return { ...rest, nativeId: own?.nativeId ?? rest.nativeId, path: cand.path };
  },
};
