import fsp from 'node:fs/promises';
import path from 'node:path';
import type { AssistantItem, CompactionItem, ContextParts, ID, Item, NoticeItem, ReasoningItem, Settings, Thread, ToolItem, ToolKind, UsageInfo } from '../../../shared/types.ts';
import { ProviderError } from '../../net.ts';
import { threadDir } from '../../paths.ts';
import type { ResolvedModel } from '../../providers/registry.ts';
import type { Store } from '../../store.ts';
import { abortError, errMessage, isAbort, newId, oneLine, sleep, truncateMiddle } from '../../util.ts';
import { historyFromItems } from '../handoff.ts';
import type { Engine, EngineHost, NewItem, TurnContext, TurnInput, TurnOutcome } from '../types.ts';
import { isMcpBinding } from '../../mcp/manager.ts';
import type { McpBinding, McpManager } from '../../mcp/manager.ts';
import { allowedCommands, decide, newGrants, rememberCommand } from './permissions.ts';
import type { Decision, ThreadGrants } from './permissions.ts';
import { COMMIT_SYSTEM, COMPACT_REQUEST, COMPACT_SYSTEM, TITLE_SYSTEM, buildSystemPrompt } from './prompt.ts';
import { SUBAGENT_NOTE, isTaskBinding, taskBinding } from './subagent.ts';
import { completeText, streamModel } from './protocols/index.ts';
import type { AssistantMsg, AssistantPart, HistoryMsg, ModelRequest, StopReason, ToolMsg, ToolSpec, UserPart } from './protocols/types.ts';
import { ToolError } from './tools/core.ts';
import type { ToolEnv, ToolResult } from './tools/core.ts';
import { goalTools } from './tools/goal.ts';
import { threadTools } from './tools/threads.ts';
import { toolsFor, validateArgs } from './tools/profiles.ts';
import type { ToolBinding } from './tools/profiles.ts';
import { killJob, killThreadJobs, resolveShell } from './tools/shell.ts';
import type { Job } from './tools/shell.ts';

const MAX_STEPS = 600;
const SUB_MAX_STEPS = 200;
/** A failed model request is asked again up to this many times, waiting 1, 2, 4, 8, 16 s. */
const MAX_RETRIES = 5;
/** Fraction of the context window at which old tool output starts being cleared. */
const PRUNE_AT = 0.6;
/** Messages at the end of the history that are never touched by pruning. */
const PRUNE_KEEP_RECENT = 12;
const PRUNE_MIN_OUTPUT = 1500;
const PRUNE_MIN_SAVING = 8000;
const REPEAT_NUDGES = [3, 5, 8];
const UI_OUTPUT_CAP = 200_000;

// An answer with nothing in it. Gemini does this now and then — Google's own recordings of it
// show two empty answers in a row followed by a good one — and so do relays that translate
// between protocols. The model is asked again, and told why (a note at the end of the
// conversation that is not kept): Gemini CLI does the same, up to three more times with a
// growing pause, which is what Gemini models get here; other models get one more try.
const EMPTY_NUDGE = '[System note: your previous response was empty — no answer and no tool call. Give the user your answer, or call a tool, now.]';
const THINKING_ONLY_NUDGE = '[System note: your previous response contained only thinking — no answer and no tool call. Give the user your answer, or call a tool, now.]';
/** Tunable by tests, which have no reason to wait. */
export const EMPTY_ANSWER = { geminiRetries: 3, otherRetries: 1, baseDelayMs: 1000 };

/** What a reader would actually see: zero-width characters and HTML comments are nothing. */
function visibleText(s: string): string {
  let out = s.replace(/[\u200B-\u200F\uFEFF]/g, '');
  for (let prev = ''; prev !== out; ) {
    prev = out;
    out = out.replace(/<!--[\s\S]*?-->/g, '');
  }
  return out.trim();
}

type ToolCall = Extract<AssistantPart, { t: 'tool_call' }>;

function missingResult(call: ToolCall): ToolMsg {
  return {
    role: 'tool', callId: call.id, name: call.name, custom: call.custom, isError: true,
    output: 'Interrupted before a result was recorded. Check the current state before retrying.',
  };
}

/** Results belong immediately after the assistant that requested them. Older versions
 * sometimes wrote them after the next user message. Never reuse an id across assistants. */
function repairToolGroups(history: HistoryMsg[]): HistoryMsg[] {
  const fixed: HistoryMsg[] = [];
  for (let i = 0; i < history.length; i++) {
    const m = history[i];
    if (m.role === 'tool') continue; // Orphan: not valid on the wire.
    fixed.push(m);
    if (m.role !== 'assistant') continue;
    const calls = m.parts.filter((p): p is ToolCall => p.t === 'tool_call');
    if (!calls.length) continue;
    const results = new Map<string, ToolMsg>();
    const following = [];
    while (i + 1 < history.length && history[i + 1].role !== 'assistant') {
      const next = history[++i];
      if (next.role === 'user') following.push(next);
      else if (next.role === 'tool') {
        const prev = results.get(next.callId);
        if (!prev || (prev.isError && !next.isError)) results.set(next.callId, next);
      }
    }
    for (const call of calls) {
      fixed.push(results.get(call.id) ?? missingResult(call));
      results.delete(call.id);
    }
    for (const user of following) fixed.push(user);
  }
  return fixed.length === history.length && fixed.every((m, i) => history[i] === m) ? history : fixed;
}

interface StepResult {
  message: AssistantMsg;
  stop: StopReason;
  detail?: string;
  toolItems: Map<string, ToolItem>;
  /** The provider said how much of the context the request used. */
  reportedUsage: boolean;
}

/** What the model is told when a background command it started has ended. */
function jobNote(j: { id: string; command: string; exitCode: number | null; seconds: number; tail: string }): string {
  const tail = j.tail.trim();
  const head = '[Background command finished] `' + oneLine(j.command, 300) + '` (job ' + j.id + ') exited with code ' + (j.exitCode ?? 'unknown') + ' after ' + j.seconds + 's.';
  return tail ? head + String.fromCharCode(10) + 'Last output:' + String.fromCharCode(10) + tail : head;
}

/**
 * Replace the large tool outputs of older steps by a short stub (the call itself stays, so the
 * model still knows what it did and can run it again). Returns undefined when there is too
 * little to gain: rewriting history costs the provider's prompt cache from that point on.
 */
export function pruneToolOutputs(history: HistoryMsg[]): { history: HistoryMsg[]; savedChars: number; cleared: number } | undefined {
  const limit = history.length - PRUNE_KEEP_RECENT;
  let saved = 0;
  let cleared = 0;
  const out = history.map((m, i) => {
    if (i >= limit || m.role !== 'tool' || m.output.length < PRUNE_MIN_OUTPUT || m.output.startsWith(PRUNED_MARK)) return m;
    const head = m.output.slice(0, 300).trimEnd();
    const stub = `${PRUNED_MARK} (${m.output.length} characters) to save context. It began:\n${head}\n…]`;
    saved += m.output.length - stub.length;
    cleared++;
    return { ...m, output: stub, images: undefined };
  });
  return saved >= PRUNE_MIN_SAVING ? { history: out, savedChars: saved, cleared } : undefined;
}

const PRUNED_MARK = '[Old tool result cleared';

/** Characters of text in the history, and how many pictures it carries. */
function historyChars(history: HistoryMsg[]): { text: number; images: number } {
  let text = 0;
  let images = 0;
  for (const m of history) {
    if (m.role === 'user') {
      for (const p of m.parts) {
        if (p.t === 'text') text += p.text.length;
        else images++;
      }
    } else if (m.role === 'assistant') {
      for (const p of m.parts) {
        if (p.t === 'text' || p.t === 'reasoning') text += p.text.length;
        else if (p.t === 'tool_call') text += (p.input ?? JSON.stringify(p.args)).length + p.name.length;
      }
    } else {
      text += m.output.length;
      images += m.images?.length ?? 0;
    }
  }
  return { text, images };
}

/**
 * What a request puts in the context window, by kind (rough tokens): the system prompt less its
 * skills list, the tool definitions, the skills list, the conversation, and the pictures in it.
 */
