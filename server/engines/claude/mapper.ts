import path from 'node:path';
import type { AssistantItem, CompactionItem, FileDiff, ID, Item, NoticeItem, ReasoningItem, TodoEntry, ToolItem, ToolKind } from '../../../shared/types.ts';
import { oneLine, truncateMiddle } from '../../util.ts';
import { makeDiff } from '../native/tools/core.ts';
import type { NewItem } from '../types.ts';
import type { SdkMessage } from './sdk.ts';

// Translates the Claude Agent SDK message stream into transcript items.
//
// Shape of the stream, as observed with Claude Code 2.1.x and `includePartialMessages`:
//   stream_event  message_start / content_block_start / content_block_delta… / content_block_stop /
//                 message_delta / message_stop          — live deltas of one API response
//   assistant     one message per finished content block (same `message.id` for the whole response),
//                 delivered just before that block's content_block_stop
//   user          tool_result blocks, with the tool's structured output in `tool_use_result`
//   system/*      init, status, compact_boundary, api_retry, refusal notices…
//   result        end of the turn (handled by the engine)

/** Where the mapper writes. Backed by the turn context in production and by a recorder in tests. */
export interface MapperSink {
  readonly cwd: string;
  add<T extends Item['type']>(item: Extract<NewItem, { type: T }>): Promise<Extract<Item, { type: T }>>;
  /** Persist and broadcast a settled item. */
  update<T extends Item>(item: T): Promise<T>;
  /** Broadcast a change without writing it to disk (previews while a call is still streaming in). */
  touch(item: Item): Promise<void>;
  remove(item: Item): Promise<void>;
  delta(itemId: ID, field: 'text' | 'output', text: string): void;
  filesChanged(lines?: { added: number; removed: number }): void;
}

export interface ToolDescription {
  kind: ToolKind;
  title: string;
  source?: string;
}

const UI_SHELL_CAP = 200_000;
/** Note Claude Code appends to command output for the model's benefit. */
const SHELL_NOTE = /\n?Shell cwd was reset to [^\n]*/g;
const UI_OUTPUT_CAP = 30_000;

function relPath(cwd: string, p: unknown): string {
  if (typeof p !== 'string' || !p) return '';
  try {
    // A recorded transcript may come from another OS. Interpret it in its own path dialect.
    const paths = /^(?:[a-z]:[\\/]|\\\\)/i.test(cwd) ? path.win32 : cwd.startsWith('/') ? path.posix : path;
    const abs = paths.resolve(cwd, p);
    const r = paths.relative(cwd, abs);
    const shown = r && r !== '..' && !r.startsWith(`..${paths.sep}`) && !paths.isAbsolute(r) ? r : abs;
    return shown.split(paths.sep).join('/');
  } catch {
    return p;
  }
}