function contextParts(system: string, specs: ToolSpec[], history: HistoryMsg[]): ContextParts {
  const at = system.indexOf('\n\n# Skills\n');
  const end = at < 0 ? -1 : system.indexOf('\n\n# ', at + 4);
  const skillsText = at < 0 ? '' : system.slice(at, end < 0 ? undefined : end);
  const h = historyChars(history);
  const tok = (chars: number) => Math.ceil(chars / 3.2);
  return {
    system: tok(system.length - skillsText.length),
    tools: tok(JSON.stringify(specs).length),
    skills: tok(skillsText.length),
    skillCount: skillsText ? skillsText.split('\n').filter((l) => l.startsWith('- ')).length : 0,
    messages: tok(h.text),
    other: tok(h.images * 4000),
  };
}

/** Rough token estimate when the provider has not reported usage yet. */
function estimateTokens(history: HistoryMsg[]): number {
  let chars = 0;
  for (const m of history) {
    if (m.role === 'user') for (const p of m.parts) chars += p.t === 'text' ? p.text.length : 4000;
    else if (m.role === 'assistant') {
      for (const p of m.parts) {
        if (p.t === 'text' || p.t === 'reasoning') chars += p.text.length;
        else if (p.t === 'tool_call') chars += (p.input ?? JSON.stringify(p.args)).length + p.name.length;
      }
    } else chars += m.output.length + (m.images?.length ?? 0) * 4000;
  }
  return Math.ceil(chars / 3.2);
}

/** Text the harness puts in a user message on its own (job notes, interruptions, continuations). */
const HARNESS_NOTE = /^(\[Background command finished\]|\[The user interrupted|Your previous message was cut off)/;

function userMessage(input: TurnInput): HistoryMsg {
  const parts: UserPart[] = [];
  const files = input.attachments.filter((a) => a.kind === 'file' && a.path);
  let text = input.text;
  if (files.length) text += `\n\nAttached files:\n${files.map((f) => `- ${f.path}`).join('\n')}`;
  for (const a of input.attachments) if (a.kind === 'image' && a.path) parts.push({ t: 'image', mediaType: a.mediaType, path: a.path });
  parts.push({ t: 'text', text });
  return { role: 'user', parts };
}

function clip(value: unknown, max = 4000): unknown {
  if (typeof value === 'string') return value.length > max ? `${value.slice(0, max)}… [${value.length - max} more characters]` : value;
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => clip(v, max));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clip(v, max)]));
  return value;
}

/** Pull a human-readable hint out of tool arguments that are still streaming in. */
function previewTitle(raw: string): string | undefined {
  const m = raw.match(/"(?:command|file_path|path|pattern|url|dir_path|query|prompt)"\s*:\s*"((?:[^"\\]|\\.)*)/);
  if (m) {
    try {
      return oneLine(JSON.parse(`"${m[1]}"`), 300);
    } catch {
      return oneLine(m[1], 300);
    }
  }
  const p = raw.match(/\*\*\* (?:Add|Update|Delete) File: (.+)/);
  return p ? p[1].trim() : undefined;
}

/**
 * The built-in agent loop: speaks each provider's native protocol and presents each model
 * family with the tool vocabulary it knows.
 */
/**
 * What a tool call gives; or, once the user stopped it and it has not ended a moment later (a
 * tool that does not watch its signal), an abort: the turn goes on without it.
 */
function untilStopped<T>(work: Promise<T>, stop: AbortSignal, graceMs = 3000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    const onStop = () => {
      timer = setTimeout(() => reject(abortError()), graceMs);
    };
    const settle = () => {
      clearTimeout(timer);
      stop.removeEventListener('abort', onStop);
    };
    if (stop.aborted) onStop();
    else stop.addEventListener('abort', onStop, { once: true });
    work.then(
      (v) => {
        settle();
        resolve(v);
      },
      (e) => {
        settle();
        reject(e);
      },
    );
  });
}

export class NativeEngine implements Engine {
  readonly id = 'native' as const;
  private readonly store: Store;
  private histories = new Map<ID, HistoryMsg[]>();
  private loading = new Map<ID, Promise<HistoryMsg[]>>();
  private grants = new Map<ID, ThreadGrants>();
  private writeChains = new Map<ID, Promise<void>>();
  private unsaved = new Set<ID>();
  private mcp?: McpManager;
  private host?: EngineHost;
  /** Background commands that ended and that the model has not been told about yet, per thread. */
  private finishedJobs = new Map<ID, { id: string; command: string; exitCode: number | null; seconds: number; tail: string }[]>();
  /** The last tool call of each turn and how often it has been repeated back to back. */
  private repeats = new WeakMap<TurnContext, { key: string; n: number }>();
  /** Contexts that belong to a sub-agent, with the rows of theirs that were made visible. */
  private subs = new WeakMap<TurnContext, { visible: Set<ID> }>();
  /** Tool calls running now, by row id: aborting one stops that call alone (the user's stop button). */
  private stoppers = new Map<ID, AbortController>();
  /** Background commands still running, by the id of the row that started them. */
  private jobRows = new Map<ID, string>();

  constructor(store: Store) {
    this.store = store;
  }

  bindHost(host: EngineHost): void {
    this.host = host;
  }

  /**
   * A background command ended by itself. The model is told at the next opportunity: in the
   * turn that is running, or in a turn started for the purpose when the thread is idle
   * (Claude Code, Kimi Code and Grok Build all report completions this way instead of making
   * the model poll).
   */
  private jobFinished(threadId: ID, job: Job): void {
    if (job.killed) return;
    const list = this.finishedJobs.get(threadId) ?? [];
    list.push({ id: job.id, command: job.command, exitCode: job.exitCode ?? null, seconds: Math.max(0, Math.round(((job.endedAt ?? Date.now()) - job.startedAt) / 1000)), tail: job.buf.toString().slice(-1500) });
    this.finishedJobs.set(threadId, list);
    this.host?.wake(threadId, `Background command finished (exit code ${job.exitCode ?? 'unknown'}): ${oneLine(job.command, 160)}`);
  }

  /**
   * News of ended background commands the model has not been told yet: a turn that ended before
   * its next step (output or step limit, a refusal, an error, an interrupt) leaves it waiting.
   */
  hasPendingNotes(threadId: ID): boolean {
    return !!this.finishedJobs.get(threadId)?.length;
  }

  /**
   * Stop one running tool call, its row being `itemId`: a command (the model is told the user
   * stopped it and the turn goes on), a sub-agent, or a background command. False when this engine
   * runs nothing for that row.
   */
  stopTool(_threadId: ID, itemId: ID): boolean {
    const stop = this.stoppers.get(itemId);
    if (stop) {
      stop.abort();
      return true;
    }
    const job = this.jobRows.get(itemId);
    return !!job && killJob(job);
  }

  private takeJobNotes(threadId: ID): string | undefined {
    const list = this.finishedJobs.get(threadId);
    if (!list?.length) return undefined;
    this.finishedJobs.delete(threadId);
    return list.map((j) => jobNote(j)).join('\n\n');
  }

  /** Offer the tools of the configured MCP servers next to the built-in ones. */
  useMcp(mcp: McpManager): void {
    this.mcp = mcp;
  }

  // ───────────── history persistence (append-only JSONL with resets) ─────────────

  private historyFile(threadId: ID): string {
    return path.join(threadDir(threadId), 'history.jsonl');
  }

  async history(threadId: ID): Promise<HistoryMsg[]> {
    const cached = this.histories.get(threadId) ?? this.loading.get(threadId);
    if (cached) return cached;
    // Two readers must not enqueue two repairs around somebody else's first new turn.
    const pending = this.loadHistory(threadId).finally(() => this.loading.delete(threadId));
    this.loading.set(threadId, pending);
    return pending;
  }

  private async loadHistory(threadId: ID): Promise<HistoryMsg[]> {
    let h: HistoryMsg[] = [];
    try {
      const text = await fsp.readFile(this.historyFile(threadId), 'utf8');
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line) as { m?: HistoryMsg; reset?: HistoryMsg[] };
          if (Array.isArray(rec.reset)) h = rec.reset;
          else if (rec.m) h.push(rec.m);
        } catch {
          /* torn line */
        }
      }
      if (text && !text.endsWith('\n')) await this.persist(threadId, '');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    const fixed = repairToolGroups(h);
    if (fixed !== h) {
      // The common crash case only needs the missing tail. Keep the original JSONL,
      // including a torn line, and append a reset only for repairs in the middle.
      if (!h.every((m, i) => fixed[i] === m)) return this.reset(threadId, fixed);
      for (let i = h.length; i < fixed.length; i++) this.push(threadId, h, fixed[i]);
    }
    // (A deleted thread is not kept: what still unwinds in it works on a copy nobody keeps.)
    if (!this.store.isDeleted(threadId)) this.histories.set(threadId, h);
    return h;
  }

  private persist(threadId: ID, line: string, history?: HistoryMsg[]): Promise<void> {
    const prev = this.writeChains.get(threadId) ?? Promise.resolve();
    // The array is append-only until replaced. Never include messages queued after this write.
    const through = history?.length;
    const next = prev
      .then(async () => {
        // A deleted thread keeps nothing on disk, whatever is still unwinding in it (an interrupt
        // the turn answers late writes its repairs then).
        if (this.store.isDeleted(threadId)) return;
        await fsp.mkdir(threadDir(threadId), { recursive: true });
        // A failed append can leave half a record. Re-establish the complete state on
        // the next successful write, without overwriting or gluing onto that fragment.
        const record = history && this.unsaved.has(threadId) ? '\n' + JSON.stringify({ reset: history.slice(0, through) }) : line;
        await fsp.appendFile(this.historyFile(threadId), record + '\n');
        this.unsaved.delete(threadId);
        // Deleted while the line was being written: take away the folder the write made.
        if (this.store.isDeleted(threadId)) await fsp.rm(threadDir(threadId), { recursive: true, force: true });
      })
      .catch((e) => {
        this.unsaved.add(threadId);
        console.error('[native] history write failed', errMessage(e));
      });
    this.writeChains.set(threadId, next);
    return next;
  }

  private push(threadId: ID, history: HistoryMsg[], ...msgs: HistoryMsg[]): void {
    for (const m of msgs) {
      history.push(m);
      void this.persist(threadId, JSON.stringify({ m }), history);
    }
  }

  private reset(threadId: ID, msgs: HistoryMsg[]): HistoryMsg[] {
    const h = [...msgs];
    if (!this.store.isDeleted(threadId)) this.histories.set(threadId, h);
    void this.persist(threadId, JSON.stringify({ reset: h }), h);
    return h;
  }

  private grantsFor(threadId: ID): ThreadGrants {
    let g = this.grants.get(threadId);
    if (!g) {
      g = newGrants();
      this.grants.set(threadId, g);
    }
    return g;
  }

  async dispose(threadId: ID): Promise<void> {
    killThreadJobs(threadId);
    await this.loading.get(threadId);
    await this.writeChains.get(threadId);
    this.histories.delete(threadId);
    this.grants.delete(threadId);
    this.writeChains.delete(threadId);
    this.unsaved.delete(threadId);
  }

  async fork(from: Thread, to: Thread, keepItems: Item[]): Promise<void> {
    const src = await this.history(from.id);
    // `marks` says how long the history was after each turn run here. Keep it up to the last
    // such turn that survives in the fork; turns run elsewhere are folded in later by `catchUp`.
    const marks = (from.engineState?.marks ?? {}) as Record<string, number>;
    const keptTurns = new Set(keepItems.map((i) => i.turnId));
    const keptMarks = Object.entries(marks).filter(([turnId]) => keptTurns.has(turnId));
    const len = keptMarks.length
      ? Math.max(...keptMarks.map(([, n]) => n))
      : Object.keys(marks).length
        ? 0 // nothing kept was run here: start empty and rebuild from the transcript
        : src.length; // a history that arrived complete (import)
    this.reset(to.id, structuredClone(repairToolGroups(src.slice(0, len))));
    if (keptMarks.length) to.engineState = { ...(to.engineState ?? {}), marks: Object.fromEntries(keptMarks) };
  }

  // ───────────── turn ─────────────

  private setup(ctx: TurnContext): { tools: ToolBinding[]; byName: Map<string, ToolBinding>; specs: ToolSpec[]; chatOnly: boolean; shell: ReturnType<typeof resolveShell> } {
    const { resolved, thread } = ctx;
    const session = this.store.sessions.get(thread.sessionId);
    const chatOnly = session?.kind === 'chat';
    const shell = resolveShell(ctx.settings);
    const freeform = resolved.provider.type === 'openai-responses' && resolved.model.family === 'gpt';
    const tools = toolsFor(resolved.model.profile ?? 'generic', { shell, freeform, chatOnly });
    if (!chatOnly && this.mcp) {
      const taken = new Set(tools.map((t) => t.spec.name));
      for (const b of this.mcp.bindings()) if (!taken.has(b.spec.name)) tools.push(b);
    }
    if (!chatOnly && !this.subs.has(ctx)) {
      const task = taskBinding(resolved.model.profile ?? 'generic');
      if (!tools.some((t) => t.spec.name === task.spec.name)) tools.push(task);
    }
    // The standing goal (`/goal`) is the conversation's; a sub-agent works on its own task.
    if (ctx.goal && !this.subs.has(ctx)) {
      const taken = new Set(tools.map((t) => t.spec.name));
      for (const b of goalTools(ctx.goal)) if (!taken.has(b.spec.name)) tools.push(b);
    }
    // Conversations the user referenced (`@` a chat): Codex's read_thread, for every model.
    if (ctx.threads && !this.subs.has(ctx)) {
      const taken = new Set(tools.map((t) => t.spec.name));
      for (const b of threadTools(ctx.threads)) if (!taken.has(b.spec.name)) tools.push(b);
    }
    return { tools, byName: new Map(tools.map((t) => [t.spec.name, t])), specs: tools.map((t) => t.spec), chatOnly, shell };
  }

  private baseRequest(ctx: TurnContext, system: string, history: HistoryMsg[], specs: ToolSpec[]): ModelRequest {
    const { resolved, thread } = ctx;
    return {
      provider: resolved.provider,
      model: resolved.model,
      system,
      history,
      tools: specs,
      effort: thread.effort,
      fast: thread.fast,
      cacheKey: thread.id,
      signal: ctx.signal,
      settings: ctx.settings,
      webSearch: resolved.provider.options?.webSearch !== 'off',
      purpose: 'turn',
    };
  }

  /**
   * Fold in the turns this engine did not run itself: a conversation imported without model
   * history, or turns an official CLI ran before the user switched to an API model.
   */
  private async catchUp(ctx: TurnContext, history: HistoryMsg[]): Promise<HistoryMsg[]> {
    const prior = await ctx.priorItems();
    if (!prior.length) return history;
    let from = 0;
    if (history.length) {
      // `marks` has one entry per turn run here. A non-empty history without marks came
      // complete (import, fork), so only turns after the last marked one can be missing.
      const marks = (ctx.thread.engineState?.marks ?? {}) as Record<string, number>;
      let lastSeen = -1;
      for (let i = 0; i < prior.length; i++) if (marks[prior[i].turnId] !== undefined) lastSeen = i;
      if (lastSeen < 0) return history;
      from = lastSeen + 1;
    }
    const missing = historyFromItems(prior.slice(from));
    if (!missing.length) return history;
    if (!history.length) return this.reset(ctx.thread.id, missing);
    this.push(ctx.thread.id, history, ...missing);
    return history;
  }

  async runTurn(ctx: TurnContext): Promise<TurnOutcome> {
    const { thread, resolved } = ctx;
    let history = await this.catchUp(ctx, await this.history(thread.id));
    // Servers still starting get a moment, so the first turn already sees their tools.
    await this.mcp?.ready();
    const { tools, byName, specs, chatOnly, shell } = this.setup(ctx);
    const news = this.takeJobNotes(thread.id);
    const typed = !!ctx.input.text || ctx.input.attachments.length > 0;
    // A turn started only to deliver news, and the news is gone: nothing to do.
    if (!typed && !news) return { status: 'completed' };
    const opening: Extract<HistoryMsg, { role: 'user' }> = typed ? (userMessage(ctx.input) as Extract<HistoryMsg, { role: 'user' }>) : { role: 'user', parts: [] };
    if (news) opening.parts.unshift({ t: 'text', text: news });
    this.push(thread.id, history, opening);

    const system = (await buildSystemPrompt({
      model: resolved.model,
      providerName: resolved.provider.name,
      profile: resolved.model.profile ?? 'generic',
      cwd: ctx.cwd,
      workspaceRoot: ctx.workspace.path,
      workspaceName: ctx.workspace.name,
      shell,
      settings: ctx.settings,
      permissionMode: thread.permissionMode,
      planMode: thread.planMode,
      chatOnly,
      tools,
    })) + (chatOnly ? '' : this.mcpGuidance());

    const finish = (o: TurnOutcome): TurnOutcome => {
      const marks = { ...((thread.engineState?.marks ?? {}) as Record<string, number>), [ctx.turnId]: history.length };
      ctx.setEngineState({ marks });
      return o;
    };

    let continues = 0;
    let emptyAnswers = 0;
    /** Said to the model on the next request only, after an answer with nothing in it. */
    let nudge: string | undefined;
    const emptyRetries = resolved.provider.type === 'gemini' || resolved.model.family === 'gemini' ? EMPTY_ANSWER.geminiRetries : EMPTY_ANSWER.otherRetries;
    let compactedForOverflow = false;
    /** The last request came back with the provider's count of the context. */
    let reported = false;
    try {
      for (let step = 0; step < MAX_STEPS; step++) {
        if (ctx.signal.aborted) throw abortError();
        if (step > 0) {
          const ended = this.takeJobNotes(thread.id);
          if (ended) this.push(thread.id, history, { role: 'user', parts: [{ t: 'text', text: ended }] });
        }

        const window = resolved.model.contextWindow ?? 128_000;
        // The provider's figure, or an estimate when it has not reported one for the last request.
        let used = Math.max(thread.stats.contextTokens, step === 0 || !reported ? estimateTokens(history) : 0);
        // Old tool output is the cheapest thing to give up: clear it before resorting to a summary
        // (dsh and ZCode manage context the same way).
        if (ctx.settings.autoCompact && used > window * PRUNE_AT) {
          const pruned = pruneToolOutputs(history);
          if (pruned) {
            history = this.reset(thread.id, pruned.history);
            used = Math.max(0, used - Math.ceil(pruned.savedChars / 3.2));
            thread.stats.contextTokens = used;
          }
        }
        if (ctx.settings.autoCompact && history.length > 4 && used > window * 0.82) {
          history = await this.compactHistory(ctx, history, system, specs, true);
        }

        ctx.setContextParts?.(contextParts(system, specs, history));
        let res: StepResult;
        try {
          res = await this.callModel(ctx, this.baseRequest(ctx, system, nudge ? [...history, { role: 'user', parts: [{ t: 'text', text: nudge }] }] : history, specs), byName);
        } catch (e) {
          if (e instanceof ProviderError && e.code === 'CONTEXT_WINDOW' && !compactedForOverflow && history.length > 2) {
            compactedForOverflow = true;
            history = await this.compactHistory(ctx, history, system, specs, true);
            continue;
          }
          throw e;
        }
        reported = res.reportedUsage;
        // An answer with nothing in it — no words, no tool call. It is not kept: the model is
        // asked again (see EMPTY_ANSWER above), and if that does not help the user is told,
        // rather than the turn ending as if the model had answered.
        const said = res.message.parts.some((p) => p.t === 'tool_call' || p.t === 'opaque' || (p.t === 'text' && visibleText(p.text) !== ''));
        if (!said && (res.stop === 'end' || res.stop === 'tool_calls')) {
          if (emptyAnswers++ < emptyRetries) {
            nudge = res.message.parts.some((p) => p.t === 'reasoning' && p.text.trim()) ? THINKING_ONLY_NUDGE : EMPTY_NUDGE;
            // The first repeat goes out at once; further ones wait a little longer each time.
            if (emptyAnswers > 1) await sleep(Math.min(8000, EMPTY_ANSWER.baseDelayMs * 2 ** (emptyAnswers - 2)), ctx.signal);
            continue;
          }
          await ctx.notice('warn', 'The model returned an empty answer.', 'EMPTY_ANSWER');
          return finish({ status: 'completed' });
        }
        nudge = undefined;
        this.push(thread.id, history, res.message);

        const calls = res.message.parts.filter((p): p is ToolCall => p.t === 'tool_call');

        if ((res.stop === 'refusal' || res.stop === 'filtered') && calls.length) {
          // The answer was stopped after it began a call: the call never runs, but it needs a
          // result all the same, or every later request of this conversation is invalid.
          for (const c of calls) {
            const it = res.toolItems.get(c.id);
            if (it) await ctx.update({ ...it, status: 'failed', error: 'The provider stopped the response before this call could run' });
          }
          this.push(thread.id, history, ...calls.map((c): ToolMsg => ({ role: 'tool', callId: c.id, name: c.name, custom: c.custom, isError: true, output: 'The response was stopped by the provider before this tool call could run. It was not executed.' })));
        }
        if (res.stop === 'refusal') {
          await ctx.notice('warn', res.detail ? `The model declined to continue: ${res.detail}` : 'The model declined to continue with this request.', 'REFUSAL');
          return finish({ status: 'completed' });
        }
        if (res.stop === 'filtered') {
          await ctx.notice('warn', `The provider filtered the response${res.detail ? ` (${res.detail})` : ''}.`, 'FILTERED');
          return finish({ status: 'completed' });
        }

        if (res.stop === 'max_tokens') {
          // A cut-off tool call may carry truncated input; never execute it.
          if (calls.length) {
            const results = calls.map((c): ToolMsg => ({ role: 'tool', callId: c.id, name: c.name, custom: c.custom, isError: true, output: 'This tool call was cut off by the output limit and was not executed. Send it again, splitting large writes into smaller steps.' }));
            for (const c of calls) {
              const it = res.toolItems.get(c.id);
              if (it) await ctx.update({ ...it, status: 'failed', error: 'Cut off by the output limit' });
            }
            this.push(thread.id, history, ...results);
            continue;
          }
          if (continues++ < 3) {
            this.push(thread.id, history, { role: 'user', parts: [{ t: 'text', text: 'Your previous message was cut off by the output limit. Continue exactly where it stopped, without repeating what you already wrote.' }] });
            continue;
          }
          await ctx.notice('warn', 'The response reached the output limit.', 'MAX_TOKENS');
          return finish({ status: 'completed' });
        }

        if (res.stop === 'pause' && !calls.length) continue;

        if (!calls.length) {
          const steer = ctx.takeSteer();
          if (steer) {
            this.push(thread.id, history, userMessage(steer));
            continue;
          }
          // A background command ended while the model was writing its answer: let it react now.
          const ended = this.takeJobNotes(thread.id);
          if (ended) {
            this.push(thread.id, history, { role: 'user', parts: [{ t: 'text', text: ended }] });
            continue;
          }
          return finish({ status: 'completed' });
        }

        await this.runTools(ctx, calls, res.toolItems, byName, history);

        // Messages typed while tools were running are delivered right after their results.
        let steer: TurnInput | undefined;
        while ((steer = ctx.takeSteer())) this.push(thread.id, history, userMessage(steer));
      }
      await ctx.notice('warn', `Stopped after ${MAX_STEPS} steps without reaching a final answer.`, 'MAX_STEPS');
      return finish({ status: 'completed' });
    } catch (e) {
      if (isAbort(e) || ctx.signal.aborted) {
        this.repairAfterInterrupt(thread.id, history);
        return finish({ status: 'interrupted' });
      }
      this.repairAfterInterrupt(thread.id, history, false);
      return finish({ status: 'failed', error: describeError(e) });
    }
  }

  /** Make sure every tool call has a result so the next request is valid, and leave a note for the model. */
  private repairAfterInterrupt(threadId: ID, history: HistoryMsg[], note = true): void {
    const answered = new Set<string>();
    let i = history.length - 1;
    while (i >= 0) {
      const m = history[i];
      if (m.role !== 'tool') break;
      answered.add(m.callId);
      i--;
    }
    const last = history[i];
    if (last?.role === 'assistant') {
      for (const p of last.parts) {
        if (p.t === 'tool_call' && !answered.has(p.id)) this.push(threadId, history, missingResult(p));
      }
    }
    if (note) this.push(threadId, history, { role: 'user', parts: [{ t: 'text', text: '[The user interrupted the previous turn before it finished. Wait for their next message.]' }] });
  }

  // ───────────── one model call, with streaming into transcript items ─────────────

  private async callModel(ctx: TurnContext, req: ModelRequest, byName: Map<string, ToolBinding>): Promise<StepResult> {
    let retryNotice: NoticeItem | undefined;
    for (let attempt = 0; ; attempt++) {
      const created: Item[] = [];
      let textItem: AssistantItem | undefined;
      let text = '';
      let reasoningItem: ReasoningItem | undefined;
      let reasoning = '';
      let reasoningStart = 0;
      const toolItems = new Map<string, ToolItem>();
      const rawArgs = new Map<string, string>();
      const lastPreview = new Map<string, number>();
      let done: { message: AssistantMsg; stop: StopReason; detail?: string } | undefined;
      let reportedUsage = false;

      const closeText = async () => {
        if (!textItem) return;
        const it = textItem;
        textItem = undefined;
        it.text = text;
        it.streaming = false;
        text = '';
        if (!it.text.trim()) {
          await this.drop(ctx, it);
          const i = created.indexOf(it);
          if (i >= 0) created.splice(i, 1);
        } else await ctx.update(it);
      };
      const closeReasoning = async () => {
        if (!reasoningItem) return;
        const it = reasoningItem;
        reasoningItem = undefined;
        it.text = reasoning;
        it.streaming = false;
        it.durationMs = Date.now() - reasoningStart;
        reasoning = '';
        await ctx.update(it);
      };
      const ensureTool = async (id: string, name: string): Promise<ToolItem> => {
        let it = toolItems.get(id);
        if (!it) {
          await closeText();
          await closeReasoning();
          const b = byName.get(name);
          it = await ctx.add({ type: 'tool', kind: b?.kind ?? 'other', name, title: '', status: 'running', source: isMcpBinding(b) ? b.mcp.server : undefined });
          toolItems.set(id, it);
          created.push(it);
        } else if (name && !it.name) it.name = name;
        return it;
      };

      try {
        for await (const ev of streamModel(req)) {
          switch (ev.type) {
            case 'text':
              if (!ev.text) break;
              await closeReasoning();
              if (!textItem) {
                textItem = await ctx.add({ type: 'assistant', text: '', streaming: true });
                created.push(textItem);
              }
              text += ev.text;
              ctx.delta(textItem.id, 'text', ev.text);
              break;
            case 'reasoning':
              if (!ev.text) break;
              await closeText();
              if (!reasoningItem) {
                reasoningStart = Date.now();
                reasoningItem = await ctx.add({ type: 'reasoning', text: '', streaming: true });
                created.push(reasoningItem);
              }
              reasoning += ev.text;
              ctx.delta(reasoningItem.id, 'text', ev.text);
              break;
            case 'reasoning_break':
              if (reasoningItem && reasoning) {
                reasoning += '\n\n';
                ctx.delta(reasoningItem.id, 'text', '\n\n');
              }
              break;
            case 'tool_start':
              await ensureTool(ev.id, ev.name);
              break;
            case 'tool_args': {
              const it = await ensureTool(ev.id, '');
              const raw = (rawArgs.get(ev.id) ?? '') + ev.delta;
              rawArgs.set(ev.id, raw);
              // Show what the call is about while its (possibly large) arguments stream in.
              const nowMs = Date.now();
              if (nowMs - (lastPreview.get(ev.id) ?? 0) > 250) {
                lastPreview.set(ev.id, nowMs);
                const title = previewTitle(raw);
                if (title && title !== it.title) {
                  it.title = title;
                  await this.live(ctx, it);
                }
              }
              break;
            }
            case 'server_tool': {
              let it = toolItems.get(ev.id);
              if (!it) {
                await closeText();
                await closeReasoning();
                it = await ctx.add({ type: 'tool', kind: ev.kind === 'fetch' ? 'fetch' : 'web_search', name: ev.kind, title: ev.title, status: 'running', source: req.provider.name });
                toolItems.set(ev.id, it);
                created.push(it);
              }
              if (ev.title && ev.title !== it.name) it.title = ev.title;
              if (ev.status !== 'running') {
                it.status = ev.status;
                if (ev.detail) it.error = ev.detail;
                await ctx.update(it);
                // Provider-run tools are finished; keep them out of the client tool set.
                toolItems.delete(ev.id);
              } else await this.live(ctx, it);
              break;
            }
            case 'usage':
              if (ev.usage.contextTokens) reportedUsage = true;
              ctx.addUsage({ ...ev.usage, contextWindow: req.model.contextWindow });
              break;
            case 'done':
              done = ev;
              break;
          }
        }
        if (!done) throw new ProviderError('STREAM', 'The response ended without a final message.');
        await closeText();
        await closeReasoning();
        if (retryNotice) {
          await this.drop(ctx, retryNotice);
          retryNotice = undefined;
        }
        // Reconcile transcript rows with the authoritative final message.
        const callIds = new Set<string>();
        for (const p of done.message.parts) {
          if (p.t !== 'tool_call') continue;
          if (!p.id || callIds.has(p.id)) throw new ProviderError('STREAM', 'The response contained missing or duplicate tool call ids.');
          callIds.add(p.id);
          const it = await ensureTool(p.id, p.name);
          const b = byName.get(p.name);
          const args = p.custom ? { input: p.input ?? '' } : p.args;
          it.name = p.name;
          if (b) {
            it.kind = b.kind;
            try {
              it.title = b.title(args, { cwd: ctx.cwd }) || it.title;
            } catch {
              /* keep the preview title */
            }
          }
          it.input = clip(args);
          await this.live(ctx, it);
        }
        return { ...done, toolItems, reportedUsage };
      } catch (e) {
        const aborted = isAbort(e) || ctx.signal.aborted;
        if (aborted) {
          await closeText();
          await closeReasoning();
          for (const it of toolItems.values()) await ctx.update({ ...it, status: 'cancelled' });
          throw abortError();
        }
        const retryable = e instanceof ProviderError && e.retryable && attempt < MAX_RETRIES;
        if (!retryable) {
          await closeText();
          await closeReasoning();
          for (const it of toolItems.values()) await ctx.update({ ...it, status: 'failed', error: 'The request failed before this call completed' });
          if (retryNotice) await this.drop(ctx, retryNotice);
          throw e;
        }
        // Discard what this attempt streamed, then try again after a backoff.
        textItem = undefined;
        reasoningItem = undefined;
        for (const it of created) await this.drop(ctx, it);
        const err = e as ProviderError;
        const delay = err.retryAfterMs && Number.isFinite(err.retryAfterMs) && err.retryAfterMs > 0 ? err.retryAfterMs : Math.min(30_000, 1000 * 2 ** attempt) + Math.floor(Math.random() * 400);
        const msg = `${err.message} — retrying in ${Math.max(1, Math.round(delay / 1000))}s (${attempt + 1}/${MAX_RETRIES})`;
        if (retryNotice) retryNotice = await ctx.update({ ...retryNotice, text: msg });
        else retryNotice = await ctx.add({ type: 'notice', level: 'warn', text: msg, code: 'RETRY' });
        await sleep(delay, ctx.signal);
      }
    }
  }

  // ───────────── tool execution ─────────────

  private async runTools(ctx: TurnContext, calls: ToolCall[], toolItems: Map<string, ToolItem>, byName: Map<string, ToolBinding>, history: HistoryMsg[]): Promise<void> {
    const sub = this.subs.has(ctx);
    let i = 0;
    try {
      while (i < calls.length) {
        // Consecutive read-only calls run together; anything that changes state runs alone, in order.
        const batch: ToolCall[] = [calls[i]];
        if (byName.get(calls[i].name)?.parallel) {
          while (i + batch.length < calls.length && byName.get(calls[i + batch.length].name)?.parallel) batch.push(calls[i + batch.length]);
        }
        // Let the assistant request and any earlier results reach disk before starting
        // another batch. Sub-agents only have an in-memory history of their own.
        if (!sub) await this.writeChains.get(ctx.thread.id);
        if (ctx.signal.aborted) throw abortError();
        if (!sub && this.unsaved.has(ctx.thread.id)) throw new ToolError('Could not save conversation history. No further tools were run. Check disk space and permissions before retrying.');
        const out = await Promise.all(batch.map((c) => this.execOne(ctx, c, toolItems.get(c.id)!, byName.get(c.name))));
        batch.forEach((c, k) => {
          const again = this.countRepeat(ctx, c);
          // The same call again and again will not start giving a different answer: say so (dsh does at 3, 5 and 8).
          if (REPEAT_NUDGES.includes(again)) out[k] = { ...out[k], output: `${out[k].output}\n\n[The same \`${c.name}\` call with the same arguments has now been made ${again} times in a row, and the result has not changed. Repeating it will not help: try a different approach, or tell the user what is blocking you.]` };
        });
        if (sub) history.push(...out);
        else this.push(ctx.thread.id, history, ...out);
        i += batch.length;
        if (ctx.signal.aborted) throw abortError();
      }
    } catch (e) {
      const aborted = isAbort(e) || ctx.signal.aborted;
      // repairAfterInterrupt fills only the unfinished tail, not the completed batches.
      for (const c of calls.slice(i)) {
        const it = toolItems.get(c.id);
        if (it && (it.status === 'running' || it.status === 'pending')) {
          await ctx.update({ ...it, status: aborted ? 'cancelled' : 'failed', error: aborted ? undefined : errMessage(e) });
        }
      }
      throw aborted ? abortError() : e;
    }
  }

  /** How many times in a row this exact call has now been made in the turn. */
  private countRepeat(ctx: TurnContext, c: ToolCall): number {
    const key = `${c.name}\u0000${c.custom ? (c.input ?? '') : JSON.stringify(c.args ?? {})}`;
    const last = this.repeats.get(ctx);
    const next = last && last.key === key ? { key, n: last.n + 1 } : { key, n: 1 };
    this.repeats.set(ctx, next);
    return next.n;
  }

  // ───────────── sub-agents ─────────────

  /** Show a not-yet-final state of a row; rows of a sub-agent stay hidden unless one needs the user. */
  private async live(ctx: TurnContext, item: Item): Promise<void> {
    const sub = this.subs.get(ctx);
    if (sub && !sub.visible.has(item.id)) return;
    await this.store.putItem(item, { persist: false });
  }

  private async drop(ctx: TurnContext, item: Item): Promise<void> {
    const sub = this.subs.get(ctx);
    if (sub && !sub.visible.has(item.id)) return;
    await this.store.deleteItem(item.threadId, item.id);
  }

  /**
   * Run a task in a fresh context with the same model and tools. Its steps are summarised on
   * the task's own row; a step only gets a row of its own when it needs the user's approval.
   */
  /** `signal`: the task's own (the turn's, or the user's stop button for this one call). */
  private async runSubagent(ctx: TurnContext, task: ToolItem, args: Record<string, unknown>, signal: AbortSignal = ctx.signal): Promise<ToolResult> {
    const prompt = String(args.prompt ?? '').trim();
    if (!prompt) return { output: 'The sub-agent was given no task. Put the full task in `prompt`.', isError: true };
    const label = oneLine(String(args.description || 'sub-agent'), 60);
    const visible = new Set<ID>();
    const log: string[] = [];
    const note = (line: string) => {
      log.push(line);
      ctx.delta(task.id, 'output', `${line}\n`);
    };
    const sub: TurnContext = {
      ...ctx,
      signal,
      input: { text: prompt, attachments: [] },
      add: (async (item: NewItem) => {
        if (item.type === 'notice') {
          const real = await ctx.add({ ...item, text: `[${label}] ${item.text}` });
          visible.add(real.id);
          return real;
        }
        return { ...item, id: item.id ?? newId('it'), threadId: ctx.thread.id, turnId: ctx.turnId, ts: Date.now() } as Item;
      }) as TurnContext['add'],
      update: async (item) => {
        if (visible.has(item.id)) return ctx.update(item);
        if (item.type === 'tool' && item.status !== 'running' && item.status !== 'pending') note(`${item.status === 'completed' ? '›' : '✕'} ${oneLine(`${item.name} ${item.title}`, 160)}`);
        return item;
      },
      delta: (id, field, text) => {
        if (visible.has(id)) ctx.delta(id, field, text);
      },
      requestApproval: (tool, req) => {
        visible.add(tool.id);
        tool.source = label;
        return ctx.requestApproval(tool, req);
      },
      priorItems: async () => [],
      takeSteer: () => undefined,
      hasSteer: () => false,
      // Its context is not the conversation's: keep the thread's context meter out of it.
      addUsage: (u) => ctx.addUsage({ ...u, contextTokens: undefined, contextWindow: undefined }),
      setContextParts: undefined,
      setEngineState: () => {},
      notice: (level, text, code) => ctx.notice(level, `[${label}] ${text}`, code),
    };
    this.subs.set(sub, { visible });

    const { thread, resolved } = ctx;
    const setup = this.setup(sub);
    // A sub-agent cannot reach the user: no question tools.
    const tools = setup.tools.filter((t) => !t.questions);
    const byName = new Map(tools.map((t) => [t.spec.name, t]));
    const specs = tools.map((t) => t.spec);
    const system =
      (await buildSystemPrompt({
        model: resolved.model,
        providerName: resolved.provider.name,
        profile: resolved.model.profile ?? 'generic',
        cwd: ctx.cwd,
        workspaceRoot: ctx.workspace.path,
        workspaceName: ctx.workspace.name,
        shell: setup.shell,
        settings: ctx.settings,
        permissionMode: thread.permissionMode,
        planMode: thread.planMode,
        chatOnly: false,
        tools,
      })) + SUBAGENT_NOTE;

    const history: HistoryMsg[] = [userMessage(sub.input)];
    let report = '';
    let continues = 0;
    const window = resolved.model.contextWindow ?? 128_000;
    // A sub-agent's history is its own and short-lived, so it gets no summary: as in the main
    // loop, old tool output is cleared first when it fills up, and once more on an overflow.
    const prune = () => {
      const pruned = pruneToolOutputs(history);
      if (pruned) history.splice(0, history.length, ...pruned.history);
      return !!pruned;
    };
    let overflowPruned = false;
    for (let step = 0; step < SUB_MAX_STEPS; step++) {
      if (signal.aborted) throw abortError();
      if (estimateTokens(history) > window * PRUNE_AT) prune();
      let res: StepResult;
      try {
        res = await this.callModel(sub, this.baseRequest(sub, system, history, specs), byName);
      } catch (e) {
        if (isAbort(e) || signal.aborted) throw abortError();
        if (e instanceof ProviderError && e.code === 'CONTEXT_WINDOW' && !overflowPruned) {
          overflowPruned = true;
          if (prune()) continue;
        }
        return { output: `The sub-agent stopped on an error: ${describeError(e)}${report ? `\n\nIts last message was:\n${report}` : ''}`, display: [...log, describeError(e)].join('\n'), isError: true };
      }
      history.push(res.message);
      const text = res.message.parts
        .filter((p): p is Extract<AssistantPart, { t: 'text' }> => p.t === 'text')
        .map((p) => p.text)
        .join('')
        .trim();
      if (text) report = text;
      const calls = res.message.parts.filter((p): p is ToolCall => p.t === 'tool_call');
      if (res.stop === 'refusal' || res.stop === 'filtered') break;
      if (res.stop === 'max_tokens' && calls.length) {
        history.push(...calls.map((c): ToolMsg => ({ role: 'tool', callId: c.id, name: c.name, custom: c.custom, isError: true, output: 'This tool call was cut off by the output limit and was not executed. Send it again in smaller steps.' })));
        continue;
      }
      // The provider paused a long turn (its own tools at work): it goes on, as in the main loop.
      if (res.stop === 'pause' && !calls.length) continue;
      if (!calls.length) {
        if (res.stop === 'max_tokens' && continues++ < 2) {
          history.push({ role: 'user', parts: [{ t: 'text', text: 'Your previous message was cut off by the output limit. Continue exactly where it stopped.' }] });
          continue;
        }
        break;
      }
      await this.runTools(sub, calls, res.toolItems, byName, history);
    }
    const out = report || 'The sub-agent finished without writing a report.';
    return { output: out, display: [...log, log.length ? '' : undefined, out].filter((l) => l !== undefined).join('\n') };
  }

  /**
   * MCP tools can do anything their server implements, so they are confirmed one tool at a
   * time (remembered per session or per workspace) unless the server marks them read-only.
   */
  private decideMcp(thread: Thread, grants: ThreadGrants, workspaceId: ID, b: McpBinding): Decision {
    if (b.mcp.readOnly) return { verdict: 'allow' };
    if (thread.planMode) return { verdict: 'deny', reason: 'Plan mode is active: this tool may change things. Describe the step in your plan instead.' };
    if (thread.permissionMode === 'readonly') return { verdict: 'ask', reason: 'read-only mode' };
    if (thread.permissionMode === 'full') return { verdict: 'allow' };
    const key = b.spec.name;
    if (grants.commands.has(key) || allowedCommands(workspaceId).includes(key)) return { verdict: 'allow' };
    return { verdict: 'ask', reason: `MCP server “${b.mcp.server}”`, remember: [key] };
  }

  /** What connected MCP servers say about using them, appended to the system prompt. */
  private mcpGuidance(): string {
    const notes = this.mcp?.instructions() ?? [];
    if (!notes.length) return '';
    const sections = notes.map((n) => `## ${n.server}\n${n.text.slice(0, 4000)}`).join('\n\n');
    return `\n\n# MCP servers\nTools named \`mcp__<server>__<tool>\` come from external servers the user connected. Guidance from those servers:\n\n${sections}`;
  }

  private async execOne(ctx: TurnContext, call: ToolCall, item: ToolItem, binding: ToolBinding | undefined): Promise<ToolMsg> {
    const t0 = Date.now();
    const reply = (output: string, isError = false, images?: ToolResult['images']): ToolMsg => ({ role: 'tool', callId: call.id, name: call.name, custom: call.custom, output, isError: isError || undefined, images });
    const fail = async (message: string, status: ToolItem['status'] = 'failed'): Promise<ToolMsg> => {
      item.status = status;
      item.error = message;
      if (!item.output) item.output = message;
      item.durationMs = Date.now() - t0;
      await ctx.update(item);
      return reply(message, true);
    };

    if (!binding) return fail(`Unknown tool \`${call.name}\`.`);
    const args = (call.custom ? { input: call.input ?? '' } : { ...(call.args ?? {}) }) as Record<string, unknown>;
    if ('__raw' in args) return fail('The tool arguments were not valid JSON. Send the call again with a valid JSON object.');
    const invalid = validateArgs(binding.spec, args);
    if (invalid) return fail(invalid);

    // Questions for the user.
    if (binding.questions) {
      const questions = binding.questions(args);
      if (!questions.length) return fail('No questions were provided.');
      item.status = 'pending';
      const out = await ctx.requestApproval(item, { kind: 'question', questions });
      if (out.decision === 'deny') return fail('The user dismissed the question without answering.', 'declined');
      const lines = questions.map((q) => `${q.question}\n→ ${(out.answers?.[q.id] ?? []).join(', ') || '(no answer)'}`);
      item.status = 'completed';
      item.output = lines.join('\n\n');
      item.durationMs = Date.now() - t0;
      await ctx.update(item);
      return reply(`The user answered:\n\n${lines.join('\n\n')}`);
    }

    const thread = ctx.thread;
    const grants = this.grantsFor(thread.id);
    const command = binding.command?.(args);
    const writes = binding.writes?.(args, { cwd: ctx.cwd });
    const mcp = isMcpBinding(binding) ? binding : undefined;
    const verdict = mcp
      ? this.decideMcp(thread, grants, ctx.workspace.id, mcp)
      : decide({ mode: thread.permissionMode, planMode: thread.planMode, access: binding.access, command, writes, workspaceId: ctx.workspace.id, workspaceRoot: ctx.workspace.path, grants, shell: resolveShell(ctx.settings).kind });
    if (verdict.verdict === 'deny') return fail(verdict.reason ?? 'This action is not allowed in the current mode.', 'declined');
    if (verdict.verdict === 'ask') {
      item.status = 'pending';
      const out = await ctx.requestApproval(item, { kind: mcp ? 'tool' : binding.access === 'shell' ? 'command' : binding.access === 'network' ? 'network' : 'edit', reason: verdict.reason });
      if (out.timedOut) return fail("Nobody answered the approval request within a minute, so this action was skipped (it did not run). Carry on without it if you can; otherwise finish your turn and say what needs the user's approval.", 'declined');
      if (out.decision === 'deny') {
        const note = out.answers?.feedback?.[0];
        return fail(`The user declined this action.${note ? ` Their note: ${note}` : ''} Do not attempt it again in another form; adjust your approach or ask how to proceed.`, 'declined');
      }
      if (out.decision === 'allow_session' || out.decision === 'allow_always') {
        if (mcp || binding.access === 'shell') {
          for (const p of verdict.remember ?? []) {
            grants.commands.add(p);
            if (out.decision === 'allow_always') rememberCommand(ctx.workspace.id, p);
          }
        } else if (binding.access === 'network') grants.network = true;
        else grants.edits = true;
      }
    }

    item.status = 'running';
    item.output = '';
    item.approval = item.approval ? { ...item.approval, state: 'approved' } : undefined;
    // The user can stop this call alone; stopping the turn stops it too.
    const stop = new AbortController();
    const signal = AbortSignal.any([ctx.signal, stop.signal]);
    this.stoppers.set(item.id, stop);
    await this.live(ctx, item);

    const env: ToolEnv = {
      cwd: ctx.cwd,
      threadId: thread.id,
      settings: ctx.settings,
      model: ctx.resolved.model,
      signal,
      onOutput: binding.kind === 'shell' ? (chunk) => ctx.delta(item.id, 'output', chunk) : undefined,
      onJobExit: (job) => {
        // A background command finished, possibly long after its turn ended.
        this.jobRows.delete(item.id);
        void this.store.getItem(thread.id, item.id).then((cur) => {
          if (!cur || cur.type !== 'tool') return;
          void this.store.putItem({ ...cur, status: job.killed ? 'cancelled' : job.exitCode === 0 ? 'completed' : 'failed', exitCode: job.exitCode ?? null, output: truncateMiddle(job.buf.toString(), UI_OUTPUT_CAP).text, durationMs: (job.endedAt ?? Date.now()) - job.startedAt });
        });
        this.jobFinished(thread.id, job);
      },
    };

    let res: ToolResult;
    try {
      const work = isTaskBinding(binding) ? this.runSubagent(ctx, item, args, signal) : (async () => binding.run!(env, args))();
      res = await untilStopped(work, stop.signal);
    } catch (e) {
      // Only the turn's own signal means the user stopped it; an abort inside a tool (its own time
      // limit) is that tool failing.
      if (ctx.signal.aborted) {
        item.status = 'cancelled';
        item.durationMs = Date.now() - t0;
        await ctx.update(item);
        throw abortError();
      }
      // The user stopped this call alone: the model hears it and the turn goes on.
      if (stop.signal.aborted) return fail('The user stopped this tool call. Do not start it again unless they ask for it.', 'cancelled');
      return fail(e instanceof ToolError ? e.message : `The tool failed: ${errMessage(e)}`);
    } finally {
      this.stoppers.delete(item.id);
    }

    if (res.todos) await ctx.add({ type: 'todo', todos: res.todos, explanation: res.explanation });
    item.durationMs = Date.now() - t0;
    item.exitCode = res.exitCode;
    item.diffs = res.diffs;
    const shown = truncateMiddle(res.display ?? res.output, binding.kind === 'shell' ? UI_OUTPUT_CAP : 30_000);
    item.output = shown.text;
    item.outputTruncated = shown.truncated || undefined;
    if (res.background) {
      item.background = true;
      item.status = 'running';
      this.jobRows.set(item.id, res.background.jobId);
    } else {
      // (A command the stop button cut short reports itself as interrupted.)
      item.status = res.isError ? (stop.signal.aborted && !ctx.signal.aborted ? 'cancelled' : 'failed') : 'completed';
      if (res.isError) item.error = oneLine(res.output, 300);
    }
    await ctx.update(item);

    if (res.diffs?.length) {
      ctx.filesChanged({ added: res.diffs.reduce((n, d) => n + d.added, 0), removed: res.diffs.reduce((n, d) => n + d.removed, 0) });
    } else if (binding.kind === 'shell') ctx.filesChanged();
    return reply(res.output, res.isError, res.images);
  }

  // ───────────── compaction ─────────────

  async compact(ctx: TurnContext): Promise<TurnOutcome> {
    const history = await this.history(ctx.thread.id);
    if (history.length < 2) {
      await ctx.notice('info', 'There is nothing to compact yet.');
      return { status: 'completed' };
    }
    const { tools, specs, chatOnly, shell } = this.setup(ctx);
    const system = await buildSystemPrompt({ model: ctx.resolved.model, providerName: ctx.resolved.provider.name, profile: ctx.resolved.model.profile ?? 'generic', cwd: ctx.cwd, workspaceRoot: ctx.workspace.path, workspaceName: ctx.workspace.name, shell, settings: ctx.settings, permissionMode: ctx.thread.permissionMode, planMode: ctx.thread.planMode, chatOnly, tools });
    try {
      await this.compactHistory(ctx, history, system, specs, false);
      return { status: 'completed' };
    } catch (e) {
      if (isAbort(e) || ctx.signal.aborted) return { status: 'interrupted' };
      return { status: 'failed', error: describeError(e) };
    }
  }

  private async compactHistory(ctx: TurnContext, history: HistoryMsg[], system: string, specs: ToolSpec[], auto: boolean): Promise<HistoryMsg[]> {
    const item: CompactionItem = await ctx.add({ type: 'compaction', auto, streaming: true });
    const window = ctx.resolved.model.contextWindow ?? 128_000;
    // Shrink bulky tool output first, then drop the oldest exchanges until the request fits.
    let slim: HistoryMsg[] = history.map((m) => (m.role === 'tool' && m.output.length > 3000 ? { ...m, output: truncateMiddle(m.output, 3000).text, images: undefined } : m));
    const fits = () => estimateTokens(slim) <= window * 0.7;
    while (slim.length > 2 && !fits()) {
      let cut = 1;
      while (cut < slim.length && slim[cut].role !== 'user') cut++;
      if (cut >= slim.length) break;
      slim = slim.slice(cut);
    }
    // One long turn has no later message of the user's to start from: keep its first message and
    // drop its oldest steps (a call is never separated from its results).
    while (slim.length > 2 && !fits()) {
      let next = 2;
      while (next < slim.length && slim[next].role !== 'assistant') next++;
      if (next >= slim.length) break;
      slim = [slim[0], ...slim.slice(next)];
    }
    // Still too large: a few calls carry big inputs (whole files, long patches).
    if (!fits()) {
      slim = slim.map((m) =>
        m.role !== 'assistant'
          ? m
          : { ...m, parts: m.parts.map((p) => (p.t !== 'tool_call' ? p : p.custom ? { ...p, input: truncateMiddle(p.input ?? '', 3000).text, args: { input: truncateMiddle(p.input ?? '', 3000).text } } : { ...p, input: undefined, args: clip(p.args ?? {}, 2000) as Record<string, unknown> })) },
      );
    }
    // The user's own last words: not a note the harness put in their place (a background job that
    // finished, an interruption, a request to continue after the output limit).
    const ownText = (p: UserPart) => p.t === 'text' && !HARNESS_NOTE.test(p.text);
    const lastUser = [...history].reverse().find((m) => m.role === 'user' && m.parts.some((p) => p.t === 'image' || ownText(p))) as Extract<HistoryMsg, { role: 'user' }> | undefined;
    const req: ModelRequest = {
      ...this.baseRequest(ctx, COMPACT_SYSTEM, [...slim, { role: 'user', parts: [{ t: 'text', text: COMPACT_REQUEST }] }], specs),
      purpose: 'compact',
      webSearch: false,
    };
    let summary: string;
    try {
      // The summary is paid for like any request (but its size is not the context's: that is set below).
      summary = await completeText(req, (u) => ctx.addUsage({ inputTokens: u.inputTokens, outputTokens: u.outputTokens, cachedTokens: u.cachedTokens, cacheWriteTokens: u.cacheWriteTokens, reasoningTokens: u.reasoningTokens, costUsd: u.costUsd }));
    } catch (e) {
      // Shown on the row only: `summary` holds nothing but what the model wrote.
      await ctx.update({ ...item, streaming: false, note: isAbort(e) || ctx.signal.aborted ? 'Compaction interrupted.' : `Compaction failed: ${describeError(e)}` });
      throw e;
    }
    if (!summary) {
      await ctx.update({ ...item, streaming: false, note: 'Compaction failed: the model returned an empty summary.' });
      throw new ProviderError('STREAM', 'The model returned an empty summary.');
    }
    const lastText = lastUser?.parts.filter(ownText).map((p) => (p as { text: string }).text).join('\n') ?? '';
    const next: HistoryMsg[] = [
      {
        role: 'user',
        parts: [
          {
            t: 'text',
            text: `The earlier part of this conversation was summarised to free up context. Summary:\n\n<summary>\n${summary}\n</summary>${lastText ? `\n\nThe user's most recent message, verbatim:\n\n${truncateMiddle(lastText, 20_000).text}` : ''}\n\nContinue from here. Re-read files before editing them, since you no longer have their contents.`,
          },
          ...(lastUser?.parts.filter((p) => p.t === 'image') ?? []),
        ],
      },
    ];
    const fresh = this.reset(ctx.thread.id, next);
    // The lengths recorded for earlier turns point into the history that was just replaced: only
    // this turn's is valid now (a fork from before it rebuilds its history from the transcript).
    ctx.setEngineState({ marks: { [ctx.turnId]: fresh.length } });
    // The context now holds the instructions, the tools and the summary.
    const parts = contextParts(system, specs, fresh);
    ctx.setContextParts?.(parts);
    ctx.addUsage({ inputTokens: 0, outputTokens: 0, contextTokens: parts.system + parts.tools + parts.skills + parts.messages + parts.other, contextWindow: window });
    await ctx.update({ ...item, streaming: false, summary });
    return fresh;
  }
}