/** How a Claude Code tool call is shown in the transcript. */
export function describeTool(name: string, input: unknown, cwd: string): ToolDescription {
  const a = (input && typeof input === 'object' ? input : {}) as Record<string, any>;
  const text = (v: unknown, max = 400) => (typeof v === 'string' ? oneLine(v, max) : '');
  if (name.startsWith('mcp__')) {
    const [, server = '', ...rest] = name.split('__');
    const tool = rest.join('__') || name;
    const args = Object.keys(a).length ? ` ${oneLine(JSON.stringify(a), 240)}` : '';
    return { kind: 'mcp', title: `${tool}${args}`, source: server };
  }
  switch (name) {
    case 'Bash':
      return { kind: 'shell', title: text(a.command) };
    case 'BashOutput':
    case 'TaskOutput':
    case 'KillShell':
    case 'KillBash':
    case 'TaskStop':
      return { kind: 'shell', title: text(a.bash_id ?? a.shell_id ?? a.task_id ?? '') };
    case 'Read':
      return { kind: 'read', title: relPath(cwd, a.file_path) };
    case 'Edit':
    case 'MultiEdit':
      return { kind: 'edit', title: relPath(cwd, a.file_path) };
    case 'NotebookEdit':
      return { kind: 'edit', title: relPath(cwd, a.notebook_path ?? a.file_path) };
    case 'Write':
      return { kind: 'write', title: relPath(cwd, a.file_path) };
    case 'Glob':
      return { kind: 'glob', title: text(a.pattern) };
    case 'Grep':
      return { kind: 'search', title: text(a.pattern) };
    case 'LS':
      return { kind: 'list', title: relPath(cwd, a.path) || '.' };
    case 'WebFetch':
      return { kind: 'fetch', title: text(a.url) };
    case 'WebSearch':
      return { kind: 'web_search', title: text(a.query) };
    case 'TodoWrite': {
      const list = Array.isArray(a.todos) ? a.todos : [];
      const current = list.find((t: any) => t?.status === 'in_progress');
      return { kind: 'todo', title: current ? text(current.activeForm ?? current.content, 200) : list.length ? `${list.length} tasks` : '' };
    }
    case 'TaskCreate':
    case 'TaskUpdate':
    case 'TaskList':
    case 'TaskGet':
      return { kind: 'todo', title: text(a.subject ?? a.description ?? '') };
    case 'Task':
    case 'Agent':
      return { kind: 'task', title: text(a.description ?? a.prompt), source: typeof a.subagent_type === 'string' ? a.subagent_type : undefined };
    case 'AskUserQuestion':
      return { kind: 'question', title: text(a.questions?.[0]?.question) };
    case 'ExitPlanMode':
    case 'EnterPlanMode':
      return { kind: 'other', title: 'Plan' };
    case 'Skill':
      return { kind: 'other', title: text(a.skill ?? a.command ?? a.name) };
    default: {
      const first = a.command ?? a.file_path ?? a.path ?? a.pattern ?? a.url ?? a.query ?? a.description ?? a.prompt;
      return { kind: 'other', title: typeof first === 'string' ? oneLine(first, 400) : Object.keys(a).length ? oneLine(JSON.stringify(a), 300) : '' };
    }
  }
}

/** Pull a readable hint out of tool arguments that are still streaming in as partial JSON. */
export function previewTitle(raw: string): string | undefined {
  const m = raw.match(/"(?:command|file_path|notebook_path|path|pattern|url|query|description|prompt|skill)"\s*:\s*"((?:[^"\\]|\\.)*)/);
  if (!m) return undefined;
  try {
    return oneLine(JSON.parse(`"${m[1]}"`), 300);
  } catch {
    return oneLine(m[1], 300);
  }
}

function clip(value: unknown, max = 4000): unknown {
  if (typeof value === 'string') return value.length > max ? `${value.slice(0, max)}… [${value.length - max} more characters]` : value;
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => clip(v, max));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clip(v, max)]));
  return value;
}

/** Text of a tool_result block's content (a string, or a list of text / image blocks). */
export function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : JSON.stringify(content);
  const parts: string[] = [];
  for (const b of content) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
    else if (b.type === 'image') parts.push('[image]');
    else if (b.type === 'tool_reference' && b.tool_name) parts.push(`[tool: ${b.tool_name}]`);
  }
  return parts.join('\n');
}

interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