export function describeError(e: unknown): string {
  if (e instanceof ProviderError) {
    switch (e.code) {
      case 'AUTH':
        // 403 is a refusal of this request (a route or model the key's plan does not include), not a bad key.
        return e.status === 403 ? `The provider refused this request (403): ${e.message}` : `Authentication failed: ${e.message}`;
      case 'QUOTA':
        return `The account is out of quota or credit: ${e.message}`;
      case 'RATE_LIMIT':
        return `Rate limited: ${e.message}`;
      case 'CONTEXT_WINDOW':
        return `The conversation is too long for this model: ${e.message}`;
      case 'NOT_FOUND':
        return `The endpoint or model was not found: ${e.message}`;
      default:
        return e.message;
    }
  }
  return errMessage(e);
}

// ───────────── auxiliary single-shot calls ─────────────

function auxRequest(resolved: ResolvedModel, settings: Settings, system: string, text: string, purpose: ModelRequest['purpose'], signal?: AbortSignal): ModelRequest {
  return {
    provider: resolved.provider,
    model: resolved.model,
    system,
    history: [{ role: 'user', parts: [{ t: 'text', text }] }],
    tools: [],
    effort: null,
    fast: false,
    cacheKey: `aux-${purpose}`,
    signal: signal ?? new AbortController().signal,
    settings,
    webSearch: false,
    purpose,
  };
}

export async function generateTitle(resolved: ResolvedModel, settings: Settings, userText: string, onUsage?: (u: UsageInfo) => void): Promise<string> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 45_000);
  try {
    const raw = await completeText(auxRequest(resolved, settings, TITLE_SYSTEM, `Message:\n${truncateMiddle(userText, 3000).text}`, 'title', ctl.signal), onUsage);
    return raw.split('\n')[0].replace(/^["'“«\s]+|["'”»\s.。]+$/g, '').slice(0, 80);
  } finally {
    clearTimeout(timer);
  }
}

export async function generateCommitMessage(resolved: ResolvedModel, settings: Settings, diff: string, recent: string[], onUsage?: (u: UsageInfo) => void): Promise<string> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 90_000);
  try {
    const prompt = `${recent.length ? `Recent commit subjects in this repository:\n${recent.map((s) => `- ${s}`).join('\n')}\n\n` : ''}Diff to describe:\n\n${truncateMiddle(diff, 60_000).text}`;
    const raw = await completeText(auxRequest(resolved, settings, COMMIT_SYSTEM, prompt, 'commit', ctl.signal), onUsage);
    return raw.replace(/^```[a-z]*\n?|\n?```$/g, '').trim();
  } finally {
    clearTimeout(timer);
  }
}

export type { ToolKind };