function diffFromHunks(file: string, hunks: Hunk[], kind: FileDiff['kind']): FileDiff {
  let added = 0;
  let removed = 0;
  const out = [`--- ${file}`, `+++ ${file}`];
  for (const h of hunks) {
    out.push(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`);
    for (const l of h.lines ?? []) {
      out.push(l);
      if (l.startsWith('+')) added++;
      else if (l.startsWith('-')) removed++;
    }
  }
  let diff = out.join('\n') + '\n';
  if (diff.length > 120_000) diff = diff.slice(0, 120_000) + '\n…(diff truncated)';
  return { path: file, kind, diff, added, removed };
}

/** File changes of an Edit / Write call, from the tool's structured output (or, failing that, its input). */
export function diffsFor(name: string, input: any, structured: any): FileDiff[] | undefined {
  if (!['Edit', 'MultiEdit', 'Write'].includes(name)) return undefined;
  const s = structured && typeof structured === 'object' ? structured : undefined;
  const file: string | undefined = s?.filePath ?? input?.file_path;
  if (!file) return undefined;
  // Held back for review by the machine owner: nothing was written.
  if (s?.staged) return undefined;
  if (name === 'Write') {
    const created = s ? s.type === 'create' : false;
    const hunks = Array.isArray(s?.structuredPatch) ? (s.structuredPatch as Hunk[]) : [];
    if (hunks.length) return [diffFromHunks(file, hunks, created ? 'add' : 'update')];
    const after = typeof s?.content === 'string' ? s.content : typeof input?.content === 'string' ? input.content : undefined;
    if (after === undefined) return undefined;
    if (!s) return [makeDiff(file, null, after, 'update')];
    // An update without the previous content (too large to include) cannot be diffed honestly.
    if (!created && typeof s.originalFile !== 'string') return undefined;
    return [makeDiff(file, created ? null : s.originalFile, after, created ? 'add' : 'update')];
  }
  const hunks = Array.isArray(s?.structuredPatch) ? (s.structuredPatch as Hunk[]) : [];
  if (hunks.length) return [diffFromHunks(file, hunks, 'update')];
  const oldS = s?.oldString ?? input?.old_string;
  const newS = s?.newString ?? input?.new_string;
  if (typeof oldS === 'string' && typeof newS === 'string') {
    if (typeof s?.originalFile === 'string') {
      const before = s.originalFile as string;
      const after = s.replaceAll ? before.split(oldS).join(newS) : before.replace(oldS, () => newS);
      return [makeDiff(file, before, after, 'update')];
    }
    return [makeDiff(file, oldS.endsWith('\n') ? oldS : `${oldS}\n`, newS.endsWith('\n') ? newS : `${newS}\n`, 'update')];
  }
  return undefined;
}

const TODO_STATUS: Record<string, TodoEntry['status']> = { pending: 'pending', in_progress: 'in_progress', completed: 'completed' };

function todosFrom(list: unknown): TodoEntry[] {
  if (!Array.isArray(list)) return [];
  return list.map((t: any) => ({ text: String(t?.content ?? t?.activeForm ?? '').trim(), status: TODO_STATUS[String(t?.status)] ?? 'pending' })).filter((t) => t.text);
}

const API_ERRORS: Record<string, string> = {
  authentication_failed: 'Claude Code could not authenticate. Sign in again (Settings → Outside clients), or check the provider’s token.',
  oauth_org_not_allowed: 'This account’s organisation is not allowed to use Claude Code.',
  account_on_hold: 'The account is on hold.',
  verification_required: 'The account needs to be verified before it can be used.',
  billing_error: 'The request was rejected for billing reasons (out of credit or no active plan).',
  rate_limit: 'The usage limit was reached.',
  overloaded: 'The service is overloaded.',
  invalid_request: 'The request was rejected as invalid.',
  model_not_found: 'The selected model is not available for this account or endpoint.',
  server_error: 'The service returned a server error.',
  max_output_tokens: 'The response hit the output limit.',
  cloud_credential_error: 'The cloud provider credentials were rejected.',
};

interface TextBlock {
  kind: 'text' | 'thinking';
  item?: AssistantItem | ReasoningItem;
  text: string;
  start: number;
  done: boolean;
}

interface ToolBlock {
  kind: 'tool';
  id: string;
  raw: string;
  lastPreview: number;
  done: boolean;
}

interface ToolState {
  item: ToolItem;
  name: string;
  input: unknown;
  start: number;
  /** The call belongs to a sub-agent and is only listed under its parent Task row. */
  child?: boolean;
}

export class ClaudeMapper {
  private readonly sink: MapperSink;
  private chain: Promise<unknown> = Promise.resolve();
  private msgId = '';
  private blocks = new Map<number, TextBlock | ToolBlock>();
  private tools = new Map<string, ToolState>();
  private waiters = new Map<string, (() => void)[]>();
  private retryNotice?: NoticeItem;
  private compaction?: CompactionItem;
  private childLines = new Map<string, number>();
  /** Tool calls made by sub-agents: call id → id of the call that started the sub-agent. */
  private childCalls = new Map<string, string>();
  /** Items produced by each assistant message, so a message Claude Code retracts can be removed. */
  private byUuid = new Map<string, Item[]>();

  /** The last API-level failure reported on an assistant message (shown if the turn ends in error). */
  lastApiError?: { kind: string; text: string };
  /** Tokens occupied by the most recent main-thread request: prompt (incl. cache) and its output. */
  context = { input: 0, output: 0 };
  /** Main model of the session, from system/init. */
  model?: string;

  constructor(sink: MapperSink) {
    this.sink = sink;
  }

  /** Run `fn` after everything queued before it; keeps stream handling and permission lookups in order. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => {});
    return next;
  }

  handle(msg: SdkMessage): Promise<void> {
    return this.serial(() => this.dispatch(msg));
  }

  // ───────────────────────── permission prompts ─────────────────────────

  /**
   * The transcript row for a tool call that needs the user's decision. The permission request can
   * overtake the stream events of the same call, so give those a moment to arrive first.
   */
  async toolItemFor(toolUseId: string, name: string, input: unknown, opts: { child?: boolean } = {}): Promise<ToolItem> {
    // Sub-agent calls are not streamed into the transcript, so there is nothing to wait for:
    // the request gets a row of its own, which the call's result completes later.
    const child = !!opts.child || this.childCalls.has(toolUseId);
    if (!this.tools.has(toolUseId) && !child) {
      await new Promise<void>((resolve) => {
        const list = this.waiters.get(toolUseId) ?? [];
        list.push(resolve);
        this.waiters.set(toolUseId, list);
        setTimeout(resolve, 1500).unref?.();
      });
    }
    return this.serial(async () => {
      const st = await this.ensureTool(toolUseId, name, child);
      const d = describeTool(name, input, this.sink.cwd);
      st.name = name;
      st.input = input;
      st.item.name = name;
      st.item.kind = d.kind;
      st.item.title = d.title || st.item.title;
      st.item.source = d.source;
      st.item.input = clip(input);
      return st.item;
    });
  }

  /** Mark a call as running again once the user allowed it. */
  resumeTool(item: ToolItem): Promise<void> {
    return this.serial(async () => {
      if (item.status !== 'pending') return;
      item.status = 'running';
      await this.sink.touch(item);
    });
  }

  // ───────────────────────── stream handling ─────────────────────────

  private async dispatch(msg: SdkMessage): Promise<void> {
    switch (msg.type) {
      case 'stream_event':
        if (!msg.parent_tool_use_id) await this.onStreamEvent(msg.event ?? {});
        return;
      case 'assistant':
        await this.onAssistant(msg);
        return;
      case 'user':
        await this.onUser(msg);
        return;
      case 'system':
        await this.onSystem(msg);
        return;
      case 'auth_status':
        if (msg.error) this.lastApiError = { kind: 'authentication_failed', text: String(msg.error) };
        return;
      default:
        return;
    }
  }

  private async ensureTool(id: string, name: string, child = false): Promise<ToolState> {
    let st = this.tools.get(id);
    if (!st) {
      const d = describeTool(name, {}, this.sink.cwd);
      const item = await this.sink.add({ type: 'tool', kind: d.kind, name, title: '', status: 'running' });
      st = { item, name, input: {}, start: Date.now(), child };
      this.tools.set(id, st);
    }
    const waiting = this.waiters.get(id);
    if (waiting) {
      this.waiters.delete(id);
      for (const w of waiting) w();
    }
    return st;
  }

  private async clearRetryNotice(): Promise<void> {
    if (!this.retryNotice) return;
    const n = this.retryNotice;
    this.retryNotice = undefined;
    await this.sink.remove(n);
  }

  private async onStreamEvent(e: any): Promise<void> {
    switch (e.type) {
      case 'message_start': {
        await this.settleBlocks();
        this.blocks.clear();
        this.msgId = e.message?.id ?? '';
        // A new response started, so an earlier failed request was recovered from.
        this.lastApiError = undefined;
        const u = e.message?.usage ?? {};
        this.context = { input: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0), output: u.output_tokens ?? 0 };
        await this.clearRetryNotice();
        return;
      }
      case 'content_block_start': {
        const b = e.content_block ?? {};
        if (b.type === 'text') this.blocks.set(e.index, { kind: 'text', text: '', start: Date.now(), done: false });
        else if (b.type === 'thinking') this.blocks.set(e.index, { kind: 'thinking', text: '', start: Date.now(), done: false });
        else if (b.type === 'tool_use' || b.type === 'server_tool_use' || b.type === 'mcp_tool_use') {
          this.blocks.set(e.index, { kind: 'tool', id: b.id, raw: '', lastPreview: 0, done: false });
          await this.ensureTool(b.id, b.name ?? '');
        }
        if (b.type === 'text' && typeof b.text === 'string' && b.text) await this.appendText(e.index, b.text);
        return;
      }
      case 'content_block_delta': {
        const d = e.delta ?? {};
        if (d.type === 'text_delta' && d.text) await this.appendText(e.index, d.text);
        else if (d.type === 'thinking_delta' && d.thinking) await this.appendText(e.index, d.thinking);
        else if (d.type === 'input_json_delta' && d.partial_json) {
          const b = this.blocks.get(e.index);
          if (b?.kind !== 'tool') return;
          b.raw += d.partial_json;
          const now = Date.now();
          if (now - b.lastPreview < 250) return;
          b.lastPreview = now;
          const st = this.tools.get(b.id);
          const title = previewTitle(b.raw);
          if (st && title && title !== st.item.title) {
            st.item.title = title;
            await this.sink.touch(st.item);
          }
        }
        return;
      }
      case 'message_delta':
        if (typeof e.usage?.output_tokens === 'number') this.context.output = e.usage.output_tokens;
        return;
      case 'message_stop':
        await this.settleBlocks();
        return;
      default:
        return;
    }
  }

  private async appendText(index: number, text: string): Promise<void> {
    const b = this.blocks.get(index);
    if (!b || b.kind === 'tool' || b.done) return;
    if (!b.item) {
      b.item = b.kind === 'text' ? await this.sink.add({ type: 'assistant', text: '', streaming: true }) : await this.sink.add({ type: 'reasoning', text: '', streaming: true });
    }
    b.text += text;
    this.sink.delta(b.item.id, 'text', text);
  }

  private async finishTextBlock(b: TextBlock, text: string, durationMs?: number): Promise<void> {
    b.done = true;
    b.text = text;
    if (!b.item) {
      if (!text.trim()) return;
      b.item = b.kind === 'text' ? await this.sink.add({ type: 'assistant', text, streaming: false }) : await this.sink.add({ type: 'reasoning', text, streaming: false, durationMs });
      return;
    }
    if (!text.trim()) {
      await this.sink.remove(b.item);
      b.item = undefined;
      return;
    }
    b.item.text = text;
    b.item.streaming = false;
    if (b.item.type === 'reasoning') b.item.durationMs = durationMs ?? Date.now() - b.start;
    await this.sink.update(b.item);
  }

  /** Close whatever is still streaming with the text received so far. */
  private async settleBlocks(): Promise<void> {
    for (const b of this.blocks.values()) {
      if (b.kind !== 'tool' && !b.done) await this.finishTextBlock(b, b.text);
    }
  }

  // ───────────────────────── complete messages ─────────────────────────

  private async onAssistant(msg: SdkMessage): Promise<void> {
    const content: any[] = Array.isArray(msg.message?.content) ? msg.message.content : [];
    if (msg.parent_tool_use_id) {
      await this.onChildActivity(msg.parent_tool_use_id, content);
      return;
    }
    if (msg.error) {
      // Claude Code reports API failures as a synthetic assistant message carrying the error text.
      const text = content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n').trim();
      this.lastApiError = { kind: String(msg.error), text: text || API_ERRORS[String(msg.error)] || String(msg.error) };
      await this.settleBlocks();
      return;
    }
    if (Array.isArray(msg.supersedes)) await this.retract(msg.supersedes);
    const produced: Item[] = [];
    const streamed = msg.message?.id && msg.message.id === this.msgId;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text' || block.type === 'thinking') {
        const kind = block.type === 'text' ? 'text' : 'thinking';
        const text: string = (kind === 'text' ? block.text : block.thinking) ?? '';
        const candidates = streamed ? [...this.blocks.entries()].filter(([, b]) => b.kind === kind).sort((a, b) => a[0] - b[0]).map(([, b]) => b as TextBlock) : [];
        const open = candidates.find((b) => !b.done);
        let target: TextBlock | undefined;
        if (open) {
          await this.finishTextBlock(open, text, kind === 'thinking' ? msg.thinking_duration_ms : undefined);
          target = open;
        } else if (!candidates.some((b) => b.text === text)) {
          // Nothing was streamed for this block (partial messages off, or a replayed message).
          target = { kind, text, start: Date.now(), done: false };
          await this.finishTextBlock(target, text, kind === 'thinking' ? (msg.thinking_duration_ms ?? 0) : undefined);
        }
        if (target?.item) produced.push(target.item);
      } else if (block.type === 'tool_use' || block.type === 'server_tool_use' || block.type === 'mcp_tool_use') {
        const st = await this.ensureTool(block.id, block.name ?? '');
        for (const b of this.blocks.values()) if (b.kind === 'tool' && b.id === block.id) b.done = true;
        const d = describeTool(block.name ?? st.name, block.input, this.sink.cwd);
        st.name = block.name ?? st.name;
        st.input = block.input;
        st.item.name = st.name;
        st.item.kind = d.kind;
        st.item.title = d.title || st.item.title;
        st.item.source = d.source;
        st.item.input = clip(block.input);
        // A plan is what the user is being asked to approve, so show it on the row.
        if (st.name === 'ExitPlanMode' && typeof block.input?.plan === 'string') st.item.output = block.input.plan;
        await this.sink.touch(st.item);
        produced.push(st.item);
      } else if (typeof block.type === 'string' && block.type.endsWith('_tool_result') && block.tool_use_id) {
        // Results of tools the API ran itself (web search, web fetch, code execution).
        await this.completeTool(block.tool_use_id, { content: summariseServerResult(block), is_error: isServerToolError(block) }, undefined);
      }
    }
    if (typeof msg.uuid === 'string' && produced.length) this.byUuid.set(msg.uuid, [...(this.byUuid.get(msg.uuid) ?? []), ...produced]);
  }

  /** Remove what earlier messages showed when Claude Code replaces them (refusal fallback, unparsable tool call). */
  private async retract(uuids: unknown[]): Promise<void> {
    for (const u of uuids) {
      const items = typeof u === 'string' ? this.byUuid.get(u) : undefined;
      if (!items) continue;
      this.byUuid.delete(u as string);
      for (const it of items) {
        for (const [id, st] of this.tools) if (st.item.id === it.id) this.tools.delete(id);
        await this.sink.remove(it);
      }
    }
  }

  /** The call that started the (possibly nested) sub-agent a message belongs to. */
  private rootCall(parentId: string): string {
    let id = parentId;
    for (let i = 0; i < 20 && this.childCalls.has(id); i++) id = this.childCalls.get(id)!;
    return id;
  }

  /** A sub-agent's tool calls are listed under its parent Task row instead of flooding the transcript. */
  private async onChildActivity(parentId: string, content: any[]): Promise<void> {
    const rootId = this.rootCall(parentId);
    const parent = this.tools.get(rootId);
    for (const block of content) {
      if (block?.type !== 'tool_use' || typeof block.id !== 'string') continue;
      this.childCalls.set(block.id, parentId);
      // A row created for this call's permission request learns its arguments now.
      const own = this.tools.get(block.id);
      if (own?.child) {
        const d = describeTool(block.name ?? own.name, block.input, this.sink.cwd);
        own.name = block.name ?? own.name;
        own.input = block.input;
        Object.assign(own.item, { name: own.name, kind: d.kind, title: d.title || own.item.title, source: d.source, input: clip(block.input) });
        await this.sink.touch(own.item);
      }
      if (!parent) continue;
      const n = this.childLines.get(rootId) ?? 0;
      if (n >= 200) continue;
      this.childLines.set(rootId, n + 1);
      const d = describeTool(block.name ?? '', block.input, this.sink.cwd);
      this.sink.delta(parent.item.id, 'output', `${block.name ?? 'tool'}${d.title ? ` ${oneLine(d.title, 160)}` : ''}\n`);
    }
  }

  private async onUser(msg: SdkMessage): Promise<void> {
    const content = msg.message?.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (block?.type !== 'tool_result' || !block.tool_use_id) continue;
      // Inside a sub-agent only the calls that got a row of their own (a permission request) are completed.
      if (msg.parent_tool_use_id && !this.tools.get(block.tool_use_id)?.child) continue;
      await this.completeTool(block.tool_use_id, block, msg.tool_use_result);
    }
  }

  private async completeTool(id: string, block: { content?: unknown; is_error?: boolean }, structured: unknown): Promise<void> {
    const st = this.tools.get(id) ?? (await this.ensureTool(id, ''));
    const item = st.item;
    const failed = !!block.is_error;
    const s = structured && typeof structured === 'object' ? (structured as Record<string, any>) : undefined;
    let text = resultText(block.content);
    if (st.name === 'Bash') {
      // The structured output keeps stdout and stderr apart and leaves out notes meant for the model.
      if (!failed && s && (typeof s.stdout === 'string' || typeof s.stderr === 'string')) {
        text = [s.stdout, s.stderr].filter((x) => typeof x === 'string' && x.trim()).join('\n');
      }
      text = text.replace(SHELL_NOTE, '').replace(/\s+$/, '');
      const code = failed ? text.match(/^Exit code (\d+)/) : null;
      item.exitCode = code ? Number(code[1]) : failed || s?.interrupted || s?.backgroundTaskId ? item.exitCode : 0;
    }
    const shown = truncateMiddle(text, item.kind === 'shell' ? UI_SHELL_CAP : UI_OUTPUT_CAP);
    // A plan stays visible on its row; everything else shows the tool's result.
    if (!(st.name === 'ExitPlanMode' && item.output && !failed)) item.output = shown.text;
    item.outputTruncated = shown.truncated || undefined;
    item.durationMs = Date.now() - st.start;
    if (failed) {
      // A refusal by the user comes back as an error result; keep it distinct from a real failure.
      item.status = item.approval?.state === 'denied' || item.status === 'declined' ? 'declined' : 'failed';
      item.error = oneLine(text, 300) || 'The tool failed.';
    } else {
      item.status = 'completed';
      item.error = undefined;
    }
    let diffs: FileDiff[] | undefined;
    if (!failed) {
      diffs = diffsFor(st.name, st.input, s);
      if (diffs?.length) item.diffs = diffs;
      if (st.name === 'Bash' && s?.backgroundTaskId) item.background = true;
    }
    await this.sink.update(item);
    // A command can change files whether or not it succeeded.
    if (st.name === 'Bash') this.sink.filesChanged();
    if (failed) return;
    if (diffs?.length) this.sink.filesChanged({ added: diffs.reduce((n, d) => n + d.added, 0), removed: diffs.reduce((n, d) => n + d.removed, 0) });
    else if (st.name === 'NotebookEdit') this.sink.filesChanged();
    if (st.name === 'TodoWrite' && !st.child) {
      const todos = todosFrom(s?.newTodos ?? (st.input as any)?.todos);
      if (todos.length) await this.sink.add({ type: 'todo', todos });
    }
  }

  private async onSystem(msg: SdkMessage): Promise<void> {
    switch (msg.subtype) {
      case 'init':
        if (typeof msg.model === 'string') this.model = msg.model;
        return;
      case 'status':
        if (msg.status === 'compacting') {
          this.compaction ??= await this.sink.add({ type: 'compaction', auto: true, streaming: true });
        } else if (this.compaction && msg.compact_result === 'failed') {
          const c = this.compaction;
          this.compaction = undefined;
          await this.sink.update({ ...c, streaming: false, note: `Compaction failed${msg.compact_error ? `: ${msg.compact_error}` : ''}` });
        }
        return;
      case 'compact_boundary': {
        const meta = msg.compact_metadata ?? {};
        // Token figures only: Claude Code keeps its summary to itself, so this is a display note, not a summary.
        const note = typeof meta.pre_tokens === 'number' ? `Context compacted: ${meta.pre_tokens.toLocaleString('en-US')} → ${typeof meta.post_tokens === 'number' ? meta.post_tokens.toLocaleString('en-US') : '?'} tokens` : undefined;
        const auto = meta.trigger !== 'manual';
        if (this.compaction) {
          const c = this.compaction;
          this.compaction = undefined;
          await this.sink.update({ ...c, auto, streaming: false, note });
        } else await this.sink.add({ type: 'compaction', auto, streaming: false, note });
        if (typeof meta.post_tokens === 'number') this.context = { input: meta.post_tokens, output: 0 };
        return;
      }
      case 'api_retry': {
        const reason = API_ERRORS[String(msg.error)] ?? 'The request failed.';
        const text = `${reason} Retrying in ${Math.max(1, Math.round((msg.retry_delay_ms ?? 0) / 1000))}s (${msg.attempt}/${msg.max_retries})`;
        if (this.retryNotice) this.retryNotice = await this.sink.update({ ...this.retryNotice, text });
        else this.retryNotice = await this.sink.add({ type: 'notice', level: 'warn', text, code: 'RETRY' });
        return;
      }
      case 'model_refusal_fallback':
      case 'model_refusal_no_fallback':
        if (Array.isArray(msg.retracted_message_uuids)) await this.retract(msg.retracted_message_uuids);
        if (typeof msg.content === 'string' && msg.content.trim()) await this.sink.add({ type: 'notice', level: 'warn', text: msg.content.trim(), code: 'REFUSAL' });
        return;
      case 'permission_denied': {
        const st = msg.tool_use_id ? this.tools.get(msg.tool_use_id) : undefined;
        if (st && (st.item.status === 'running' || st.item.status === 'pending')) {
          st.item.status = 'declined';
          st.item.error = oneLine(String(msg.message ?? msg.decision_reason ?? 'Not permitted in the current mode'), 300);
          await this.sink.touch(st.item);
        }
        return;
      }
      case 'informational':
        if ((msg.level === 'warning' || msg.level === 'notice') && typeof msg.content === 'string' && msg.content.trim()) {
          await this.sink.add({ type: 'notice', level: msg.level === 'warning' ? 'warn' : 'info', text: msg.content.trim() });
        }
        return;
      case 'local_command_output':
        // Output of a slash command Claude Code ran locally (/cost, /context…).
        if (typeof msg.content === 'string' && msg.content.trim()) await this.sink.add({ type: 'assistant', text: msg.content.trim(), streaming: false });
        return;
      default:
        return;
    }
  }

  /** Settle everything that is still streaming; called once when the turn ends. */
  finish(): Promise<void> {
    return this.serial(async () => {
      await this.settleBlocks();
      await this.clearRetryNotice();
      if (this.compaction) {
        const c = this.compaction;
        this.compaction = undefined;
        await this.sink.update({ ...c, streaming: false });
      }
      for (const list of this.waiters.values()) for (const w of list) w();
      this.waiters.clear();
    });
  }
}

function isServerToolError(block: any): boolean {
  const c = block?.content;
  return !!c && !Array.isArray(c) && typeof c === 'object' && typeof c.type === 'string' && c.type.endsWith('_error');
}

function summariseServerResult(block: any): string {
  const c = block?.content;
  if (Array.isArray(c)) {
    return c
      .map((r: any) => (r?.title && r?.url ? `${r.title}\n${r.url}` : typeof r?.text === 'string' ? r.text : ''))
      .filter(Boolean)
      .join('\n\n');
  }
  if (c && typeof c === 'object') return String(c.error_code ?? c.stdout ?? c.url ?? '');
  return typeof c === 'string' ? c : '';
}

export function apiErrorMessage(kind: string | undefined, detail?: string): string {
  const base = kind ? API_ERRORS[kind] : undefined;
  const d = detail?.trim();
  if (base && d && d !== base) return `${base} ${d}`;
  return base ?? d ?? 'Claude Code reported an error.';
}
